import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { getAgent } from "../agents/registry.js";
import type { AgentId } from "../agents/types.js";
import { instancesDir } from "../runtime/work-root.js";
import { buildDefinition, removeDefinition, saveDefinition, tasksDir } from "../task/definition.js";
import { cancelTaskRun, startTask, waitForTaskRun, type ManagerDeps } from "../task/manager.js";
import { listTaskShares } from "../task/share-store.js";
import { unshareTask } from "../task/share.js";
import { readDelivery } from "./delivery.js";
import { FACTORY_CONFIG_ENV } from "../task/factory-config.js";
import { ensureWorkRootFor, folderSize } from "./measure.js";
import { recommend, probeHardware, type Recommendation, type TurnUsage } from "./probe.js";
import { createSessionCopy, removeSessionCopy } from "./session-copy.js";
import { listSessions, removeSession } from "./sessions.js";
import { FACTORY_FILES, checkFactory, type FactoryDefinition } from "./scaffold.js";

export const trialTaskName = (factory: string): string => `factory-try-${factory}`.slice(0, 63);
const MB = 1024 ** 2;

export async function readFactory(dir: string): Promise<FactoryDefinition> {
  const raw = await readFile(join(dir, FACTORY_FILES.definition), "utf8").catch(() => { throw new Error(`${dir} is not a factory (no ${FACTORY_FILES.definition}).`); });
  return JSON.parse(raw) as FactoryDefinition;
}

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
 * One trial round (D24: no approval, one run, in the task sandbox, reaching only the agent\'s model service): a throwaway copy of the factory,
 * the sample request from examples/request.md, the agent\'s own config folder. Reports time, disk growth and result size, and feeds them
 * into the recommendation. Memory peak and CPU are not sampled yet, so the defaults stand in for them.
 */
export async function tryFactory(dir: string, options: { waitSec?: number; manager?: ManagerDeps } = {}): Promise<TrialReport> {
  const definition = await readFactory(dir);
  const errors = (await checkFactory(dir)).filter((issue) => issue.level === "error");
  if (errors.length > 0) throw new Error(`Fix these first (frely task local factory check):\n${errors.map((issue) => `- ${issue.message}`).join("\n")}`);
  const request = (await readFile(join(dir, "examples", "request.md"), "utf8").catch(() => "")).trim();
  if (request === "" || /^A sample request a buyer might send/u.test(request)) throw new Error("examples/request.md is still the placeholder: write a real sample request there.");
  const adapter = getAgent(definition.agent as AgentId);
  const configVar = FACTORY_CONFIG_ENV[definition.agent]!;
  await mkdir(definition.agentConfigDir, { recursive: true, mode: 0o700 });
  const name = trialTaskName(definition.name);
  const later = new Date(Date.now() + 3600_000).toISOString();
  const built = buildDefinition({ name, runner: definition.agent as AgentId, command: request, cwd: dir, network: [...adapter.hosts], env: { [configVar]: definition.agentConfigDir }, timeoutSec: 1800 });
  await saveDefinition({ ...built, approvals: Object.fromEntries(adapter.hosts.map((host) => [host, later])) });
  const contextId = `try-${Date.now().toString(36)}`;
  const started = Date.now();
  try {
    const copy = await createSessionCopy(dir, contextId);
    const before = await folderSize(copy.dir);
    const record = await startTask(name, { trigger: "manual", workspace: "session", sessionDir: copy.dir }, options.manager);
    const final = await waitForTaskRun(record.runId, (options.waitSec ?? 100) * 1000).catch(() => record);
    let current = final;
    while (current.status === "running" || current.status === "queued") {
      if (Date.now() - started > 1800_000) { await cancelTaskRun(record.runId).catch(() => undefined); break; }
      current = await waitForTaskRun(record.runId, 100_000);
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    const delivery = await readDelivery(copy.dir, current.answer ?? "", { maxFileBytes: Number.MAX_SAFE_INTEGER, agentFailed: current.status !== "completed" });
    const outputBytes = delivery.files.reduce((sum, file) => sum + file.bytes, 0);
    const growth = Math.max(0, (await folderSize(copy.dir)) - before - outputBytes);
    const usage: TurnUsage = { memoryPeakBytes: 1024 ** 3, cpuCores: 1, seconds, instanceGrowthBytes: growth + outputBytes, downloadBytes: 100 * MB, outputBytes };
    const hardware = await probeHardware(await ensureWorkRootFor());
    const failed = current.status !== "completed";
    return { ok: !failed && delivery.state !== "failed", seconds, instanceGrowthBytes: growth, outputBytes, files: delivery.files.map((f) => f.path), answer: delivery.summary.slice(0, 400), state: delivery.state, usage, recommendation: recommend(hardware, usage), notMeasured: ["memory peak", "CPU use", "download size", "model cost"], ...(failed ? { error: current.error?.message ?? `The run ${current.status}.` } : {}) };
  } finally {
    await removeSessionCopy(contextId).catch(() => undefined);
    await removeDefinition(name).catch(() => undefined);
  }
}

export interface RemoveResult { readonly unshared: boolean; readonly sessionsRemoved: number; readonly configRemoved: boolean; readonly filesRemoved: boolean }

/** `factory remove`: stops selling, ends every buyer session (deleting copies) and deletes the factory agent\'s config folder. The factory folder stays unless asked. */
export async function removeFactory(dir: string, options: { deleteFiles?: boolean } = {}): Promise<RemoveResult> {
  const definition = await readFactory(dir);
  const shareName = (await listTaskShares()).find((share) => share.factory?.dir === dir)?.name;
  const unshared = shareName === undefined ? false : await unshareTask(shareName);
  if (shareName !== undefined) await removeDefinition(shareName).catch(() => undefined);
  const sessionsDir = join(tasksDir(), "factory");
  let sessionsRemoved = 0;
  for (const session of await listSessions(sessionsDir)) {
    if (session.factory !== (shareName ?? definition.name)) continue;
    await removeSessionCopy(session.contextId, instancesDir()); await removeSession(sessionsDir, session.contextId); sessionsRemoved += 1;
  }
  await removeDefinition(trialTaskName(definition.name)).catch(() => undefined);
  const configRemoved = await rm(definition.agentConfigDir, { recursive: true, force: true }).then(() => true, () => false);
  const filesRemoved = options.deleteFiles === true ? await rm(dir, { recursive: true, force: true }).then(() => true, () => false) : false;
  return { unshared, sessionsRemoved, configRemoved, filesRemoved };
}
