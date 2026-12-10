import { spawn } from "node:child_process";
import { createWriteStream, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { terminateProcessTree } from "../runtime/process-tree.js";
import { restrictSandboxNetwork, sandboxCommandDetailed, sandboxViolationLines, shutdownSandbox } from "../runtime/sandbox.js";
import { logTail, LOG_LIMIT_BYTES, readTaskRun, runsDir, taskLogPath, writeTaskRun, type TaskRunRecord } from "./run-store.js";
import { openTaskModel, type ModelStats, type OpenedModel } from "./model-route.js";
import { createAgentRunner } from "../agents/runner.js";
import { launchAdapter } from "../agents/launch.js";
import { runnableAgents } from "../agents/registry.js";
import { scriptRunner, type Runner, type RunnerContext } from "./runner.js";
import { localUserRun } from "./local-user.js";
import { runRootTask, type RootRunOptions } from "./root.js";

/** A resident service's log file is closed and rotated at this size. */
export const KEEP_ALIVE_LOG_BYTES = 10 * 1024 * 1024;

/** Runners the worker can run. `registerRunner` replaces one (tests). */
const runners = new Map<string, Runner>([["script", scriptRunner], ["agent", createAgentRunner(launchAdapter({ kind: "command", command: "true" }))], ...runnableAgents().map((agent): [string, Runner] => [agent.id, createAgentRunner(agent)])]);
export function registerRunner(runner: Runner): void { runners.set(runner.id, runner); }

/** What a worker needs beyond the run record. Tests stand in for these. */
const defaultWorkerDeps = { openModel: (record: TaskRunRecord, log: (text: string) => void, options?: { tcp?: boolean }) => openTaskModel(record, log, options?.tcp ? { tcp: true } : {}) };

export interface WorkerDeps {
  /** Model proxy for runs that have a model; set by the model route (step 2). Returns what the program should call and how to stop it. */
  readonly openModel?: (record: TaskRunRecord, log: (text: string) => void, options?: { tcp?: boolean }) => Promise<OpenedModel | undefined>;
  /** Tests only: the pinned folder and the `sudo` a root run uses. Not an environment variable, so nothing a user sets can redirect a root path. */
  readonly root?: Pick<RootRunOptions, "dir" | "sudo">;
}

/** The worker side of one run: runs the program in the sandbox, keeps its log, records the end. Saved after every step. */
export async function executeTaskRun(runId: string, signal: AbortSignal = new AbortController().signal, deps: WorkerDeps = defaultWorkerDeps): Promise<void> {
  const loaded = await readTaskRun(runId);
  if (loaded === null || (loaded.status !== "running" && loaded.status !== "queued")) return;
  let record = await writeTaskRun({ ...loaded, status: "running", workerPid: process.pid, startedAt: new Date().toISOString() });
  const save = async (patch: Partial<TaskRunRecord>): Promise<void> => { record = await writeTaskRun({ ...record, ...patch }); };
  await mkdir(runsDir(), { recursive: true, mode: 0o700 });
  let logStream = createWriteStream(taskLogPath(runId), { flags: "a", mode: 0o600 });
  let logged = 0;
  let truncated = false;
  const keepAlive = record.snapshot.keepAlive === true;
  const write = (text: string): void => {
    if (truncated) return;
    logged += Buffer.byteLength(text);
    if (keepAlive && logged > KEEP_ALIVE_LOG_BYTES) {
      // A resident service logs for as long as it lives: rotate instead of dropping (the current file and two older ones stay).
      logStream.end();
      const path = taskLogPath(runId);
      try { renameSync(`${path}.1`, `${path}.2`); } catch { /* no older file yet */ }
      try { renameSync(path, `${path}.1`); } catch { /* nothing to move */ }
      logStream = createWriteStream(path, { flags: "a", mode: 0o600 });
      logged = Buffer.byteLength(text);
    }
    if (!keepAlive && logged > LOG_LIMIT_BYTES) { truncated = true; logStream.write("\n[frely] The log reached 8 MiB; the rest of the output is dropped.\n"); return; }
    logStream.write(text);
  };
  const note = (text: string): void => write(`[frely] ${text}\n`);
  let closeModel: (() => Promise<void>) | undefined;
  let modelStats: (() => ModelStats) | undefined;
  try {
    if (record.snapshot.localUser === true) {
      const plan = await localUserRun(record);
      note(`${record.snapshot.name} started (owner-approved local user, outside the sandbox).`);
      if (signal.aborted) throw new Error("The run was cancelled before it started.");
      const child = spawn("/bin/sh", ["-c", plan.command], { cwd: plan.cwd, env: plan.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      child.stdout?.on("data", (data: Buffer) => write(data.toString("utf8")));
      child.stderr?.on("data", (data: Buffer) => write(data.toString("utf8")));
      let timedOut = false;
      const stop = (): void => { void terminateProcessTree(child); };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      const timer = setTimeout(() => { timedOut = true; stop(); }, plan.timeoutSec * 1000);
      const code = await new Promise<number | null>((done) => {
        child.once("error", (error) => { note(`Could not start: ${error.message}`); done(1); });
        child.once("close", (exit) => done(exit));
      });
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      await new Promise<void>((done) => logStream.end(done));
      const status = signal.aborted ? "cancelled" : timedOut ? "timeout" : code === 0 ? "completed" : "failed";
      await save({ status, exitCode: code, endedAt: new Date().toISOString(), ...(status === "failed" ? { error: { code: "exit", message: `The program exited with code ${code ?? "unknown"}.` } } : {}) });
      return;
    }
    if (record.snapshot.root === true) {
      // A root task skips the sandbox: it runs its pinned, root-owned copy through sudo (root.ts). Not through a runner, so no task input, env or model can reach it.
      const outcome = await runRootTask(record.snapshot, { write, note, signal, ...(deps.root ?? {}) });
      if (outcome.error) note(outcome.error.message);
      await new Promise<void>((done) => logStream.end(done));
      const status = signal.aborted ? "cancelled" : outcome.timedOut ? "timeout" : outcome.error || outcome.code !== 0 ? "failed" : "completed";
      await save({ status, ...(outcome.code === null ? {} : { exitCode: outcome.code }), endedAt: new Date().toISOString(), ...(status === "failed" ? { error: outcome.error ?? { code: "exit", message: `The program exited with code ${outcome.code ?? "unknown"}.` } } : {}) });
      return;
    }
    const runner = runners.get(record.snapshot.runner);
    if (!runner) { await save({ status: "failed", endedAt: new Date().toISOString(), error: { code: "runner_unavailable", message: `The ${record.snapshot.runner} runner is not available in this version.` } }); return; }
    let model: RunnerContext["model"];
    let domains: string[] = [...record.snapshot.sites];
    let mitm: { socketPath: string; domains: readonly string[] } | undefined;
    if (record.snapshot.model !== undefined && deps.openModel && !runner.nativeModel) {
      const opened = await deps.openModel(record, note, runner.loopbackModel ? { tcp: true } : {});
      if (opened) {
        model = { baseUrl: opened.baseUrl, name: opened.name };
        closeModel = opened.close;
        modelStats = opened.stats;
        domains = [...domains, ...opened.allowedDomains];
        mitm = opened.mitmProxy;
        await save({ modelUsed: opened.name });
      }
    }
    const context: RunnerContext = { record, snapshot: record.snapshot, cwd: record.snapshot.cwd, ...(model ? { model } : {}), log: note };
    if (runner.execute) {
      note(`${record.snapshot.name} started (${record.snapshot.runner}).`);
      const executed = await runner.execute(context, signal).catch((error: unknown) => ({ code: 1, patch: { error: { code: "execute_failed", message: error instanceof Error ? error.message : String(error) } } as Partial<TaskRunRecord> }));
      await new Promise<void>((done) => logStream.end(done));
      const status = signal.aborted ? "cancelled" : executed.code === 0 ? "completed" : "failed";
      await save({ ...(executed.patch ?? {}), ...(modelStats ? { modelStats: modelStats() } : {}), status, exitCode: executed.code, endedAt: new Date().toISOString() });
      return;
    }
    const plan = await runner.prepare(context);
    if (plan.patch) await save(plan.patch);
    restrictSandboxNetwork({ allowedDomains: domains, ...(mitm ? { mitmProxy: mitm } : {}) });
    await mkdir(`${plan.cwd}/.cache`, { recursive: true }).catch(() => undefined);
    note(`${record.snapshot.name} started (${record.snapshot.runner}, task folder ${plan.cwd}${domains.length ? `, sites: ${domains.join(", ")}` : ""}).`);
    const wrapped = await sandboxCommandDetailed(plan.command, plan.cwd, record.snapshot.credentials ?? [], plan.confineHome === undefined ? {} : { confineHome: plan.confineHome });
    const child = spawn(wrapped.command, { cwd: plan.cwd, env: plan.env as NodeJS.ProcessEnv, shell: true, stdio: [plan.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    if (plan.stdin !== undefined) { child.stdin?.on("error", () => undefined); child.stdin?.end(plan.stdin); }
    child.stdout?.on("data", (data: Buffer) => write(data.toString("utf8")));
    child.stderr?.on("data", (data: Buffer) => write(data.toString("utf8")));
    let timedOut = false;
    const stop = (): void => { void terminateProcessTree(child); };
    signal.addEventListener("abort", stop, { once: true });
    const timer = keepAlive ? undefined : setTimeout(() => { timedOut = true; note(`Timed out after ${record.snapshot.timeoutSec} seconds; stopping.`); stop(); }, record.snapshot.timeoutSec * 1000);
    const code = await new Promise<number | null>((done) => { child.once("error", (error) => { note(`Could not start: ${error.message}`); done(1); }); child.once("close", (exit) => done(exit)); });
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    const blocked = [...new Set(sandboxViolationLines(wrapped.commandId))].slice(0, 10);
    if (blocked.length > 0) note(`The sandbox blocked:\n${blocked.join("\n")}\nIf a site is missing, add it with frely task local add --net <site> and approve it with frely task local approve.`);
    await new Promise<void>((done) => logStream.end(done));
    const output = await logTail(runId);
    const extra = runner.finish ? await runner.finish(context, { code, output }).catch((error: unknown) => ({ error: { code: "finish_failed", message: error instanceof Error ? error.message : String(error) } })) : {};
    const status = signal.aborted ? "cancelled" : timedOut ? "timeout" : code === 0 ? "completed" : "failed";
    await save({ ...extra, ...(modelStats ? { modelStats: modelStats() } : {}), status, exitCode: code, endedAt: new Date().toISOString(), ...(blocked.length > 0 ? { blocked } : {}), ...(status === "failed" && !("error" in extra) ? { error: { code: "exit", message: `The program exited with code ${code ?? "unknown"}.` } } : {}) });
  } catch (error) {
    if (!logStream.closed) await new Promise<void>((done) => logStream.end(done));
    await save({ ...(modelStats ? { modelStats: modelStats() } : {}), status: signal.aborted ? "cancelled" : "failed", endedAt: new Date().toISOString(), error: { code: "start_failed", message: error instanceof Error ? error.message : String(error) } });
  } finally {
    await closeModel?.().catch(() => undefined);
    await shutdownSandbox().catch(() => undefined);
  }
}

/** Entry of `frely task __worker <runId>`: cancel on SIGTERM, ignore the terminal hang-up. */
export async function taskWorkerMain(runId: string, deps: WorkerDeps = defaultWorkerDeps): Promise<void> {
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort());
  process.on("SIGHUP", () => undefined);
  await executeTaskRun(runId, controller.signal, deps);
}
