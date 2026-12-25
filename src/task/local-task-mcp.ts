import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { refreshAccountTrust } from "../device/control.js";
import { observeIdentity } from "../trust/observe.js";
import { verifyApproval, type SignedApproval } from "../trust/record.js";
import { readTrustWithReason, type TrustRefresh } from "../trust/sync.js";
import { NO_TRUST_MESSAGE, TrustError } from "../trust/webauthn.js";
import { nextCronTime, parseCron } from "./cron.js";
import {
  MAX_COMMAND_BYTES, TASK_NAME, buildDefinition, buildSchedule, getDefinition, listDefinitions, removeDefinition,
  tasksDir, updateDefinitions, type TaskDefinition,
} from "./definition.js";
import { localUserApprovalKey, localUserPins, localUserWritableRefusal, writeLocalUserApproval } from "./local-user.js";
import { cancelTaskRun, defaultManagerDeps, type ManagerDeps } from "./manager.js";
import { controlLocalTask } from "./report.js";
import {
  approveCommand, approveShell, hasRootPin, isRootApproved, privilegedStep, revokeCommand, revokeShell, rootPlatform,
  type PrivilegedStep, type RootPlatform,
} from "./root.js";
import { effectiveTaskStatus, listTaskRuns, type TaskRunRecord } from "./run-store.js";
import { endSessionsOf } from "./session-trial.js";

/**
 * Device-local tasks (`frely task local`) over MCP, in three tools:
 *   local_task                  agent-facing, listed: list/show/add/schedule/start/stop/remove. It never approves:
 *                               `approve`/`revoke` are refused here, because approval is the relay's flow (the owner
 *                               signs with a passkey on the web, then the relay calls the hidden apply tool; on
 *                               macOS a root approval also shows the administrator dialog on this computer).
 *   local_task_approve_prepare  relay-made, never listed, read-only: what the owner is about to sign.
 *   local_task_approve_apply    relay-made, never listed: verifies the owner's signed approval itself, then pins
 *                               the root copy / records the local-user approval. One approval, one use.
 * Adding a root or local-user task only writes the definition; nothing runs outside the sandbox until approved,
 * and `start` refuses an unapproved root task and any local-user task (those run from their schedule only).
 */
export const LOCAL_TASK_TOOL = "local_task";
export const LOCAL_TASK_APPROVE_PREPARE_TOOL = "local_task_approve_prepare";
export const LOCAL_TASK_APPROVE_APPLY_TOOL = "local_task_approve_apply";
export const LOCAL_TASK_GRANT = "local_task";

export type LocalTaskApprovalMode = "root" | "local-user";

export interface LocalTaskMcpDeps {
  manager?: ManagerDeps;
  /** Tests stand in for the administrator dialog / sudo step so they never need root. */
  privileged?: PrivilegedStep;
  platform?: RootPlatform;
  uid?: number;
  /** Tests only: another pinned-copies folder. Never read from the environment. */
  rootDir?: string;
  now?: () => number;
  refreshTrust?: TrustRefresh;
  /** Where spent approval ids are kept; defaults to the tasks folder. */
  approvalStoreDir?: string;
}

/** The binding the owner signs, shared with the relay: sha256 of name, mode, approve/revoke and the definition hash, one per line. */
export function localTaskApprovalBinding(input: { name: string; mode: LocalTaskApprovalMode; revoke: boolean; hash: string | null }): string {
  return createHash("sha256").update(`${input.name}\n${input.mode}\n${input.revoke ? "revoke" : "approve"}\n${input.hash ?? ""}`).digest("hex");
}

const text = (args: Record<string, unknown>, key: string): string | undefined => {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string.`);
  return value;
};
const requiredText = (args: Record<string, unknown>, key: string): string => {
  const value = text(args, key);
  if (value === undefined || value === "") throw new Error(`${key} is required.`);
  return value;
};
const bool = (args: Record<string, unknown>, key: string): boolean | undefined => {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean.`);
  return value;
};

const localUserApproved = (definition: TaskDefinition): boolean =>
  definition.localUserApproval !== undefined && definition.localUserApproval === localUserApprovalKey(definition);

async function rootApproved(definition: TaskDefinition, deps: LocalTaskMcpDeps): Promise<boolean> {
  if (definition.root !== true) return false;
  try { return await isRootApproved(definition, deps.platform ?? rootPlatform(), deps.rootDir); } catch { return false; }
}

/** What list/show (and every change, read back) say about one task. The command is included: the agent wrote it. */
async function summarize(definition: TaskDefinition, runs: readonly TaskRunRecord[], deps: LocalTaskMcpDeps, now: number): Promise<Record<string, unknown>> {
  const schedule = definition.schedule;
  let nextRunAt: string | null = null;
  if (schedule?.enabled) {
    try { const next = nextCronTime(parseCron(schedule.cron), schedule.timezone, now); if (next !== undefined) nextRunAt = new Date(next).toISOString(); } catch { /* unreadable schedule */ }
  }
  const approvedRoot = await rootApproved(definition, deps);
  const approvedLocalUser = definition.localUser === true && localUserApproved(definition);
  return {
    name: definition.name,
    ...(definition.description ? { description: definition.description } : {}),
    runner: definition.runner,
    mode: definition.keepAlive ? "keep_alive" : schedule ? "cron" : "manual",
    command: definition.command,
    cwd: definition.cwd,
    timeoutSec: definition.timeoutSec,
    root: definition.root === true,
    localUser: definition.localUser === true,
    cron: schedule?.cron ?? null,
    timezone: schedule?.timezone ?? null,
    catchUp: schedule ? schedule.catchUp ?? "once" : null,
    enabled: definition.keepAlive ? definition.keepAlive.stopped !== true : schedule?.enabled === true,
    nextRunAt,
    hash: definition.hash,
    /** Root: the pinned copy of this exact definition exists. Local-user: the recorded approval covers it. Plain tasks need none: null. */
    approved: definition.root === true ? approvedRoot : definition.localUser === true ? approvedLocalUser : null,
    ...(definition.root === true ? { rootApproved: approvedRoot } : {}),
    ...(definition.localUser === true ? { localUserApproved: approvedLocalUser } : {}),
    runs: runs.filter((run) => run.snapshot.name === definition.name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5)
      .map((run) => ({
        runId: run.runId, status: effectiveTaskStatus(run, now), trigger: run.trigger, createdAt: run.createdAt,
        ...(run.startedAt ? { startedAt: run.startedAt } : {}), ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      })),
  };
}

async function requireTask(name: string): Promise<TaskDefinition> {
  const definition = await getDefinition(name);
  if (!definition) throw new Error(`No task named ${name} on this computer. Use local_task action=list to see them.`);
  return definition;
}

async function readBack(name: string, deps: LocalTaskMcpDeps): Promise<Record<string, unknown>> {
  const [definition, runs] = await Promise.all([requireTask(name), listTaskRuns()]);
  return summarize(definition, runs, deps, deps.now?.() ?? Date.now());
}

const approvalHint = (name: string, mode: LocalTaskApprovalMode): string =>
  `It is NOT approved yet and will not run ${mode === "root" ? "as root" : "outside the sandbox"} until the owner approves it: call local_task action=approve with name and mode="${mode}" through Frely (the owner signs with a passkey on the web${mode === "root" ? " and confirms the administrator dialog on this computer" : ""}), or the owner runs in their own terminal: frely task local approve ${name} --${mode}. Then read it back with action=show.`;

/** The agent-facing tool. Approval actions are refused here on purpose: only the relay's signed flow may approve. */
export async function runLocalTask(args: Record<string, unknown>, deps: LocalTaskMcpDeps = {}): Promise<Record<string, unknown>> {
  const action = requiredText(args, "action");
  if (action === "approve" || action === "revoke") {
    throw new Error(
      `local_task action=${action} is not handled on the device: approval goes through the Frely relay approval flow, where the owner signs with a passkey on the web (a root approval then shows the administrator dialog on this computer). ` +
      `Call local_task action=${action} with name and mode="root"|"local-user" through Frely so the relay can start that flow, or ask the owner to run in their own terminal: frely task local approve <name> --root|--local-user${action === "revoke" ? " --revoke" : ""}. ` +
      `Afterwards read the task back with action=show; approved must be true before it can run.`,
    );
  }
  const manager = deps.manager ?? defaultManagerDeps;
  if (action === "list") {
    const [definitions, runs] = await Promise.all([listDefinitions(), listTaskRuns()]);
    const now = deps.now?.() ?? Date.now();
    return { status: "ok", tasks: await Promise.all(definitions.map((definition) => summarize(definition, runs, deps, now))) };
  }
  const name = requiredText(args, "name");
  if (!TASK_NAME.test(name)) throw new Error("A task name is lower-case letters, digits and dashes (at most 63).");
  if (action === "show") return { status: "ok", task: await readBack(name, deps) };
  if (action === "add") return addTask(args, name, deps);
  if (action === "schedule") {
    const cron = text(args, "cron");
    const timezone = text(args, "timezone");
    const catchUp = text(args, "catchUp");
    const enabled = bool(args, "enabled");
    if (cron === undefined && (timezone !== undefined || catchUp !== undefined)) throw new Error("timezone and catchUp go with cron; to pause or resume pass enabled=false or enabled=true without cron.");
    if (cron !== undefined) {
      await controlLocalTask({ action: "schedule", name, cron, ...(timezone ? { timezone } : {}), ...(catchUp ? { catchUp } : {}), ...(enabled !== undefined ? { enabled } : {}) }, manager, { allowLocalUser: true });
    } else if (enabled !== undefined) {
      await controlLocalTask({ action: enabled ? "resume" : "pause", name }, manager, { allowLocalUser: true });
    } else {
      throw new Error("schedule needs cron (with optional timezone, catchUp once|skip and enabled), or enabled=false to pause / enabled=true to resume the current schedule.");
    }
    const task = await readBack(name, deps);
    const warnings = task.localUser === true && task.approved !== true
      ? [`The schedule changed, so the local-user approval no longer covers it. ${approvalHint(name, "local-user")}`] : [];
    return { status: "updated", task, ...(warnings.length ? { warnings } : {}) };
  }
  if (action === "start") {
    const definition = await requireTask(name);
    if (definition.localUser === true) {
      throw new Error(`${name} is a local-user task: it runs only from its approved local cron schedule, never on request. ${localUserApproved(definition) ? "It is approved; check its next run with action=show." : approvalHint(name, "local-user")}`);
    }
    if (definition.root === true && !(await rootApproved(definition, deps))) {
      throw new Error(`${name} runs as root and this version of it is not approved on this computer (never approved, or the task changed), so it was not started. ${approvalHint(name, "root")}`);
    }
    const result = await controlLocalTask({ action: definition.keepAlive ? "start" : "run", name }, manager);
    return { ...result, task: await readBack(name, deps) };
  }
  if (action === "stop") {
    const definition = await requireTask(name);
    if (definition.keepAlive) {
      const result = await controlLocalTask({ action: "stop", name }, manager);
      return { ...result, task: await readBack(name, deps) };
    }
    const active = (await listTaskRuns()).filter((run) => run.snapshot.name === name && ["running", "queued"].includes(effectiveTaskStatus(run)));
    if (active.length === 0) throw new Error(`${name} is not a keep-alive service and has no run in progress. Pause its schedule with action=schedule and enabled=false.`);
    const cancelled = await cancelTaskRun(active.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!.runId);
    return { status: "cancelled", runId: cancelled.runId, task: await readBack(name, deps) };
  }
  if (action === "remove") {
    const definition = await requireTask(name);
    await removeDefinition(name);
    await endSessionsOf(name).catch(() => 0);
    const warnings = definition.root === true
      ? [`A root approval of ${name} may remain on this computer (its pinned copy and sudo rule). Remove it with local_task action=revoke mode="root" through Frely, or in a terminal: ${revokeCommand(name)}.`] : [];
    return { status: "removed", name, ...(warnings.length ? { warnings } : {}) };
  }
  throw new Error("action must be one of list, show, add, schedule, start, stop, remove (approve and revoke go through the relay approval flow).");
}

async function addTask(args: Record<string, unknown>, name: string, deps: LocalTaskMcpDeps): Promise<Record<string, unknown>> {
  const command = text(args, "command");
  const commandFile = text(args, "commandFile");
  if ((command === undefined) === (commandFile === undefined)) throw new Error("add needs exactly one of command (the shell command text) or commandFile (a file holding it, absolute or relative to cwd).");
  const cwd = requiredText(args, "cwd");
  if (!isAbsolute(cwd)) throw new Error("cwd must be an absolute folder path on this computer.");
  if (!(await stat(cwd).then((info) => info.isDirectory(), () => false))) throw new Error(`The task folder ${cwd} does not exist.`);
  const root = bool(args, "root") === true;
  const localUser = bool(args, "localUser") === true;
  if (root && localUser) throw new Error("root and localUser cannot be combined: a task runs as root, as the local user outside the sandbox, or in the sandbox.");
  const cron = text(args, "cron");
  const timezone = text(args, "timezone");
  const catchUp = text(args, "catchUp");
  if (cron === undefined && (timezone !== undefined || catchUp !== undefined)) throw new Error("timezone and catchUp go with cron.");
  if (localUser && cron === undefined) throw new Error("A local-user task needs a cron schedule: it runs only from its approved local schedule.");
  const timeoutSec = args.timeoutSec;
  if (timeoutSec !== undefined && (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec))) throw new Error("timeoutSec must be an integer number of seconds.");
  const replace = bool(args, "replace") === true;
  const previous = await getDefinition(name);
  if (previous && !replace) throw new Error(`A task named ${name} exists. Pass replace=true to change it (a changed root or local-user task needs approval again).`);
  let commandText = command;
  if (commandFile !== undefined) {
    const file = resolve(cwd, commandFile);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`commandFile ${file} is not a file.`);
    if (info.size > MAX_COMMAND_BYTES) throw new Error(`commandFile ${file} is larger than 16 KiB.`);
    commandText = await readFile(file, "utf8");
  }
  const now = new Date(deps.now?.() ?? Date.now());
  let definition = buildDefinition({
    name, command: commandText!, cwd,
    ...(timeoutSec === undefined ? {} : { timeoutSec }),
    ...(root ? { root: true } : {}),
    ...(localUser ? { localUser: true } : {}),
  }, previous, now);
  if (cron !== undefined) definition = { ...definition, schedule: buildSchedule(cron, timezone, now, catchUp ?? previous?.schedule?.catchUp) };
  const description = text(args, "description");
  if (description !== undefined) {
    const { description: _prior, ...rest } = definition;
    const cleaned = description.replace(/\s+/gu, " ").trim().slice(0, 200);
    definition = cleaned ? { ...rest, description: cleaned } : rest;
  }
  if (definition.localUser) {
    const refusal = await localUserWritableRefusal(definition);
    if (refusal) throw new Error(refusal);
  }
  // The definition only: a root or local-user task is never approved by adding it, and replacing one drops its old approval.
  await updateDefinitions((current) => {
    if (!replace && current.some((item) => item.name === name)) throw new Error(`A task named ${name} exists. Pass replace=true to change it.`);
    return [...current.filter((item) => item.name !== name), definition];
  });
  const warnings: string[] = [];
  if (previous?.root === true) warnings.push(`An earlier root approval of ${name} may remain on this computer (its pinned copy and sudo rule); it does not cover this version. Remove it with local_task action=revoke mode="root" through Frely, or in a terminal: ${revokeCommand(name)}.`);
  if (root) warnings.push(approvalHint(name, "root"));
  if (localUser) warnings.push(approvalHint(name, "local-user"));
  return {
    status: previous ? "updated" : "added",
    approvalRequired: root ? "root" : localUser ? "local-user" : null,
    task: await readBack(name, deps),
    ...(warnings.length ? { warnings } : {}),
  };
}

function approvalRequest(args: Record<string, unknown>): { name: string; mode: LocalTaskApprovalMode; revoke: boolean } {
  const name = requiredText(args, "name");
  if (!TASK_NAME.test(name)) throw new Error("Invalid task name.");
  const mode = requiredText(args, "mode");
  if (mode !== "root" && mode !== "local-user") throw new Error('mode must be "root" or "local-user".');
  return { name, mode, revoke: bool(args, "revoke") === true };
}

/** Checks the definition matches the requested mode and, for a local-user approval, that the terminal path would accept it. */
async function checkApprovable(definition: TaskDefinition, mode: LocalTaskApprovalMode, revoke: boolean): Promise<{ pins: Record<string, string>; key: string | undefined }> {
  if (mode === "root" && definition.root !== true) throw new Error(`${definition.name} is not a root task. Add it with local_task action=add and root=true first.`);
  if (mode === "local-user" && definition.localUser !== true) throw new Error(`${definition.name} is not a local-user task. Add it with local_task action=add and localUser=true (with a cron schedule) first.`);
  const pins = mode === "local-user" ? localUserPins(definition) : {};
  const key = mode === "local-user" ? localUserApprovalKey(definition, pins) : undefined;
  if (mode === "local-user" && !revoke) {
    if (key === undefined) throw new Error("This local-user task needs a valid cron schedule before it can be approved.");
    const refusal = await localUserWritableRefusal(definition);
    if (refusal) throw new Error(refusal);
  }
  return { pins, key };
}

/** Relay-made, read-only: exactly what the owner is asked to sign. Changes nothing. */
export async function prepareLocalTaskApproval(args: Record<string, unknown>, deps: LocalTaskMcpDeps = {}): Promise<Record<string, unknown>> {
  const { name, mode, revoke } = approvalRequest(args);
  const definition = await getDefinition(name);
  if (!definition) {
    // Revoking root needs no definition: the task may already be removed or replaced, and its pin must still be removable.
    if (mode === "root" && revoke) {
      let alreadyApproved = false;
      try { alreadyApproved = await hasRootPin(name, deps.platform ?? rootPlatform(), deps.rootDir); } catch { alreadyApproved = false; }
      return { name, mode, revoke, hash: null, command: null, cwd: null, timeoutSec: null, schedule: null, alreadyApproved, warnings: [] };
    }
    throw new Error(`No task named ${name} on this computer.`);
  }
  // A root revocation is allowed whatever the definition now is: the pin it removes may belong to an earlier version.
  const { pins } = mode === "root" && revoke ? { pins: {} } : await checkApprovable(definition, mode, revoke);
  const warnings: string[] = [];
  let alreadyApproved: boolean;
  if (mode === "root") {
    alreadyApproved = await rootApproved(definition, deps);
    if (!revoke) {
      warnings.push("The command text is pinned into a root-owned file; changing the task needs a new approval.");
      warnings.push("Files this command calls from places the user (or a program of theirs) can write are NOT protected by the pin: whoever can change them can run code as root.");
    }
  } else {
    alreadyApproved = localUserApproved(definition);
    if (!revoke) {
      warnings.push("The task will run as the device owner, OUTSIDE the sandbox, from its local schedule only. It can access anything the owner can, including the network.");
      const pinned = Object.keys(pins);
      if (pinned.length > 0) warnings.push(`Pinned files (a change to any of them stops the task until it is approved again): ${pinned.join(", ")}. Files reached indirectly (sourced or imported by a script) are not pinned.`);
      if (definition.schedule && !definition.schedule.enabled) warnings.push("The schedule is paused; approval is kept while paused, and resuming starts running it.");
    }
  }
  if (alreadyApproved && !revoke) warnings.push("This exact version is already approved.");
  return {
    name, mode, revoke,
    hash: definition.hash,
    command: definition.command,
    cwd: definition.cwd,
    timeoutSec: definition.timeoutSec,
    schedule: definition.schedule
      ? { cron: definition.schedule.cron, timezone: definition.schedule.timezone, catchUp: definition.schedule.catchUp ?? "once", enabled: definition.schedule.enabled }
      : null,
    alreadyApproved,
    warnings,
    ...(mode === "local-user" && !revoke ? { pinnedFiles: Object.keys(pins) } : {}),
  };
}

let spentQueue: Promise<unknown> = Promise.resolve();
/** One approval, one use: the id is recorded on disk before the privileged step, so a replay (even after a restart) is refused. */
function spendApproval(id: string, exp: string, directory: string, now: number): Promise<void> {
  const run = spentQueue.then(async () => {
    const path = join(directory, "local-task-approvals.json");
    let spent: Record<string, string> = {};
    try { spent = JSON.parse(await readFile(path, "utf8")) as Record<string, string>; } catch { /* first use */ }
    for (const [key, end] of Object.entries(spent)) if (Date.parse(end) < now - 24 * 3600_000) delete spent[key];
    if (spent[id] !== undefined) throw new TrustError("approval_replayed", "This approval was already used on this computer. Ask the owner to approve again.");
    spent[id] = exp;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(spent)}\n`, { mode: 0o600 });
    await rename(temp, path);
    await chmod(path, 0o600).catch(() => undefined);
  });
  spentQueue = run.catch(() => undefined);
  return run;
}

/**
 * Relay-made: applies the owner's passkey-signed approval. The signature, grant and binding are verified here, the
 * definition hash must still be the one that was signed, and the approval is spent before anything privileged runs,
 * so no failure or replay can run the step twice. Without a valid approval nothing is executed.
 */
export async function applyLocalTaskApproval(args: Record<string, unknown>, deps: LocalTaskMcpDeps = {}): Promise<Record<string, unknown>> {
  const { name, mode, revoke } = approvalRequest(args);
  const hash = args.hash === null || args.hash === undefined || args.hash === "" ? null : text(args, "hash")!;
  if (hash !== null && !/^[0-9a-f]{64}$/u.test(hash)) throw new Error("hash is invalid.");
  const approval = args.approval as SignedApproval | undefined;
  if (!approval || typeof approval !== "object") throw new TrustError("approval_missing", "No signed approval was given; nothing was approved or revoked.");
  const now = deps.now?.() ?? Date.now();
  const identity = observeIdentity();
  if (!identity) throw new TrustError("device_not_bound");
  const { trust, problem } = await readTrustWithReason({ relayUrl: identity.relayUrl, userId: identity.userId }, deps.refreshTrust ?? refreshAccountTrust);
  if (!trust) throw new TrustError("no_trust_record", problem ?? NO_TRUST_MESSAGE);
  const payload = verifyApproval(approval, { record: trust.record, device: identity.device, deviceKey: identity.deviceKey, now });
  if (payload.grant?.kind !== LOCAL_TASK_GRANT) throw new TrustError("wrong_grant", "This approval is not for a local task; nothing was executed.");
  // A null hash (root revoke after removal) binds as the empty last line; the literal "null" spelling is accepted too,
  // since either string only counts with the owner's signature over it.
  const bindings = [localTaskApprovalBinding({ name, mode, revoke, hash }),
    ...(hash === null ? [createHash("sha256").update(`${name}\n${mode}\n${revoke ? "revoke" : "approve"}\nnull`).digest("hex")] : [])];
  if (payload.bind?.tool !== LOCAL_TASK_APPROVE_APPLY_TOOL || !bindings.includes(payload.bind.cmdHash ?? "")) {
    throw new TrustError("bind_mismatch", "This approval was signed for a different task, mode or version; nothing was executed. Ask the owner to approve the current version.");
  }
  // Re-read and re-check everything the signature covers before spending the approval.
  const definition = await getDefinition(name);
  const rootRevoke = mode === "root" && revoke;
  if (!definition && !rootRevoke) throw new Error(`No task named ${name} on this computer; nothing was executed.`);
  if (definition && !rootRevoke && definition.hash !== hash) {
    throw new Error(`${name} changed since the owner approved it (hash ${definition.hash.slice(0, 12)} now, ${(hash ?? "none").slice(0, 12)} approved); nothing was executed. Ask the owner to approve the current version.`);
  }
  const checked = definition && !rootRevoke ? await checkApprovable(definition, mode, revoke) : { pins: {}, key: undefined };
  let platform: RootPlatform | undefined;
  let uid: number | undefined;
  if (mode === "root") {
    platform = deps.platform ?? rootPlatform();
    if (!revoke) {
      uid = deps.uid ?? process.getuid?.();
      if (uid === undefined || uid < 1) throw new Error("Cannot tell the user id of this account, or it is root; a root task is approved for a normal user account.");
    }
    if (platform === "linux" && !deps.privileged && !process.stdin.isTTY) {
      throw new Error(`Approving or revoking a root task on Linux needs a terminal: sudo asks for the owner's password there, and this service has none. Ask the owner to run in their own terminal: ${revoke ? revokeCommand(name) : approveCommand(name)}`);
    }
  }
  await spendApproval(payload.id, payload.exp, deps.approvalStoreDir ?? tasksDir(), now);
  if (mode === "root") {
    const privileged = deps.privileged ?? privilegedStep(platform!);
    if (revoke) {
      await privileged(revokeShell(name, platform!, deps.rootDir));
    } else {
      await privileged(approveShell({ name, hash: definition!.hash, command: definition!.command, uid: uid! }, platform!, deps.rootDir));
      if (!(await isRootApproved(definition!, platform!, deps.rootDir))) throw new Error("The administrator step ended but the pinned file is not there. Nothing is approved.");
    }
  } else if (revoke) {
    await writeLocalUserApproval(name, null);
  } else {
    await writeLocalUserApproval(name, { key: checked.key!, pins: checked.pins });
  }
  return { status: revoke ? "revoked" : "approved", name, mode, hash };
}
