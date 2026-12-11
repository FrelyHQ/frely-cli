import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AGENT_IDS } from "../agents/registry.js";
import type { AgentId, TaskLaunch } from "../agents/types.js";
import { isValidTimezone, nextCronTime, parseCron } from "./cron.js";

/**
 * Runners: `script` runs a shell command in the sandbox and gets its model through the model proxy. Any other runner is an agent installed
 * on this computer (src/agents/registry.ts) that runs the task text as its prompt, with its own model settings.
 */
export const RUNNERS = ["script", ...AGENT_IDS, "agent"] as const;
/** `agent`: any agent started by the `launch` data of the definition (ACP or a command), no dedicated adapter. */
export type RunnerId = "script" | AgentId | "agent";

export const TASK_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;
export const MAX_COMMAND_BYTES = 16 * 1024;
export const DEFAULT_TIMEOUT_SEC = 3600;
export const MAX_TIMEOUT_SEC = 24 * 3600;

export interface TaskSchedule {
  readonly cron: string;
  readonly timezone: string;
  readonly enabled: boolean;
  /** Omitted for existing schedules: run a missed slot once. */
  readonly catchUp?: "once" | "skip";
  /** When the schedule was last saved: missed runs are counted from here. */
  readonly since: string;
}

/**
 * A task definition: the name, what runs, where, with what reach. Everything that decides what the task can do is in `hash`, so a change
 * is visible (and, for a shared task, forces a new approval). The schedule and the approvals are not part of the hash.
 */
export interface TaskDefinition {
  readonly version: 1;
  readonly name: string;
  readonly runner: RunnerId;
  /** Runner `agent`: how to start it. */
  readonly launch?: TaskLaunch;
  /** `script`: the shell command. An agent: the prompt. */
  readonly command: string;
  /** Absolute folder: the working directory, and the only place the task can write besides the temp folder. */
  readonly cwd: string;
  /** Extra sites the task may reach, asked for through a device approval. */
  readonly network: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutSec: number;
  /** Frely model name for runners that use a model; the model proxy picks the local or gateway endpoint (see src/task/model-route.ts). */
  readonly model?: string;
  /** Models tried in order when the first cannot be started (unreachable, unknown model, authentication error). */
  readonly fallbackModels?: readonly string[];
  /** Run in a fresh git worktree of `cwd` (agents). */
  readonly worktree?: boolean;
  /** Runs as root, outside the sandbox, as the exact command the owner approved with `frely task local approve <name> --root` (see root.ts). Part of the hash only when true. */
  readonly root?: true;
  /** Only the local schedule may start this owner-approved, non-root command. */
  readonly localUser?: true;
  readonly localUserApproval?: string;
  /** Real path -> sha256 of each existing file the command names, as approved (local-user.ts). A changed file stops the task. */
  readonly localUserPins?: Readonly<Record<string, string>>;
  readonly schedule?: TaskSchedule;
  /** A resident service: restarted when it exits, no run timeout, never with a schedule (see keep-alive.ts). `stopped` is the owner's stop, kept across restarts and not part of the hash. */
  readonly keepAlive?: { readonly healthUrl?: string; readonly stopped?: boolean };
  /** One line the owner wrote for the web Tasks page. Not part of the hash. */
  readonly description?: string;
  /** Approved site -> end of the approval (ISO). */
  readonly approvals: Readonly<Record<string, string>>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly hash: string;
}

export interface TaskDefinitionInput {
  readonly name: string;
  readonly runner?: RunnerId;
  readonly launch?: TaskLaunch;
  readonly command: string;
  readonly cwd: string;
  readonly network?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutSec?: number;
  readonly model?: string;
  readonly fallbackModels?: readonly string[];
  readonly worktree?: boolean;
  readonly root?: boolean;
  readonly localUser?: boolean;
  readonly keepAlive?: { readonly healthUrl?: string };
}

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/u;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/u;
/** Names a definition cannot set: the sandbox and the model proxy set these. */
const RESERVED_ENV = /^(PATH|HOME|OPENAI_.*|ANTHROPIC_.*|FRELY_.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|LD_.*|DYLD_.*|NODE_OPTIONS|BUN_OPTIONS)$/u;

/** A health URL must stay on this computer: loopback only. */
export function isLoopbackUrl(text: string): boolean {
  try { const url = new URL(text); return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") && url.username === "" && url.password === ""; } catch { return false; }
}

export function taskHash(definition: Pick<TaskDefinition, "launch" | "runner" | "command" | "cwd" | "network" | "env" | "timeoutSec" | "model" | "fallbackModels" | "worktree"> & { keepAlive?: { healthUrl?: string }; root?: boolean; localUser?: boolean }): string {
  const canonical = JSON.stringify({
    runner: definition.runner, ...(definition.launch ? { launch: { kind: definition.launch.kind, command: definition.launch.command, resumeArgs: definition.launch.resumeArgs ?? null } } : {}), command: definition.command, cwd: definition.cwd, network: [...definition.network].sort(),
    env: Object.fromEntries(Object.entries(definition.env).sort(([a], [b]) => a.localeCompare(b))), timeoutSec: definition.timeoutSec,
    model: definition.model ?? null, fallbackModels: definition.fallbackModels ?? [], worktree: definition.worktree ?? false,
    ...(definition.keepAlive ? { keepAlive: { healthUrl: definition.keepAlive.healthUrl ?? null } } : {}),
    // Only when true, so the hash of every task that is not a root task stays what it was.
    ...(definition.root ? { root: true } : {}),
    ...(definition.localUser ? { localUser: true } : {}),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function buildDefinition(input: TaskDefinitionInput, previous?: TaskDefinition, now = new Date()): TaskDefinition {
  if (!TASK_NAME.test(input.name)) throw new Error("A task name is lower-case letters, digits and dashes (at most 63).");
  const runner = input.runner ?? "script";
  if (!RUNNERS.includes(runner)) throw new Error(`Unknown runner ${JSON.stringify(runner)}. Use ${RUNNERS.join(" or ")}.`);
  if (runner === "agent" ? input.launch === undefined : input.launch !== undefined) throw new Error(runner === "agent" ? "An agent task needs a launch command (--acp or --launch)." : "A launch command belongs to an agent task only.");
  if (input.launch && (input.launch.command.trim() === "" || Buffer.byteLength(input.launch.command, "utf8") > 2048 || /\0/u.test(input.launch.command))) throw new Error("The launch command must be 1 to 2048 characters.");
  const command = input.command.trim();
  if (command === "" || Buffer.byteLength(command, "utf8") > MAX_COMMAND_BYTES) throw new Error(`A task needs a ${runner === "script" ? "command" : "prompt"} of at most 16 KiB.`);
  if (!isAbsolute(input.cwd)) throw new Error("The task folder must be an absolute path.");
  const network = [...new Set((input.network ?? []).map((host) => host.trim().toLowerCase()))];
  for (const host of network) if (!HOST.test(host) || host === "*") throw new Error(`Invalid site ${JSON.stringify(host)}. Use a host name such as registry.npmjs.org.`);
  const env = { ...(input.env ?? {}) };
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_NAME.test(key) || RESERVED_ENV.test(key)) throw new Error(`Environment name ${JSON.stringify(key)} is not allowed.`);
    if (typeof value !== "string" || /[\0]/u.test(value) || Buffer.byteLength(value, "utf8") > 4096) throw new Error(`Environment value of ${key} is invalid.`);
  }
  if (input.keepAlive && runner !== "script") throw new Error("Only a script can be kept alive.");
  if (input.keepAlive?.healthUrl !== undefined && !isLoopbackUrl(input.keepAlive.healthUrl)) throw new Error("--health-url must be http://127.0.0.1:<port>/... or http://localhost:<port>/... (this computer only).");
  if (input.root === true) {
    if (runner !== "script") throw new Error("--root is only for a plain script command, not an agent.");
    if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("--root is not supported on this system (macOS and Linux only).");
    if (Object.keys(env).length > 0) throw new Error("--root cannot be combined with --env: a root task runs with a fixed environment.");
    if (network.length > 0) throw new Error("--root cannot be combined with --net: a root task does not run in the sandbox, so site limits do not apply.");
    if (input.model !== undefined || (input.fallbackModels?.length ?? 0) > 0) throw new Error("--root cannot be combined with --model or --fallback-model: a root task gets no model proxy.");
    if (input.keepAlive) throw new Error("--root cannot be combined with --keep-alive.");
    if (input.worktree === true) throw new Error("--root cannot be combined with a worktree.");
  }
  if (input.localUser === true) {
    if (runner !== "script" || input.root || input.keepAlive || input.worktree || network.length || Object.keys(env).length || input.model !== undefined || input.fallbackModels?.length) {
      throw new Error("--local-user is only for a scheduled plain command, without root, a worktree, keep-alive, a model, sites or custom environment.");
    }
    if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("--local-user is not supported on this system (macOS and Linux only).");
  }
  const timeoutSec = input.keepAlive ? MAX_TIMEOUT_SEC : (input.timeoutSec ?? DEFAULT_TIMEOUT_SEC);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) throw new Error(`The timeout must be 1 to ${MAX_TIMEOUT_SEC} seconds.`);
  const stamp = now.toISOString();
  const core = {
    runner, ...(input.launch ? { launch: { kind: input.launch.kind, command: input.launch.command.trim(), ...(input.launch.resumeArgs === undefined ? {} : { resumeArgs: input.launch.resumeArgs }) } } : {}), command, cwd: input.cwd, network, env, timeoutSec,
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.fallbackModels === undefined || input.fallbackModels.length === 0 ? {} : { fallbackModels: [...input.fallbackModels] }),
    ...(input.worktree === true ? { worktree: true } : {}),
    ...(input.keepAlive ? { keepAlive: { ...(input.keepAlive.healthUrl === undefined ? {} : { healthUrl: input.keepAlive.healthUrl }) } } : {}),
    ...(input.root === true ? { root: true as const } : {}),
    ...(input.localUser === true ? { localUser: true as const } : {}),
  };
  const hash = taskHash(core);
  // Approvals follow the sites: a site that stays keeps its approval.
  const approvals = Object.fromEntries(Object.entries(previous?.approvals ?? {}).filter(([host]) => network.includes(host)));
  return {
    version: 1, name: input.name, ...core, approvals, ...(previous?.schedule && !input.keepAlive ? { schedule: previous.schedule } : {}), ...(previous?.description ? { description: previous.description } : {}),
    createdAt: previous?.createdAt ?? stamp, updatedAt: stamp, hash,
  };
}

export function buildSchedule(cron: string, timezone: string | undefined, now = new Date(), catchUp: string = "once"): TaskSchedule {
  if (catchUp !== "once" && catchUp !== "skip") throw new Error("--catch-up must be once or skip.");
  const zone = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  if (!isValidTimezone(zone)) throw new Error(`Unknown time zone ${JSON.stringify(zone)}. Use an IANA name such as Asia/Shanghai or UTC.`);
  const spec = parseCron(cron);
  if (nextCronTime(spec, zone, now.getTime()) === undefined) throw new Error("This schedule never runs.");
  return { cron: cron.trim().replace(/\s+/gu, " "), timezone: zone, enabled: true, since: now.toISOString(), ...(catchUp === "skip" ? { catchUp } : {}) };
}

export function approvedSites(definition: Pick<TaskDefinition, "network" | "approvals">, now = Date.now()): string[] {
  return definition.network.filter((host) => { const end = definition.approvals[host]; return end !== undefined && Date.parse(end) > now; });
}

const configRoot = (): string => process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
/** Definitions, run records, logs: `~/.config/frely/tasks`. Outside every task's folder, so a task cannot edit its own definition. */
export const tasksDir = (): string => join(configRoot(), "frely", "tasks");
const definitionsPath = (): string => join(tasksDir(), "definitions.json");

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(tasksDir(), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
}

export async function listDefinitions(): Promise<TaskDefinition[]> {
  const raw = await readFile(definitionsPath(), "utf8").catch(() => null);
  if (raw === null) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("The task definitions file is not valid JSON."); }
  const list = (value as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(list)) throw new Error("The task definitions file is not valid.");
  return (list as TaskDefinition[]).filter((item) => item && item.version === 1 && TASK_NAME.test(item.name)).sort((a, b) => a.name.localeCompare(b.name));
}

export async function getDefinition(name: string): Promise<TaskDefinition | undefined> {
  return (await listDefinitions()).find((item) => item.name === name);
}

let queue: Promise<unknown> = Promise.resolve();
/** Read-modify-write one at a time inside this process, so two commands in the daemon cannot lose each other's change. */
export function updateDefinitions(change: (current: TaskDefinition[]) => TaskDefinition[]): Promise<TaskDefinition[]> {
  const run = queue.then(async () => {
    const next = change(await listDefinitions());
    await writeJson(definitionsPath(), { version: 1, tasks: next });
    return next;
  });
  queue = run.catch(() => undefined);
  return run;
}

export async function saveDefinition(definition: TaskDefinition): Promise<void> {
  await updateDefinitions((current) => [...current.filter((item) => item.name !== definition.name), definition]);
}

export async function removeDefinition(name: string): Promise<boolean> {
  let removed = false;
  await updateDefinitions((current) => current.filter((item) => { if (item.name === name) removed = true; return item.name !== name; }));
  return removed;
}

export { writeJson as writeTaskJson };
