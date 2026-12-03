import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgent } from "../agents/registry.js";
import { ensureWorkRoot, instancesDir } from "../runtime/work-root.js";
import { getDefinition, tasksDir } from "./definition.js";
import { readDelivery } from "./delivery.js";
import { cancelTaskRun, startTask, waitForTaskRun, type ManagerDeps } from "./manager.js";
import { folderSize } from "./measure.js";
import { probeHardware, recommend, type Recommendation, type TurnUsage } from "./probe.js";
import { checkTaskFolder } from "./scaffold.js";
import { createSessionCopy, removeSessionCopy } from "./session-copy.js";
import { listSessions, removeSession } from "./sessions.js";

const MB = 1024 ** 2;
/** Where buyer sessions of shared tasks are recorded. */
export const sessionsDir = (): string => join(tasksDir(), "sessions");

export interface TrialReport {
  readonly ok: boolean;
  readonly seconds: number;
  readonly instanceGrowthBytes: number;
  readonly outputBytes: number;
  readonly files: string[];
  readonly answer: string;
  readonly state: string;
  readonly usage: TurnUsage;
  readonly recommendation: Recommendation;
  /** What this trial did not measure. */
  readonly notMeasured: string[];
  readonly error?: string;
}

/**
 * `frely task local start <name> --workspace session`: one trial round in a throwaway copy of the task folder with the sample request from
 * examples/request.md. No approval is needed (one run, in the task sandbox, reaching only the agent's own model service). Reports time, disk
 * growth and result size and turns them into the suggested limits. Memory peak and CPU are not sampled yet, so defaults stand in for them.
 */
export async function trialRun(name: string, options: { waitSec?: number; manager?: ManagerDeps } = {}): Promise<TrialReport> {
  const definition = await getDefinition(name);
  if (!definition) throw new Error(`No task named ${name}. See frely task local list.`);
  if (definition.runner === "script") throw new Error("A session run needs an agent task (frely task local add <name> --agent <id>).");
  const errors = (await checkTaskFolder(definition.cwd)).filter((issue) => issue.level === "error");
  if (errors.length > 0) throw new Error(`Fix these first:\n${errors.map((issue) => `- ${issue.message}`).join("\n")}`);
  const request = (await readFile(join(definition.cwd, "examples", "request.md"), "utf8").catch(() => "")).trim();
  if (request === "" || /^A sample request a buyer might send/u.test(request)) throw new Error("examples/request.md is still the placeholder: write a real sample request there.");
  const hosts = definition.runner === "agent" ? [] : getAgent(definition.runner).hosts;
  const contextId = `try-${Date.now().toString(36)}`;
  const started = Date.now();
  try {
    const copy = await createSessionCopy(definition.cwd, contextId);
    const before = await folderSize(copy.dir);
    const record = await startTask(name, { trigger: "manual", workspace: "session", sessionDir: copy.dir, input: request, sites: hosts }, options.manager);
    let current = await waitForTaskRun(record.runId, (options.waitSec ?? 100) * 1000).catch(() => record);
    while (current.status === "running" || current.status === "queued") {
      if (Date.now() - started > definition.timeoutSec * 1000) { await cancelTaskRun(record.runId).catch(() => undefined); break; }
      current = await waitForTaskRun(record.runId, 100_000);
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    const failed = current.status !== "completed";
    const delivery = await readDelivery(copy.dir, current.answer ?? "", { maxFileBytes: Number.MAX_SAFE_INTEGER, agentFailed: failed });
    const outputBytes = delivery.files.reduce((sum, file) => sum + file.bytes, 0);
    const growth = Math.max(0, (await folderSize(copy.dir)) - before - outputBytes);
    const usage: TurnUsage = { memoryPeakBytes: 1024 ** 3, cpuCores: 1, seconds, instanceGrowthBytes: growth + outputBytes, downloadBytes: 100 * MB, outputBytes };
    const hardware = await probeHardware(await ensureWorkRoot());
    return { ok: !failed && delivery.state !== "failed", seconds, instanceGrowthBytes: growth, outputBytes, files: delivery.files.map((f) => f.path), answer: delivery.summary.slice(0, 400), state: delivery.state, usage, recommendation: recommend(hardware, usage), notMeasured: ["memory peak", "CPU use", "download size", "model cost"], ...(failed ? { error: current.error?.message ?? `The run ${current.status}.` } : {}) };
  } finally {
    await removeSessionCopy(contextId).catch(() => undefined);
  }
}

/** Ends every buyer session of a shared task and deletes the copies. Used when the share stops or the task is removed. */
export async function endSessionsOf(taskName: string): Promise<number> {
  let count = 0;
  for (const session of await listSessions(sessionsDir())) {
    if (session.task !== taskName) continue;
    await removeSessionCopy(session.contextId, instancesDir()).catch(() => undefined);
    await removeSession(sessionsDir(), session.contextId);
    count += 1;
  }
  return count;
}
