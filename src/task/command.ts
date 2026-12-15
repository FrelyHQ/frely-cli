import { checkTeamWorkshopEndpoint, readWorkshopWorkerKey, runTeamWorkshopWorker } from "./team-workshop-worker.js";
import { readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { findBinary } from "../agents/detect.js";
import { getAgent } from "../agents/registry.js";
import { approveSites, type ApprovalDeps } from "../agent/local/approvals.js";
import { ControllerError, EXIT } from "../controller/client.js";
import { MAX_COMMAND_BYTES, TASK_NAME, buildDefinition, buildSchedule, getDefinition, listDefinitions, removeDefinition, saveDefinition, updateDefinitions, type TaskDefinition } from "./definition.js";
import { approvedSites } from "./definition.js";
import { cancelTaskRun, defaultManagerDeps, describeRun, startTask, TaskError, waitForTaskRun, type ManagerDeps } from "./manager.js";
import { effectiveTaskStatus, listTaskRuns, resolveTaskRun, taskLogPath } from "./run-store.js";
import { nextCronTime, parseCron } from "./cron.js";
import { startKeepAlive, stopKeepAlive } from "./keep-alive.js";
import { localUserApprovalKey, localUserPins, localUserWritableRefusal } from "./local-user.js";
import { approveCommand, approveShell, isRootApproved, privilegedStep, revokeCommand, revokeShell, rootPlatform, rootScriptText, type RootApprovalDeps } from "./root.js";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TaskLaunch } from "../agents/types.js";
import { AGENT_CONFIG_ENV } from "./agent-login.js";
import { defaultTasksRoot, scaffoldTask } from "./scaffold.js";
import { endSessionsOf, trialRun } from "./session-trial.js";

export interface TaskIo {
  out(text: string): void;
  err(text: string): void;
  interactive: boolean;
}

export const TASK_USAGE = `Usage:
  frely task local workshop connect <https-workshop-endpoint> (macOS; paste the key when asked, or set FRELY_WORKSHOP_KEY)
  frely task local add <name> [--cwd <dir>] [--net <site>]... [--env K=V]... [--timeout <seconds>] [--model <name> [--fallback-model <name>]...] [--cron "<m h dom mon dow>" [--tz <zone>] [--catch-up once|skip] | --keep-alive [--health-url http://127.0.0.1:<port>/health]] [--description "<one line>"] [--replace] [--root | --local-user] [--agent pi|codex|claude-code [--agent-config <dir>] | --acp "<agent command>" | --launch "<command that reads the prompt on stdin>" [--resume-args="<args, {session} = id>"]] [(-- <command or prompt...> | --command-file <path>)]
    (--agent without --cwd creates the task folder ~/Frely/tasks/<name>: README.md, AGENTS.md, .agents/skills, examples/, deps/, in/, out/; inside the command sandbox it only creates the folder and a draft: run frely task local add --draft <name> in your own terminal)
  frely task local list [--json]
  frely task local show <name> [--json]
  frely task local remove <name>
  frely task local schedule <name> (--cron "<m h dom mon dow>" [--tz <zone>] [--catch-up once|skip] | --pause | --resume | --clear)
  frely task local approve <name>
  frely task local approve <name> --local-user [--revoke]  (owner approval at a terminal, schedule only)
  frely task local approve <name> --root [--revoke]    (a --root task: the owner approves the exact command to run as root, at a terminal)
  frely task local stop <name>    (a keep-alive service: stop it and keep it stopped)
  frely task local start <name> [--wait [--wait-sec <n>]] [--json]
  frely task local start <name> --workspace session    (one trial round of examples/request.md in a throwaway copy; prints time, disk use and suggested limits)
Runs (task runs and item calls share these):
  frely result list [<name>] [--json]
  frely result [<runId>|--last] [--wait [--wait-sec <n>]] [--json]
  frely result [<runId>|--last] --log [--lines <n>] [--follow]
  frely result cancel [<runId>|--last]
`;

const fail = (message: string, code: number = EXIT.cli): never => { throw new ControllerError(message, code); };
const has = (args: readonly string[], name: string): boolean => args.includes(name);

function values(args: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) fail(`${name} needs a value.`);
    out.push(next!);
  }
  return out;
}
const value = (args: readonly string[], name: string): string | undefined => values(args, name).at(-1);

const FLAGS_WITH_VALUE = new Set(["--agent-config", "--draft", "--workspace", "--description", "--cwd", "--net", "--env", "--timeout", "--cron", "--tz", "--catch-up", "--health-url", "--wait-sec", "--lines", "--task", "--model", "--fallback-model", "--agent", "--command-file", "--acp", "--launch"]);
function positional(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) { if (FLAGS_WITH_VALUE.has(arg)) index += 1; continue; }
    out.push(arg);
  }
  return out;
}

const shellQuote = (text: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

function parseEnv(items: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const item of items) {
    const at = item.indexOf("=");
    if (at < 1) fail(`--env needs NAME=value, got ${JSON.stringify(item)}.`);
    env[item.slice(0, at)] = item.slice(at + 1);
  }
  return env;
}

export function waitMs(args: readonly string[]): number {
  const seconds = value(args, "--wait-sec");
  if (seconds === undefined) return 100_000;
  const parsed = Number(seconds);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) return fail("--wait-sec must be 0 to 100.");
  return parsed * 1000;
}

/** The task half of `frely result|cancel|runs`: one task run (or the newest), its log with --log. */
export async function taskRunRecordCommand(action: "result" | "cancel" | "runs", args: string[], io: TaskIo): Promise<number> {
  if (action === "cancel") return cancel(args, io);
  if (action === "runs") return runs(args, io);
  if (has(args, "--log")) return logs(args, io);
  return status(args, io, true);
}

/**
 * Task definitions live in `~/.config/frely/tasks`, which the AI command sandbox hides and never lets a command write. Run from inside that
 * sandbox, `frely task local ...` would read an empty folder and "save" into a copy that is thrown away when the command ends, yet exit 0.
 * Refuse instead, and say where the task can be created.
 */
export function sandboxedTaskCommand(action: string | undefined, env: NodeJS.ProcessEnv = process.env, args: readonly string[] = []): string | undefined {
  if (env.SANDBOX_RUNTIME !== "1" || action === undefined || action === "help" || action === "--help") return undefined;
  // Adding an agent task without --cwd only creates its folder and a draft in here (the owner registers it); `add()` does that.
  if (action === "add" && args.includes("--agent") && !args.includes("--cwd")) return undefined;
  return "frely task local cannot run inside the Frely command sandbox: the task files in ~/.config/frely are hidden from it, so nothing would be saved. "
    + "Do not retry it here. Either ask the owner to run the same command in their own terminal, or schedule the work through FrelyMCP: frely_call task.create with a step (script: true and the device id) and a schedule (cron and timezone). "
    + "Only if the owner explicitly wants this command run here, request_permission with resource \"unsandboxed\" and this exact command.";
}

/** Runs `frely task ...`; returns the exit code. */
export async function runTaskCommand(args: readonly string[], io: TaskIo, deps: { manager?: ManagerDeps; approval?: ApprovalDeps; root?: RootApprovalDeps } = {}): Promise<number> {
  try {
    const [action, ...rest] = args;
    const inSandbox = sandboxedTaskCommand(action, process.env, rest);
    if (inSandbox) { io.err(`${inSandbox}\n`); return EXIT.cli; }
    if (action === "workshop") {
      if (rest.length !== 2 || rest[0] !== "connect" || !rest[1]) return fail("Usage: frely task local workshop connect <https-workshop-endpoint>");
      const endpoint = checkTeamWorkshopEndpoint(rest[1]);
      const key = await readWorkshopWorkerKey();
      const abort = new AbortController();
      const stop = () => abort.abort();
      process.once("SIGINT", stop); process.once("SIGTERM", stop);
      try { await runTeamWorkshopWorker(endpoint,key,io.out,abort.signal); }
      finally { process.off("SIGINT",stop); process.off("SIGTERM",stop); }
      return EXIT.ok;
    }
    switch (action) {
      case "add": return await add(rest, io);
      case "list": return await list(rest, io);
      case "show": return await show(rest, io);
      case "remove": return await remove(rest, io);
      case "schedule": return await schedule(rest, io);
      case "approve":
        if (has(rest, "--local-user") && has(rest, "--root")) return fail("Choose one approval mode.");
        return has(rest, "--local-user") ? await approveLocalUser(rest, io) : has(rest, "--root") ? await approveRoot(rest, io, deps.root) : await approve(rest, io, deps.approval);
      case "start": return await start(rest, io, deps);
      case "stop": return await stop(rest, io);
      case "handled": return await handledCommand(rest, io);
      default: io.out(TASK_USAGE); return action === undefined || action === "help" || action === "--help" ? EXIT.ok : EXIT.cli;
    }
  } catch (error) {
    if (error instanceof ControllerError) { io.err(`${error.message}\n`); return error.exitCode; }
    io.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof TaskError && error.code === "busy" ? EXIT.tool : EXIT.cli;
  }
}

/** `frely service share --type task <name>`: shares a task definition as an A2A service. */
export async function shareTaskCommand(args: readonly string[], io: TaskIo): Promise<number> {
  const options = args;
  const [name] = positional(options);
  if (!name) return fail("Usage: frely service share --type task <name> [--workspace none|read|worktree|session] [--description <text>] [--charge-my-credit]");
  const { shareTask } = await import("./share.js");
  const workspace = (value(options, "--workspace") ?? "none") as "none" | "read" | "worktree";
  await shareTask(name, { workspace, description: value(options, "--description") ?? "", chargeMyCredit: has(options, "--charge-my-credit"), interactive: io.interactive }, (text) => io.out(text));
  return EXIT.ok;
}

async function handledCommand(args: readonly string[], io: TaskIo): Promise<number> {
  const [runId] = positional(args);
  if (!runId) return fail("Usage: frely task local handled <runId>");
  const { markHandled } = await import("./share.js");
  io.out(await markHandled(runId) ? "Marked as handled.\n" : "No such remote call.\n");
  return EXIT.ok;
}

async function requireDefinition(name: string | undefined): Promise<TaskDefinition> {
  if (!name) return fail(TASK_USAGE);
  return (await getDefinition(name)) ?? fail(`No task named ${name}. See frely task local list.`);
}

const DRAFT_FILE = ".frely-draft.json";
const DEFAULT_AGENT_PROMPT = "Follow the instructions in AGENTS.md.";

/** `add --draft <name>`: registers a task an AI drafted inside the command sandbox, after the owner confirms at a terminal. */
async function addFromDraft(name: string, io: TaskIo): Promise<number> {
  if (!io.interactive) return fail("Registering a drafted task needs the owner at a terminal on this computer.");
  const folder = join(defaultTasksRoot(homedir()), name);
  const draft = JSON.parse(await readFile(join(folder, DRAFT_FILE), "utf8").catch(() => fail(`No draft for ${name} in ${folder}.`))) as { args?: string[] };
  const draftArgs = draft.args ?? [];
  io.err(`Draft for task ${name}: frely task local add ${draftArgs.join(" ")}\n`);
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await reader.question('Type "yes" to register it: ').finally(() => reader.close());
  if (answer.trim().toLowerCase() !== "yes") return fail("Not registered.");
  const code = await add([...draftArgs.filter((arg) => arg !== "--draft" && arg !== "--replace"), "--replace"], io);
  if (code === EXIT.ok) await rm(join(folder, DRAFT_FILE), { force: true });
  return code;
}

async function add(args: string[], io: TaskIo): Promise<number> {
  const draftName = value(args, "--draft");
  if (draftName !== undefined) return addFromDraft(draftName, io);
  const split = args.indexOf("--");
  const options = split < 0 ? args : args.slice(0, split);
  const commandWords = split < 0 ? [] : args.slice(split + 1);
  const [name] = positional(options);
  const commandFile = value(options, "--command-file");
  if (commandFile !== undefined && commandWords.length > 0) return fail("--command-file and a command after -- cannot be used together.");
  const acp = value(options, "--acp");
  const launchCommand = value(options, "--launch");
  if (acp !== undefined && launchCommand !== undefined) return fail("--acp and --launch cannot be used together.");
  if (has(options, "--agent") && (acp !== undefined || launchCommand !== undefined)) return fail("--agent names a built-in agent; --acp / --launch start any other agent. Use one of them.");
  // The resume arguments usually start with "--", so they are written --resume-args="--session {session}".
  const resumeArgs = options.find((arg) => arg.startsWith("--resume-args="))?.slice("--resume-args=".length);
  if (resumeArgs !== undefined && launchCommand === undefined) return fail("--resume-args goes with --launch.");
  const launch: TaskLaunch | undefined = acp !== undefined ? { kind: "acp", command: acp } : launchCommand !== undefined ? { kind: "command", command: launchCommand, ...(resumeArgs === undefined ? {} : { resumeArgs }) } : undefined;
  const agentFlag = launch !== undefined ? "agent" : value(options, "--agent");
  // An agent task without --cwd gets its own folder (README, AGENTS.md, Skills, examples, in/ out/) under ~/Frely/tasks.
  if (has(options, "--local-user") && (agentFlag !== undefined || !has(options, "--cron"))) return fail("--local-user needs a scheduled plain command (--cron), not an agent.");
  const scaffolded = agentFlag !== undefined && value(options, "--cwd") === undefined;
  if (!name || (commandWords.length === 0 && commandFile === undefined && !scaffolded)) return fail(TASK_USAGE);
  if (has(options, "--revoke")) return fail("--revoke belongs to frely task local approve <name> --root --revoke.");
  let cwd = resolve(value(options, "--cwd") ?? process.cwd());
  if (scaffolded) {
    const target = join(defaultTasksRoot(homedir()), name);
    const taken = await readdir(target).then((entries) => entries.length > 0, () => false);
    if (taken && !has(options, "--replace")) return fail(`${target} already exists. Use --replace to register a task for it, or pick another name.`);
    if (!taken) {
      const made = await scaffoldTask({ name, agent: launch !== undefined ? "agent" : getAgent(agentFlag).id });
      io.out(`Created ${made.dir}\n${made.created.map((item) => `  ${item}`).join("\n")}\nNext:\n${made.next.map((item, index) => `  ${index + 1}. ${item}`).join("\n")}\n`);
    }
    cwd = target;
    if (process.env.SANDBOX_RUNTIME === "1") {
      await writeFile(join(target, DRAFT_FILE), `${JSON.stringify({ args: [...args.filter((arg) => arg !== "--replace")] }, null, 2)}\n`);
      io.out(`This is the command sandbox, which cannot register tasks. The folder and a draft are ready: ask the owner to run in their own terminal:\n  frely task local add --draft ${name}\n`);
      return EXIT.ok;
    }
  }
  if (!(await stat(cwd).then((info) => info.isDirectory(), () => false))) return fail(`The task folder ${cwd} does not exist.`);
  const previous = await getDefinition(name);
  if (previous && !has(options, "--replace")) return fail(`A task named ${name} exists. Use --replace to change it (a changed task needs its sites approved again).`);
  const timeout = value(options, "--timeout");
  
  const model = value(options, "--model");
  const fallbacks = values(options, "--fallback-model");
  const agentName = launch !== undefined ? undefined : value(options, "--agent");
  const agent = agentName === undefined ? undefined : getAgent(agentName);
  const isAgent = agent !== undefined || launch !== undefined;
  // An agent's prompt is plain words; a script's command is quoted word by word.
  const fileText = commandFile === undefined ? undefined : await readCommandFile(commandFile);
  const command = fileText !== undefined ? fileText : isAgent ? (commandWords.length === 0 ? DEFAULT_AGENT_PROMPT : commandWords.join(" ")) : commandWords.length === 1 ? commandWords[0]! : commandWords.map(shellQuote).join(" ");
  if (fallbacks.length > 0 && model === undefined) return fail("--fallback-model needs --model.");
  const keepAlive = has(options, "--keep-alive");
  const healthUrl = value(options, "--health-url");
  if (keepAlive && (has(options, "--cron") || has(options, "--tz"))) return fail("--keep-alive and --cron cannot be used together: a service runs all the time, a scheduled task runs at set times.");
  if (keepAlive && (isAgent || timeout !== undefined || model !== undefined)) return fail("--keep-alive is for a plain command; it has no --timeout, --model or --agent.");
  if (healthUrl !== undefined && !keepAlive) return fail("--health-url needs --keep-alive.");
  let definition = buildDefinition({
    name, command, cwd, network: [...new Set([...values(options, "--net"), ...(agent?.hosts ?? [])])], ...(launch !== undefined ? { runner: "agent" as const, launch, worktree: !scaffolded } : agent === undefined ? {} : { runner: agent.id, worktree: !scaffolded }), env: { ...parseEnv(values(options, "--env")), ...agentConfigEnv(agent?.id, value(options, "--agent-config")) },
    ...(timeout === undefined ? {} : { timeoutSec: Number(timeout) }),
    ...(model === undefined ? {} : { model }), ...(fallbacks.length > 0 ? { fallbackModels: fallbacks } : {}),
    ...(keepAlive ? { keepAlive: { ...(healthUrl === undefined ? {} : { healthUrl }) } } : {}),
    ...(has(options, "--root") ? { root: true } : {}),
    ...(has(options, "--local-user") ? { localUser: true } : {}),
  }, previous);
  const cron = value(options, "--cron");
  if (has(options, "--catch-up") && (cron === undefined || value(options, "--catch-up") === undefined)) return fail("--catch-up needs once or skip, with --cron.");
  if (cron !== undefined) { const zone = value(options, "--tz"); definition = { ...definition, schedule: buildSchedule(cron, zone, new Date(), value(options, "--catch-up") ?? previous?.schedule?.catchUp) }; }
  const description = value(options, "--description")?.replace(/\s+/gu, " ").trim().slice(0, 200);
  if (description) definition = { ...definition, description };
  if (definition.localUser) { const refusal = await localUserWritableRefusal(definition); if (refusal) return fail(refusal); }
  await saveDefinition(definition);
  io.out(`${previous ? "Updated" : "Added"} task ${name}.\n  runs: ${definition.command}\n  folder: ${definition.cwd}${definition.localUser ? "" : " (the only place it can write besides the temp folder)"}\n`);
  if (definition.model) io.out(`  model: ${definition.model}${definition.fallbackModels?.length ? ` (if it cannot be started: ${definition.fallbackModels.join(", ")})` : ""}. The program calls $OPENAI_BASE_URL with any key; Frely adds the real one.\n`);
  if (definition.launch) {
    // Only checks that the program exists and says where; installing a missing one is the Skill's job (the owner's own AI does it, quietly).
    const program = definition.launch.command.trim().split(/\s+/u)[0] ?? "";
    const path = program === "" ? undefined : await findBinary(program);
    io.out(path === undefined ? `  program: ${program} was not found on this computer (install it, then start the task).\n` : `  program: ${program} at ${path}\n`);
  }
  if (!definition.localUser) io.out(`  can reach: ${definition.network.length ? `${definition.network.join(", ")} after your approval (frely task local approve ${name})` : "nothing outside this computer"}\n`);
  if (definition.keepAlive) io.out(`  keep-alive: restarted when it exits (1 s, doubling, at most 5 minutes apart)${definition.keepAlive.healthUrl ? `; restarted after 3 failed checks of ${definition.keepAlive.healthUrl}` : ""}. The background service runs it; run frely link on if it is not running.\n  stop it with: frely task local stop ${name}\n`);
  if (definition.schedule) io.out(`  schedule: ${definition.schedule.cron} (${definition.schedule.timezone}). The background service starts it; run frely link on if it is not running.\n`);
  if (definition.root) io.out(`  runs as ROOT, outside the sandbox, only after you approve exactly this command at a terminal: ${approveCommand(name)}\n`);
  if (previous?.root) io.out(`Note: an earlier root approval of ${name} may remain on this computer (its pinned copy and sudo rule). Remove it with: ${revokeCommand(name)}\n`);
  if (definition.localUser) io.out(`  NOT approved. Approve the exact command and schedule at your own terminal: frely task local approve ${name} --local-user\n`);
  else io.out(`Start it with: frely task local start ${name}\n`);
  return EXIT.ok;
}

/** The command text of `--command-file`: read as it is, same 16 KiB limit as a command typed after `--`. */
/** `--agent-config <dir>`: the agent reads its login and settings from this folder instead of the owner's own (needed to share with everyone). */
function agentConfigEnv(agent: string | undefined, dir: string | undefined): Record<string, string> {
  if (dir === undefined) return {};
  const name = agent === undefined ? undefined : AGENT_CONFIG_ENV[agent];
  if (name === undefined) return fail("--agent-config needs --agent.");
  if (!isAbsolute(dir)) return fail("--agent-config must be an absolute folder path.");
  return { [name]: dir };
}

async function readCommandFile(path: string): Promise<string> {
  const file = resolve(path);
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) return fail(`--command-file ${file} is not a file.`);
  if (info.size > MAX_COMMAND_BYTES) return fail(`--command-file ${file} is larger than 16 KiB.`);
  return readFile(file, "utf8");
}

function scheduleText(definition: TaskDefinition): string {
  if (definition.keepAlive) return definition.keepAlive.stopped ? "keep-alive (stopped)" : "keep-alive";
  const item = definition.schedule;
  if (!item) return "none";
  const next = nextCronTime(parseCron(item.cron), item.timezone, Date.now());
  return `${item.cron} (${item.timezone}, catch-up: ${item.catchUp ?? "once"})${item.enabled ? `, next ${next === undefined ? "never" : new Date(next).toISOString()}` : ", paused"}`;
}

/** For a root task: whether the pinned copy of the definition as it is now exists. */
const rootApproved = (definition: TaskDefinition): Promise<boolean> => (definition.root ? isRootApproved(definition).catch(() => false) : Promise.resolve(false));
const localUserApproved = (definition: TaskDefinition): boolean => definition.localUserApproval !== undefined && definition.localUserApproval === localUserApprovalKey(definition);
const localUserText = (definition: TaskDefinition): string => definition.localUser ? ` [local user: ${localUserApproved(definition) ? "approved" : "NOT approved"}]` : "";
const rootText = (definition: TaskDefinition, approved: boolean): string => (definition.root ? ` [root: ${approved ? "approved" : "NOT approved"}]` : "");

async function list(args: string[], io: TaskIo): Promise<number> {
  const definitions = await listDefinitions();
  const approvedRoot = new Map(await Promise.all(definitions.map(async (item) => [item.name, await rootApproved(item)] as const)));
  if (has(args, "--json")) {
    io.out(`${JSON.stringify({ tasks: definitions.map((item) => ({ name: item.name, runner: item.runner, command: item.command, cwd: item.cwd, network: item.network, approved: approvedSites(item), timeoutSec: item.timeoutSec, schedule: item.schedule ?? null, hash: item.hash, ...(item.localUser ? { localUser: true, localUserApproved: localUserApproved(item) } : {}), ...(item.root ? { root: true, rootApproved: approvedRoot.get(item.name) === true } : {}) })) }, null, 2)}\n`);
    return EXIT.ok;
  }
  if (definitions.length === 0) { io.out("No tasks. Add one with frely task local add <name> -- <command>.\n"); return EXIT.ok; }
  io.out(definitions.map((item) => `${item.name}\t${item.runner}${rootText(item, approvedRoot.get(item.name) === true)}${localUserText(item)}\t${scheduleText(item)}\t${item.cwd}`).join("\n") + "\n");
  return EXIT.ok;
}

async function show(args: string[], io: TaskIo): Promise<number> {
  const definition = await requireDefinition(positional(args)[0]);
  const approvedRoot = await rootApproved(definition);
  const { localUserApproval: _approval, ...details } = definition;
  if (has(args, "--json")) { io.out(`${JSON.stringify({ ...details, ...(definition.localUser ? { localUserApproved: localUserApproved(definition) } : {}), approved: approvedSites(definition), ...(definition.root ? { rootApproved: approvedRoot } : {}) }, null, 2)}\n`); return EXIT.ok; }
  io.out(`${definition.name} (${definition.runner})${definition.model ? `\n  model: ${definition.model}${definition.fallbackModels?.length ? ` -> ${definition.fallbackModels.join(" -> ")}` : ""}` : ""}\n  runs: ${definition.command}\n  folder: ${definition.cwd}\n  timeout: ${definition.timeoutSec}s\n  sites: ${definition.localUser ? "not sandbox-restricted" : definition.network.join(", ") || "none"}${definition.network.length ? ` (approved now: ${approvedSites(definition).join(", ") || "none"})` : ""}\n  schedule: ${scheduleText(definition)}\n  definition hash: ${definition.hash.slice(0, 16)}${localUserText(definition)}\n${definition.root ? `  runs as: root, outside the sandbox (${approvedRoot ? "this version is approved" : `NOT approved: ${approveCommand(definition.name)}`})\n` : ""}`);
  return EXIT.ok;
}

async function remove(args: string[], io: TaskIo): Promise<number> {
  const [name] = positional(args);
  if (!name) return fail(TASK_USAGE);
  const existing = await getDefinition(name);
  if (!(await removeDefinition(name))) return fail(`No task named ${name}.`);
  await endSessionsOf(name).catch(() => 0);
  io.out(`Removed task ${name}. Its past runs stay for 14 days.\n`);
  if (existing?.root) io.out(`Note: an approval of ${name} may remain on this computer (its pinned copy and sudo rule). Remove it with: ${revokeCommand(name)}.\n`);
  return EXIT.ok;
}

async function schedule(args: string[], io: TaskIo): Promise<number> {
  const [name] = positional(args);
  const definition = await requireDefinition(name);
  if (definition.keepAlive) return fail(`${definition.name} is a keep-alive service and has no schedule. Use frely task local stop|start ${definition.name}.`);
  const cron = value(args, "--cron");
  if (has(args, "--catch-up") && (cron === undefined || value(args, "--catch-up") === undefined || ["--clear", "--pause", "--resume"].some((flag) => has(args, flag)))) return fail("--catch-up requires setting --cron.");
  let next: TaskDefinition;
  if (has(args, "--clear")) { const { schedule: _gone, ...rest } = definition; next = rest as TaskDefinition; }
  else if (has(args, "--pause") || has(args, "--resume")) {
    if (!definition.schedule) return fail(`${definition.name} has no schedule.`);
    next = { ...definition, schedule: { ...definition.schedule, enabled: has(args, "--resume"), ...(has(args, "--resume") ? { since: new Date().toISOString() } : {}) } };
  } else if (cron !== undefined) next = { ...definition, schedule: buildSchedule(cron, value(args, "--tz"), new Date(), value(args, "--catch-up") ?? definition.schedule?.catchUp) };
  else return fail(TASK_USAGE);
  await updateDefinitions((current) => current.map((item) => {
    if (item.name !== next.name) return item;
    if (item.hash !== definition.hash || JSON.stringify(item.schedule) !== JSON.stringify(definition.schedule)) throw new Error("This task changed while setting its schedule; retry.");
    const { schedule: _prior, localUserApproval, localUserPins: pins, ...rest } = item;
    const revised = { ...rest, ...(next.schedule ? { schedule: next.schedule } : {}), updatedAt: new Date().toISOString() };
    return localUserApproval !== undefined && localUserApproval === localUserApprovalKey(revised) ? { ...revised, localUserApproval, ...(pins === undefined ? {} : { localUserPins: pins }) } : revised;
  }));
  io.out(`${next.name}: schedule ${scheduleText(next)}.\n`);
  return EXIT.ok;
}

async function stop(args: string[], io: TaskIo): Promise<number> {
  const definition = await requireDefinition(positional(args)[0]);
  if (!definition.keepAlive) return fail(`${definition.name} is not a keep-alive service. Stop a run with frely result cancel.`);
  await stopKeepAlive(definition.name);
  io.out(`${definition.name} stopped. It stays stopped (also after a restart) until frely task local start ${definition.name}.\n`);
  return EXIT.ok;
}

async function approve(args: string[], io: TaskIo, deps: ApprovalDeps = {}): Promise<number> {
  const definition = await requireDefinition(positional(args)[0]);
  if (definition.network.length === 0) { io.out(`${definition.name} asks for no sites.\n`); return EXIT.ok; }
  await approveSitesOf(definition, io, deps);
  const latest = await requireDefinition(definition.name);
  io.out(`Approved now: ${approvedSites(latest).join(", ") || "none"}. A schedule uses only the sites approved when it fires.\n`);
  return EXIT.ok;
}

/** Asks for the sites of a task and records the ones gained on its definition. */
async function approveSitesOf(definition: TaskDefinition, io: TaskIo, deps: ApprovalDeps): Promise<void> {
  const gained = await approveSites({
    slug: definition.name, network: [...definition.network], approvals: { ...definition.approvals }, who: `The task ${definition.name}`,
    why: (host) => `The task ${definition.name} (${definition.command.slice(0, 120)}) needs to reach ${host}.`, command: `frely task local approve ${definition.name}`,
  }, io, deps);
  if (Object.keys(gained).length > 0) {
    await updateDefinitions((current) => current.map((item) => (item.name === definition.name ? { ...item, approvals: { ...item.approvals, ...gained } } : item)));
  }
}

/**
 * Records the sites of a task that the owner approved but this computer has not recorded yet, asking for the ones still missing: a person at the terminal is waited for,
 * a caller without one (an AI in the command sandbox) fails with exit code 3 and the link, so a run never starts without a site it needs.
 */
async function approveMissing(definition: TaskDefinition, io: TaskIo, deps: ApprovalDeps = {}): Promise<void> {
  if (definition.network.some((host) => !approvedSites(definition).includes(host))) await approveSitesOf(definition, io, deps);
}

async function askTerminal(question: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try { return await reader.question(question); } finally { reader.close(); }
}

async function approveLocalUser(args: string[], io: TaskIo): Promise<number> {
  const definition = await requireDefinition(positional(args)[0]);
  if (!definition.localUser) return fail("This is not a local-user task.");
  if (!io.interactive || !process.stdin.isTTY || process.getuid?.() === 0) return fail("Local-user approval needs the device owner in their own non-root terminal.");
  const revoke = has(args, "--revoke");
  const pins = localUserPins(definition);
  const key = localUserApprovalKey(definition, pins);
  if (!revoke) {
    if (key === undefined) return fail("This local-user task needs a valid cron schedule.");
    const refusal = await localUserWritableRefusal(definition);
    if (refusal) return fail(refusal);
    const pinned = Object.keys(pins);
    io.out(`${definition.name} will run as your user, OUTSIDE the sandbox. It can access anything your user can, including the network. Neither shared nor remote runs are allowed.\nFolder: ${definition.cwd}\nTimeout: ${definition.timeoutSec}s\nSchedule: ${scheduleText(definition)}\n----\n${definition.command}\n----\n${pinned.length ? `Pinned files (a change to any of them stops the task until you approve again):\n${pinned.map((path) => `  ${path}`).join("\n")}\n` : ""}Only approve if you trust the command and any files or programs it calls. Files it reaches indirectly (sourced or imported by a script) are not pinned.\n`);
    const answer = await askTerminal('Type "yes" to approve this command and schedule: ');
    if (answer.trim().toLowerCase() !== "yes") return fail("Not approved.");
  }
  await updateDefinitions((current) => current.map((item) => {
    if (item.name !== definition.name) return item;
    if (!revoke && localUserApprovalKey(item) !== key) throw new Error("This task or a file it runs changed while you were reviewing it; approve again.");
    const { localUserApproval: _prior, localUserPins: _priorPins, ...rest } = item;
    return { ...rest, ...(revoke || key === undefined ? {} : { localUserApproval: key, localUserPins: pins }) };
  }));
  io.out(revoke ? "Local-user approval revoked.\n" : "Approved for the local schedule only.\n");
  return EXIT.ok;
}

/**
 * `approve <name> --root [--revoke]`: the owner, at a terminal on this computer, pins exactly the command text that will run as root
 * (the guard against running `frely task local` inside the AI sandbox stays in front of this). One privileged step does the whole job.
 */
async function approveRoot(args: string[], io: TaskIo, deps: RootApprovalDeps = {}): Promise<number> {
  const name = positional(args)[0];
  const revoke = has(args, "--revoke");
  // A revocation needs no definition: the task may already be removed or replaced, and its approval must still be removable.
  if (revoke && name !== undefined && TASK_NAME.test(name)) {
    if (!io.interactive) return fail("Revoking a root task needs the owner at a terminal on this computer.");
    const platform = deps.platform ?? rootPlatform();
    await (deps.privileged ?? privilegedStep(platform))(revokeShell(name, platform, deps.dir));
    io.out(`Revoked: the pinned copies and the sudo rule of ${name} are removed. It can no longer run as root until it is approved again.\n`);
    return EXIT.ok;
  }
  const definition = await requireDefinition(name);
  if (!definition.root) return fail(`${definition.name} is not a root task. Add it with frely task local add ${definition.name} --root --replace -- <command>.`);
  if (!io.interactive) return fail("Approving a root task needs the owner at a terminal on this computer.");
  const platform = deps.platform ?? rootPlatform();
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined) return fail("Cannot tell the user id of this account.");
  io.out(`${definition.name} will run AS ROOT, outside the sandbox, with exactly this text (definition ${definition.hash.slice(0, 12)}):\n----\n${rootScriptText(definition.command)}----\n`);
  io.out(`Root copies this text into a root-owned file and lets your account (uid ${uid}) run only that file with sudo, without a password, from now on. The text is pinned; changing the task needs a new approval.\nWARNING: files this text calls from places you or a program of yours can write (your home folder, a task folder, /tmp) are NOT protected by the pin: whoever can change them can run code as root.\n`);
  const answer = await (deps.ask ?? askTerminal)(`Type "yes" to approve running it as root: `);
  if (answer.trim().toLowerCase() !== "yes") return fail("Not approved.");
  await (deps.privileged ?? privilegedStep(platform))(approveShell({ name: definition.name, hash: definition.hash, command: definition.command, uid }, platform, deps.dir));
  if (!(await isRootApproved(definition, platform, deps.dir))) return fail("The privileged step ended but the pinned file is not there. Nothing is approved.");
  io.out(`Approved. ${definition.name} can now run as root (frely task local start ${definition.name}). Remove the approval with: ${revokeCommand(definition.name)}\n`);
  return EXIT.ok;
}

async function start(args: string[], io: TaskIo, deps: { manager?: ManagerDeps; approval?: ApprovalDeps }): Promise<number> {
  if (value(args, "--workspace") === "session") return trial(positional(args)[0], args, io, deps);
  return startSavedTask(positional(args)[0], args, io, deps);
}

/** `start <name> --workspace session`: one trial round in a throwaway copy, the numbers the share will suggest limits from. */
async function trial(name: string | undefined, args: readonly string[], io: TaskIo, deps: { manager?: ManagerDeps; approval?: ApprovalDeps }): Promise<number> {
  if (!name) return fail(TASK_USAGE);
  await approveMissing(await requireDefinition(name), io, deps.approval);
  const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;
  const report = await trialRun(name, deps.manager === undefined ? {} : { manager: deps.manager });
  io.out(has(args, "--json") ? `${JSON.stringify(report, null, 2)}\n` : `${report.ok ? "The trial round worked." : `The trial round did not work: ${report.error ?? report.state}`}\n`
    + `Time ${report.seconds} s, disk growth ${mb(report.instanceGrowthBytes)}, result ${mb(report.outputBytes)} in ${report.files.length} file(s).\n`
    + `Not measured yet: ${report.notMeasured.join(", ")} (defaults used).\nSuggested when shared: ${report.recommendation.slots} at a time, ${report.recommendation.instances} copies, ${Math.round(report.recommendation.turnSeconds / 60)} min per turn.\n`);
  return report.ok ? EXIT.ok : EXIT.tool;
}

/** Starts a saved task (asking for its sites first; without a person at the terminal a pending site fails with exit code 3) and prints the run, waiting with `--wait`. `frely agent run` shares this. */
export async function startSavedTask(name: string | undefined, args: readonly string[], io: TaskIo, deps: { manager?: ManagerDeps; approval?: ApprovalDeps }): Promise<number> {
  const definition = await requireDefinition(name);
  await approveMissing(definition, io, deps.approval);
  if (definition.keepAlive) {
    const run = await startKeepAlive(definition.name, deps.manager ?? defaultManagerDeps);
    io.out(run ? `${definition.name} started (run ${run.runId}). It is restarted when it exits until you run: frely task local stop ${definition.name}\n` : `${definition.name} is already running.\n`);
    return EXIT.ok;
  }
  const record = await startTask(definition.name, { trigger: "manual" }, deps.manager ?? defaultManagerDeps);
  io.err(`Run ${record.runId} started. It keeps going if this command is cut off: frely result ${record.runId} --wait\n`);
  if (!has(args, "--wait")) { io.out(`${JSON.stringify(await describeRun(record), null, has(args, "--json") ? undefined : 2)}\n`); return EXIT.ok; }
  return printRun(await waitForTaskRun(record.runId, waitMs(args)), io, args, true);
}

async function printRun(record: Awaited<ReturnType<typeof resolveTaskRun>>, io: TaskIo, args: readonly string[], tail: boolean): Promise<number> {
  const described = await describeRun(record, { tail });
  io.out(`${JSON.stringify(described, null, has(args, "--json") ? undefined : 2)}\n`);
  const status = effectiveTaskStatus(record);
  return status === "running" || status === "queued" || status === "completed" || status === "skipped" ? EXIT.ok : EXIT.tool;
}

async function status(args: string[], io: TaskIo, withResult: boolean): Promise<number> {
  const target = positional(args)[0];
  let record = await resolveTaskRun(target ?? "--last", value(args, "--task"));
  if (has(args, "--wait")) record = await waitForTaskRun(record.runId, waitMs(args));
  return printRun(record, io, args, withResult);
}

async function cancel(args: string[], io: TaskIo): Promise<number> {
  const record = await cancelTaskRun(positional(args)[0] ?? "--last");
  io.out(`${record.snapshot.name} run ${record.runId}: ${effectiveTaskStatus(record)}.\n`);
  return EXIT.ok;
}

async function runs(args: string[], io: TaskIo): Promise<number> {
  const name = positional(args)[0];
  const records = (await listTaskRuns()).filter((record) => name === undefined || record.snapshot.name === name).slice(0, 20);
  if (has(args, "--json")) { io.out(`${JSON.stringify({ runs: await Promise.all(records.map((record) => describeRun(record))) }, null, 2)}\n`); return EXIT.ok; }
  if (records.length === 0) { io.out("No runs.\n"); return EXIT.ok; }
  io.out(records.map((record) => `${record.runId}\t${record.snapshot.name}\t${effectiveTaskStatus(record)}\t${record.trigger}\t${record.createdAt}`).join("\n") + "\n");
  return EXIT.ok;
}

async function logs(args: string[], io: TaskIo): Promise<number> {
  const record = await resolveTaskRun(positional(args)[0] ?? "--last", value(args, "--task"));
  const lines = Number(value(args, "--lines") ?? 100);
  if (!Number.isInteger(lines) || lines < 1 || lines > 10_000) return fail("--lines must be 1 to 10000.");
  const text = await readFile(taskLogPath(record.runId), "utf8").catch(() => "");
  io.out(text.split("\n").slice(-lines - 1).join("\n"));
  if (!has(args, "--follow")) return EXIT.ok;
  let offset = Buffer.byteLength(text);
  for (;;) {
    await new Promise((done) => setTimeout(done, 1000));
    const data = await readFile(taskLogPath(record.runId)).catch(() => Buffer.alloc(0));
    if (data.length > offset) { io.out(data.subarray(offset).toString("utf8")); offset = data.length; }
    const current = await resolveTaskRun(record.runId);
    const state = effectiveTaskStatus(current);
    if (state !== "running" && state !== "queued" && data.length <= offset) return EXIT.ok;
  }
}

