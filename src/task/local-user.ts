import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, parse, resolve, sep } from "node:path";
import { WRITABLE_PATH_GROUPS } from "../runtime/sandbox.js";
import { workRoot } from "../runtime/work-root.js";
import { listWorkspaces } from "../runtime/workspace-registry.js";
import { getDefinition, listDefinitions, taskHash, updateDefinitions, type TaskDefinition } from "./definition.js";
import { nextCronTime, parseCron } from "./cron.js";
import type { TaskRunRecord, TaskTrigger } from "./run-store.js";
import { defaultTasksRoot } from "./scaffold.js";

/**
 * Existing files the command names (`./job.sh`, `bash scripts/x.sh`, `node run.js`), keyed by their real path, with their sha256.
 * The approval pins them: a file that changes after approval stops the task until the owner approves it again.
 */
export function localUserPins(definition: Pick<TaskDefinition, "command" | "cwd">): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const path of referencedPaths(definition)) {
    let real: string;
    try { real = realpathSync.native(path); if (!statSync(real).isFile()) continue; } catch { continue; }
    try { pins[real] = fileSha256(real); } catch { pins[real] = "unreadable"; }
  }
  return Object.fromEntries(Object.entries(pins).sort(([a], [b]) => a.localeCompare(b)));
}

/** The local approval covers the program, the files it names and when it is allowed to run. Pausing keeps the approval but forbids starts. */
export function localUserApprovalKey(definition: TaskDefinition, pins: Record<string, string> = localUserPins(definition)): string | undefined {
  const schedule = definition.schedule;
  if (!definition.localUser || !schedule || definition.root || definition.runner !== "script" ||
      definition.launch || definition.keepAlive || definition.worktree || definition.network.length || Object.keys(definition.env).length ||
      definition.model !== undefined || definition.fallbackModels?.length || definition.hash !== taskHash(definition)) return undefined;
  const parts: unknown[] = [definition.name, definition.hash, schedule.cron, schedule.timezone, schedule.catchUp ?? "once"];
  // A command that names no existing file keeps the key it had before files were pinned.
  if (Object.keys(pins).length > 0) parts.push(Object.entries(pins));
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export type LocalUserRequest = { scheduledFor?: string; input?: string; workspace?: string; credentials?: readonly string[]; sessionDir?: string; resume?: string; sites?: readonly string[] };

export function localUserRefusal(definition: TaskDefinition, trigger: TaskTrigger, request: LocalUserRequest): string | undefined {
  if (trigger !== "schedule" || request.input !== undefined || request.workspace !== undefined || request.credentials !== undefined ||
      request.sessionDir !== undefined || request.resume !== undefined || request.sites?.length) return "Local-user tasks can run only from their local cron schedule, without caller input.";
  const slot = Date.parse(request.scheduledFor ?? "");
  const schedule = definition.schedule;
  if (!Number.isFinite(slot) || !schedule?.enabled || slot <= Date.parse(schedule.since) ||
      nextCronTime(parseCron(schedule.cron), schedule.timezone, slot - 1) !== slot) return "No valid local-user cron slot.";
  const pins = localUserPins(definition);
  const key = localUserApprovalKey(definition, pins);
  if (key !== undefined && definition.localUserApproval !== undefined && key !== definition.localUserApproval) {
    const approved = definition.localUserPins ?? {};
    const changed = [...new Set([...Object.keys(approved), ...Object.keys(pins)])].filter((path) => approved[path] !== pins[path]);
    if (changed.length > 0) return `An approved script changed since approval (${changed.join(", ")}); it was not run. Review it, then re-approve: frely task local approve ${definition.name} --local-user`;
  }
  if (key === undefined || key !== definition.localUserApproval) return `The current task and schedule need local approval: frely task local approve ${definition.name} --local-user`;
  return undefined;
}

/**
 * Records (or clears, with null) the local-user approval on the definition, compare-and-swap: an approval is only
 * written while the definition and the files it pins still produce exactly its key, so a change during review
 * cannot slip in. The terminal approval and the relay's signed approval share this write.
 */
export async function writeLocalUserApproval(name: string, next: { key: string; pins: Record<string, string> } | null): Promise<void> {
  await updateDefinitions((current) => current.map((item) => {
    if (item.name !== name) return item;
    if (next && localUserApprovalKey(item) !== next.key) throw new Error("This task or a file it runs changed while you were reviewing it; approve again.");
    const { localUserApproval: _prior, localUserPins: _priorPins, ...rest } = item;
    return { ...rest, ...(next ? { localUserApproval: next.key, localUserPins: next.pins } : {}) };
  }));
}

let rootsForTests: readonly string[] | undefined;
/** Tests run their task folders under the temp folder: let them name the sandbox-writable roots instead. */
export function setLocalUserWritableRootsForTests(roots: readonly string[] | undefined): void { rootsForTests = roots; }

/**
 * Folders a sandboxed FrelyMCP command or a sandboxed task can write: the registered workspaces, the temp folders, the build-cache groups
 * an owner may open, the run work area, the task folders and every other task's own folder. `path:` grants arrive with each relay call
 * and are not known here; the content pins cover files under them.
 */
export async function sandboxWritableRoots(self?: string): Promise<string[]> {
  if (rootsForTests !== undefined) return [...rootsForTests];
  const home = (path: string): string => path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const others = (await listDefinitions()).filter((item) => item.name !== self && item.localUser !== true && item.root !== true).map((item) => item.cwd);
  return [
    ...await listWorkspaces(), tmpdir(), "/tmp", "/var/tmp", workRoot(), defaultTasksRoot(homedir()),
    ...Object.values(WRITABLE_PATH_GROUPS).flat().map(home), ...others,
  ].filter((path) => isAbsolute(path));
}

/**
 * A local-user task runs outside the sandbox, so neither its folder nor a file or folder its command names may be one a sandboxed
 * command can rewrite: that would turn any FrelyMCP client into an unsandboxed one. Checked when it is added, approved and before each run.
 */
export async function localUserWritableRefusal(definition: Pick<TaskDefinition, "name" | "command" | "cwd">): Promise<string | undefined> {
  let roots: string[];
  try { roots = await sandboxWritableRoots(definition.name); } catch (error) { return `Could not read the sandbox-writable folders (${error instanceof Error ? error.message : String(error)}); the local-user task was refused.`; }
  const fold = (path: string): string => process.platform === "darwin" || process.platform === "win32" ? path.toLowerCase() : path;
  const bases = [...new Set(roots.flatMap((root) => [normalize(root), realOr(root)]).map(fold))];
  const inside = (path: string): string | undefined => bases.find((base) => fold(path) === base || fold(path).startsWith(base.endsWith(sep) ? base : base + sep));
  const exposed: string[] = [];
  for (const path of [definition.cwd, ...referencedPaths(definition)]) {
    if (traversed(path).some((point) => inside(point) !== undefined)) exposed.push(path);
  }
  if (exposed.length === 0) return undefined;
  return `${definition.name} runs outside the sandbox, but ${[...new Set(exposed)].join(", ")} ${exposed.length > 1 ? "are" : "is"} in a folder that sandboxed FrelyMCP commands can write (a workspace, the temp folder or a task folder), so it was refused. Move the script and the task folder somewhere FrelyMCP commands cannot write and add the task again, or use --root, which runs a pinned root-owned copy of the command.`;
}

/** Read back the definition and approval before executing. Never run command text from a queued snapshot. */
export async function localUserRun(record: TaskRunRecord): Promise<{ command: string; cwd: string; timeoutSec: number; env: NodeJS.ProcessEnv }> {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error("Local-user tasks never run as root.");
  const definition = await getDefinition(record.snapshot.name);
  if (!definition || !definition.localUser || definition.hash !== record.snapshot.hash) throw new Error("The local-user task definition changed.");
  const refusal = localUserRefusal(definition, record.trigger, { ...record.snapshot, ...(record.scheduledFor === undefined ? {} : { scheduledFor: record.scheduledFor }) })
    ?? await localUserWritableRefusal(definition);
  if (refusal) throw new Error(refusal);
  return {
    command: definition.command, cwd: definition.cwd, timeoutSec: definition.timeoutSec,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir(), TMPDIR: tmpdir(), LANG: "en_US.UTF-8" },
  };
}

/** Absolute paths of the existing files and folders the command text names, resolved against the task folder. */
function referencedPaths(definition: Pick<TaskDefinition, "command" | "cwd">): string[] {
  const found = new Set<string>();
  // Shell words, split at operators, quotes and `=` (so `--config=./x` and `VAR=./x` count). `$HOME` and `~` are what the run gets.
  for (const raw of definition.command.split(/[\s;&|()<>`'"=]+/u)) {
    const word = raw.replace(/^\$\{HOME\}(?=\/|$)|^\$HOME(?=\/|$)|^~(?=\/|$)/u, homedir());
    if (word === "" || word.startsWith("-") || /[$*?[\]{}\\]/u.test(word)) continue;
    const path = resolve(definition.cwd, word);
    try { lstatSync(path); found.add(path); } catch { /* not a path on this computer */ }
  }
  return [...found];
}

/** Every place a path passes through: each symbolic link on the way (it can be repointed) and the final target. */
function traversed(path: string): string[] {
  const points: string[] = [];
  let pending = resolve(path).split(sep).filter(Boolean);
  let current = parse(resolve(path)).root;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") { current = dirname(current); continue; }
    const next = join(current, part);
    let link = false;
    try { link = lstatSync(next).isSymbolicLink(); } catch { return [...points, join(next, ...pending)]; }
    if (!link) { current = next; continue; }
    points.push(next);
    if (++hops > 40) return points;
    const target = resolve(current, readlinkSync(next));
    pending = [...target.split(sep).filter(Boolean), ...pending];
    current = parse(target).root;
  }
  return [...points, current];
}

function realOr(path: string): string {
  try { return realpathSync.native(path); } catch { return normalize(path); }
}

function fileSha256(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  const buffer = Buffer.alloc(1 << 20);
  try { for (let read = readSync(fd, buffer, 0, buffer.length, null); read > 0; read = readSync(fd, buffer, 0, buffer.length, null)) hash.update(buffer.subarray(0, read)); }
  finally { closeSync(fd); }
  return hash.digest("hex");
}
