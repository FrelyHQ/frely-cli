import { spawn } from "node:child_process";
import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { intOption, parseArgs, parseTarget, requireRemote, type ParsedArgs } from "./args.js";
import { downloadToLocalFile, prepareLocalUpload, type LocalUpload } from "../local-transfer.js";
import { waitForApproval, type ApprovalRef, type ApprovalWaitOptions } from "./approval-wait.js";
import { openController, outcomeOf, resultData, resultText, ControllerError, EXIT, type Controller, type Outcome, type ToolResult } from "./client.js";
import { helpHint } from "../agent-help.js";

export const CONTROLLER_COMMANDS: ReadonlySet<string> = new Set(["devices", "run", "ps", "logs", "kill", "read", "ls", "grep", "edit", "put", "drop", "get", "files", "tools", "call", "permission"]);

const DEVICE_VERBS = new Set(["run", "ps", "logs", "kill", "read", "ls", "grep", "edit", "permission"]);
const FILE_VERBS = new Set(["put", "drop", "get", "rm", "share"]);

/** `frely device ...` and `frely file ...` as the arguments `runControllerCommand` takes; undefined when no verb (or an unknown one) was given. */
export function controllerArguments(group: "device" | "file", args: readonly string[]): string[] | undefined {
  const [verb, ...rest] = args;
  if (verb === undefined || verb === "help" || verb === "--help" || verb === "-h") return undefined;
  if (group === "device") {
    if (verb === "list") return ["devices", ...rest];
    if (verb === "add") return ["devices", "--add", ...rest];
    if (DEVICE_VERBS.has(verb)) return [verb, ...rest];
  } else {
    if (verb === "list") return ["files", ...rest];
    if (verb === "put" || verb === "drop" || verb === "get") return [verb, ...rest];
    if (verb === "rm" || verb === "share") return ["files", verb, ...rest];
  }
  throw new ControllerError(`Unknown ${group} command ${JSON.stringify(verb)}. Run frely ${group} --help.`, EXIT.cli);
}

/** A Frely account operation is named group.action (keys.create); anything else is a FrelyMCP tool. */
export const isAccountToolName = (name: string): boolean => /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(name);
export interface Output { out(text: string): void; err(text: string): void }

export const CONTROLLER_USAGE = `Control your Frely devices from this computer.
  frely device list                                  List devices, online state, and their workspaces
  frely device add [--prefill]                        Print setup; optionally prefill one pending pairing request
  frely device run <device> [--cwd <dir>] [--timeout <s>] [--background] [--vault-item <note>] -- <command>
  frely device ps <device>                              Background commands on the device
  frely device logs <device> <id> [--follow]            Output of a background command
  frely device kill <device> <id>                       Stop a background command
  frely device read <device>:<path> [--lines a:b]       Print a file
  frely device ls [<device>:<path>]                     List a folder (no argument: the workspace roots)
  frely device grep <device>:<path> <text> [--regex] [--case] [--max <n>]
  frely device edit <device>:<path> (--from <local file> | --patch <json file>) [--overwrite]
  frely device permission request <device> --resource <name> --reason <text> [--command <text>] [--cwd <dir>] [--mode once|lease|window|week|authorization|permanent]
  frely device permission confirm <code> [A|B|C|D|E|F]  Finish an approval by authenticator or emailed code
  frely device permission wait <short code> [--then '<command>'] [--timeout <s>]
    Durations (default is the narrowest): once = this command only (default with --command); lease = 15 minutes (default without a command);
    window = 12 hours; week = 7 days; long-term = authorization (until the device authorization ends; Cloud up to 1 year)
    or permanent (the owner may choose it for a narrow folder only; a strong factor — passkey or authenticator — is required, never an emailed code; --mode permanent is sent as authorization).
    High-risk resources are capped at 7 days by the server (no long-term); the output names the actual mode when it caps or refuses a request.
    Confirm choices: A once, E lease (15 minutes), B window (12 hours), F week (7 days), C authorization (long-term), D permanent (long-term, narrow folder only).
  frely file put <local file | device:path>... [--json]  Share one file or 2–20 files as one link; prints the link first
  frely file drop [<file>] [--shell sh|powershell]   Get a one-time command for a machine without Frely to upload a file to you (valid 30 minutes)
  frely file get <id> [<local path> | <device>:<path>] [--overwrite]   Fetch a shared file to this computer or a device
  frely file list                                    List shared files (id, name, size, visibility, expiry, link)
  frely file rm <id>                            Delete a shared file
  frely file share <id> --scope self|team|link  Who can open the link
  frely api list [--json]                           What the server offers, with its own instructions
  frely api call <tool> [--json '<object>' | --input <file>]   Any tool by name

Every command takes --json (the full result) and --out <file> (write the output there).
A device is its name or id from "frely device list". A path on this computer is not accepted where <device>:<path> is expected.
Exit codes: 0 done, 1 this CLI (usage, local file), 2 the tool or the remote command failed, 3 approval needed (the output has the link
and the "frely device permission wait" command), 4 not signed in (run \`frely login\`), 5 device offline, 6 limit reached.
`;

const MAX_LOCAL_FILE = 1024 * 1024;
const isInteractive = () => process.stdin.isTTY === true && process.stderr.isTTY === true;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** What a command shows: the text a person reads, the full tool result for --json, and the remote exit status when there is one. */
interface Shown { text: string; result: ToolResult; remoteExit?: number }

async function emit(shown: Shown, outcome: Outcome, parsed: ParsedArgs, io: Output): Promise<number> {
  const body = parsed.flags.has("--json") ? JSON.stringify(shown.result, null, 2) : shown.text;
  const file = parsed.values.get("--out");
  if (file !== undefined) {
    await writeFile(file, body.endsWith("\n") ? body : body + "\n");
    io.out(`Wrote ${Buffer.byteLength(body)} bytes to ${file}\n`);
  } else io.out(body === "" || body.endsWith("\n") ? body : body + "\n");
  if (outcome.note) io.err(outcome.note + "\n");
  if (outcome.exitCode !== EXIT.ok) return outcome.exitCode;
  if (shown.remoteExit !== undefined && shown.remoteExit !== 0) { io.err(`The command ended with exit code ${shown.remoteExit}.\n`); return EXIT.tool; }
  return EXIT.ok;
}

const asText = (value: unknown): string => typeof value === "string" ? value : "";

/** The output of a `process` or `read` result as the command itself would have printed it. */
function shownOf(result: ToolResult): Shown {
  const data = resultData(result);
  if (data && (typeof data.stdout === "string" || typeof data.stderr === "string")) {
    const text = asText(data.stdout) + (asText(data.stderr) ? (asText(data.stdout) && !asText(data.stdout).endsWith("\n") ? "\n" : "") + asText(data.stderr) : "");
    const exitCode = typeof data.exitCode === "number" ? data.exitCode : undefined;
    return { text, result, ...(exitCode !== undefined ? { remoteExit: exitCode } : {}) };
  }
  if (data && typeof data.content === "string" && data.encoding === undefined) return { text: data.content, result };
  return { text: resultText(result) || (data ? JSON.stringify(data, null, 2) : ""), result };
}

let openIt: typeof openController = openController;
/** Tests replace the connection with a fake; returns the function that puts the real one back. */
export function useControllerOpener(replacement: typeof openController): () => void {
  const previous = openIt;
  openIt = replacement;
  return () => { openIt = previous; };
}

async function withController<T>(io: Output, work: (controller: Controller) => Promise<T>): Promise<T> {
  const controller = await openIt();
  try { return await work(controller); } finally { await controller.close().catch(() => undefined); }
}

const COMMON_FLAGS = ["--json"] as const;
const COMMON_VALUES = ["--out"] as const;

async function readLocal(path: string, what: string): Promise<Buffer> {
  const info = await stat(path).catch(() => { throw new ControllerError(`${what} ${path} was not found.`, EXIT.cli); });
  if (!info.isFile()) throw new ControllerError(`${what} ${path} is not a file.`, EXIT.cli);
  if (info.size > MAX_LOCAL_FILE) throw new ControllerError(`${what} ${path} is larger than 1 MiB.`, EXIT.cli);
  return readFile(path);
}

export async function runControllerCommand(args: readonly string[], io: Output): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === undefined || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help") { io.out(CONTROLLER_USAGE); return EXIT.ok; }
    switch (command) {
      case "permission": return await permissionCommand(rest, io);
      case "devices": return await devices(rest, io);
      case "run": return await run(rest, io);
      case "ps": return await ps(rest, io);
      case "logs": return await logs(rest, io);
      case "kill": return await kill(rest, io);
      case "read": return await readCommand(rest, io);
      case "ls": return await ls(rest, io);
      case "grep": return await grep(rest, io);
      case "edit": return await edit(rest, io);
      case "put": return await putCommand(rest, io);
      case "drop": return await dropCommand(rest, io);
      case "get": return await getCommand(rest, io);
      case "files": return await filesCommand(rest, io);
      case "tools": return await toolsCommand(rest, io);
      case "call": return await callCommand(rest, io);
      default: throw new ControllerError(`Unknown command ${command}.\n${CONTROLLER_USAGE}`, EXIT.cli);
    }
  } catch (error) {
    if (error instanceof ControllerError) {
      // Usage errors point at the leaf's parameters (`frely device run -h`).
      const menuPath = command === "devices" ? ["device", rest.includes("--add") ? "add" : "list"]
        : command === "files" ? ["file", rest[0] === "rm" || rest[0] === "share" ? rest[0] : "list"]
        : command === "permission" ? ["device", "permission", ...(rest[0] === undefined ? [] : [rest[0]])]
        : DEVICE_VERBS.has(command ?? "") ? ["device", command!]
        : FILE_VERBS.has(command ?? "") ? ["file", command!]
        : command === "call" ? ["api", "call"] : command === "tools" ? ["api", "list"] : [];
      const hint = helpHint(menuPath, error.message);
      io.err(error.message + "\n" + (hint === undefined ? "" : hint + "\n"));
      return error.exitCode;
    }
    throw error;
  }
}

async function devices(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: [...COMMON_FLAGS, "--add", "--prefill"], values: COMMON_VALUES });
  const adding = parsed.flags.has("--add");
  const prefill = parsed.flags.has("--prefill");
  if (prefill && !adding) throw new ControllerError("Use frely device add --prefill to generate a prefilled pairing code.", EXIT.cli);
  return withController(io, async (controller) => {
    // Older Relays mint an install token for addDevice. Never request one during a rolling upgrade.
    const setupSchema = adding ? (await controller.tools()).find((tool) => tool.name === "device")?.inputSchema : undefined;
    const supportsPairing = setupSchema !== null && typeof setupSchema === "object" && "properties" in setupSchema
      && setupSchema.properties !== null && typeof setupSchema.properties === "object" && "prefillPairing" in setupSchema.properties;
    if (prefill && !supportsPairing) throw new ControllerError("Prefilled pairing is not enabled on this Frely server. Install the CLI and run frely link on to pair manually.", EXIT.tool);
    const result = await controller.call("device", { action: "list", ...(adding && supportsPairing ? { addDevice: true, ...(prefill ? { prefillPairing: true } : {}) } : {}) });
    const outcome = outcomeOf(result);
    const data = resultData(result);
    const list = Array.isArray(data?.devices) ? data.devices as Array<Record<string, unknown>> : null;
    let text = resultText(result);
    if (list) {
      const rows = list.map((device) => `${asText(device.name) || asText(device.id)}\t${device.online === true ? "online" : "offline"}\t${asText(device.mcp)}\t${Array.isArray(device.workspaces) ? (device.workspaces as unknown[]).join(", ") : "-"}`);
      text = ["NAME\tSTATE\tMCP\tWORKSPACES", ...rows].join("\n") + (typeof data?.setup === "string" ? `\n\n${data.setup}` : "");
      if (adding && !supportsPairing) text += "\n\nInstall Frely CLI on the new computer, then run frely link on and approve pairing in Frely.";
      if (adding && supportsPairing && Array.isArray(data?.setupCommands)) {
        for (const entry of data.setupCommands as Array<{ label?: unknown; command?: unknown } | null>) {
          if (!entry || typeof entry.command !== "string" || text.includes(entry.command)) continue;
          text += `\n\n${typeof entry.label === "string" ? entry.label + ":\n" : ""}${entry.command}`;
        }
      }
    }
    return emit({ text, result }, outcome, parsed, io);
  });
}

async function toolCall(io: Output, parsed: ParsedArgs, name: string, input: Record<string, unknown>): Promise<number> {
  return withController(io, async (controller) => {
    const result = await controller.call(name, input);
    return emit(shownOf(result), outcomeOf(result), parsed, io);
  });
}

async function run(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: [...COMMON_FLAGS, "--background"], values: [...COMMON_VALUES, "--cwd", "--timeout", "--vault-item"] });
  const [device] = parsed.positionals;
  if (!device || parsed.positionals.length !== 1 || parsed.rest.length === 0) throw new ControllerError("Usage: frely device run <device> [--cwd <dir>] [--timeout <s>] [--background] [--vault-item <note>] -- <command>", EXIT.cli);
  const timeout = intOption(parsed, "--timeout", 1, 120);
  const background = parsed.flags.has("--background");
  return toolCall(io, parsed, "process", {
    device, action: background ? "start" : "run", command: parsed.rest.join(" "), ...(parsed.values.has("--cwd") ? { cwd: parsed.values.get("--cwd") } : {}),
    ...(timeout !== undefined && !background ? { timeoutMs: timeout * 1000 } : {}),
    // The note's fields become the command's environment on the device; their values are never sent back (*** in output).
    ...(parsed.values.has("--vault-item") ? { vaultItem: parsed.values.get("--vault-item") } : {}),
  });
}

async function ps(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: COMMON_VALUES });
  if (parsed.positionals.length !== 1) throw new ControllerError("Usage: frely device ps <device>", EXIT.cli);
  return toolCall(io, parsed, "process", { device: parsed.positionals[0], action: "list" });
}

async function kill(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: COMMON_VALUES });
  if (parsed.positionals.length !== 2) throw new ControllerError("Usage: frely device kill <device> <id>", EXIT.cli);
  return toolCall(io, parsed, "process", { device: parsed.positionals[0], action: "stop", processId: parsed.positionals[1] });
}

async function logs(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: [...COMMON_FLAGS, "--follow"], values: COMMON_VALUES });
  if (parsed.positionals.length !== 2) throw new ControllerError("Usage: frely device logs <device> <id> [--follow]", EXIT.cli);
  const [device, processId] = parsed.positionals as [string, string];
  const follow = parsed.flags.has("--follow");
  return withController(io, async (controller) => {
    let stdoutCursor = 0, stderrCursor = 0;
    for (;;) {
      const result = await controller.call("process", { device, action: "read", processId, stdoutCursor, stderrCursor });
      const outcome = outcomeOf(result);
      const data = resultData(result);
      if (!follow || outcome.exitCode !== EXIT.ok || !data) return emit(shownOf(result), outcome, parsed, io);
      const out = asText(data.stdout), err = asText(data.stderr);
      if (out) io.out(out);
      if (err) io.err(err);
      stdoutCursor = typeof data.stdoutCursor === "number" ? data.stdoutCursor : stdoutCursor;
      stderrCursor = typeof data.stderrCursor === "number" ? data.stderrCursor : stderrCursor;
      if (data.running === false) return typeof data.exitCode === "number" && data.exitCode !== 0 ? EXIT.tool : EXIT.ok;
      await sleep(1000);
    }
  });
}

async function readCommand(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: [...COMMON_VALUES, "--lines"] });
  if (parsed.positionals.length !== 1) throw new ControllerError("Usage: frely device read <device>:<path> [--lines a:b]", EXIT.cli);
  const { device, path } = requireRemote(parsed.positionals[0]);
  let range: Record<string, number> = {};
  const lines = parsed.values.get("--lines");
  if (lines !== undefined) {
    const match = /^(\d+):(\d*)$/u.exec(lines);
    if (!match || Number(match[1]) < 1) throw new ControllerError("--lines must look like 10:40 (or 10: for the rest of the file).", EXIT.cli);
    range = { startLine: Number(match[1]), ...(match[2] ? { endLine: Number(match[2]) } : {}) };
  }
  return toolCall(io, parsed, "read", { device, action: "read", path, ...range });
}

async function ls(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: COMMON_VALUES });
  if (parsed.positionals.length > 1) throw new ControllerError("Usage: frely device ls [<device>:<path>]", EXIT.cli);
  const [target] = parsed.positionals;
  if (target !== undefined && !target.includes(":")) return toolCall(io, parsed, "read", { device: target, action: "roots" });
  const { device, path } = requireRemote(target);
  return toolCall(io, parsed, "read", { device, action: "list", path });
}

async function grep(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: [...COMMON_FLAGS, "--regex", "--case"], values: [...COMMON_VALUES, "--max", "--context"] });
  if (parsed.positionals.length !== 2) throw new ControllerError("Usage: frely device grep <device>:<path> <text> [--regex] [--case] [--max <n>] [--context <n>]", EXIT.cli);
  const { device, path } = requireRemote(parsed.positionals[0]);
  const max = intOption(parsed, "--max", 1, 1000), context = intOption(parsed, "--context", 0, 10);
  return toolCall(io, parsed, "read", {
    device, action: "search", path, query: parsed.positionals[1], regex: parsed.flags.has("--regex"), caseSensitive: parsed.flags.has("--case"),
    ...(max !== undefined ? { maxResults: max } : {}), ...(context !== undefined ? { contextLines: context } : {}),
  });
}

async function edit(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: [...COMMON_FLAGS, "--overwrite"], values: [...COMMON_VALUES, "--from", "--patch"] });
  if (parsed.positionals.length !== 1) throw new ControllerError("Usage: frely device edit <device>:<path> (--from <local file> | --patch <json file>) [--overwrite]", EXIT.cli);
  const { device, path } = requireRemote(parsed.positionals[0]);
  const from = parsed.values.get("--from"), patch = parsed.values.get("--patch");
  if ((from === undefined) === (patch === undefined)) throw new ControllerError("Give exactly one of --from <local file> or --patch <json file>.", EXIT.cli);
  let input: Record<string, unknown>;
  if (from !== undefined) {
    const data = await readLocal(from, "The file");
    let text: string | null = null;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { /* Sent as binary below. */ }
    input = { device, path, ...(text !== null ? { content: text } : { contentBase64: data.toString("base64") }), overwrite: parsed.flags.has("--overwrite") };
  } else {
    let edits: unknown;
    try { edits = JSON.parse((await readLocal(patch!, "The patch")).toString("utf8")); } catch (error) { if (error instanceof ControllerError) throw error; throw new ControllerError(`The patch ${patch} is not valid JSON.`, EXIT.cli); }
    if (!Array.isArray(edits) || edits.length === 0) throw new ControllerError("The patch must be a JSON array of { startLine, endLine, replacement }.", EXIT.cli);
    input = { device, path, edits };
  }
  return toolCall(io, parsed, "edit_file", input);
}

/** Test seam: replaces the HTTP upload and download of local files. Never set in production. */
let transferIo = { prepare: prepareLocalUpload, download: downloadToLocalFile };
export function useTransferIo(replacement: Partial<typeof transferIo>): () => void {
  const previous = transferIo;
  transferIo = { ...transferIo, ...replacement };
  return () => { transferIo = previous; };
}

export const SHARE_SCOPES = ["self", "team", "link"] as const;
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const sizeText = (bytes: number | undefined) => bytes === undefined ? "-" : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;

/** One transfer call; a result that is not plain success is shown as the other commands show it, and the exit code is returned instead of the data. */
async function transferStep(controller: Controller, input: Record<string, unknown>, parsed: ParsedArgs, io: Output): Promise<{ data: Record<string, unknown> } | { code: number }> {
  const result = await controller.call("transfer", input);
  const outcome = outcomeOf(result);
  const data = resultData(result);
  if (outcome.exitCode !== EXIT.ok || !data) return { code: await emit(shownOf(result), outcome.exitCode !== EXIT.ok ? outcome : { exitCode: EXIT.tool, note: "The transfer service answered without data." }, parsed, io) };
  return { data };
}

/** The part of a transfer view the commands print. The presigned upload and download addresses are never part of it. */
function viewOf(data: Record<string, unknown>): Record<string, unknown> {
  const view = (data.transfer && typeof data.transfer === "object" ? data.transfer : data) as Record<string, unknown>;
  return { url: view.url ?? null, id: view.id ?? null, name: view.name ?? null, bytes: view.bytes ?? null, expiresAt: view.expiresAt ?? null, visibility: view.visibility ?? null };
}

function showView(view: Record<string, unknown>): Shown {
  const text = [asText(view.url) || asText(view.id), `id: ${asText(view.id)}`, `name: ${asText(view.name)}`, `size: ${sizeText(num(view.bytes))}`, `expires: ${asText(view.expiresAt) || "-"}`, `visibility: ${asText(view.visibility) || "-"}`].join("\n");
  return { text, result: view as ToolResult };
}

function presigned(data: Record<string, unknown>, key: "upload" | "download"): { url: string; method?: string; headers?: Record<string, string> } {
  const part = data[key] as { url?: unknown; method?: unknown; headers?: unknown } | undefined;
  if (!part || typeof part.url !== "string") throw new ControllerError(`The transfer service gave no ${key} address.`, EXIT.tool);
  const headers = part.headers && typeof part.headers === "object" ? Object.fromEntries(Object.entries(part.headers as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : undefined;
  return { url: part.url, ...(typeof part.method === "string" ? { method: part.method } : {}), ...(headers ? { headers } : {}) };
}

/** A failure of the local file or the storage service, without the presigned address that may be in the library's message. */
function transferFailure(error: unknown, exitCode: number): ControllerError {
  if (error instanceof ControllerError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ControllerError(message.replace(/https?:\/\/\S+/gu, "<address>"), exitCode);
}

const PUT_USAGE = "Usage: frely file put <local file | device:path>... [--json] (1–20 files)";

async function uploadLocal(
  controller: Controller, local: LocalUpload, parsed: ParsedArgs, io: Output,
  rememberId?: (id: string) => void,
): Promise<{ data: Record<string, unknown> } | { code: number }> {
  const link = await transferStep(controller, { action: "upload_link", name: local.name, bytes: local.bytes, sha256: local.sha256 }, parsed, io);
  if ("code" in link) return link;
  const id = asText(link.data.id) || asText((link.data.transfer as { id?: unknown } | undefined)?.id);
  if (!id) throw new ControllerError("The transfer service gave no file id.", EXIT.tool);
  rememberId?.(id);
  const upload = presigned(link.data, "upload");
  if (upload.method !== undefined && upload.method.toUpperCase() !== "PUT") throw new ControllerError("The transfer service asked for an upload method this CLI does not use.", EXIT.tool);
  try { await local.send({ url: upload.url, ...(upload.headers ? { headers: upload.headers } : {}) }, new AbortController().signal); }
  catch (error) { throw transferFailure(error, EXIT.tool); }
  return transferStep(controller, { action: "complete", id }, parsed, io);
}

async function putCommand(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: COMMON_VALUES });
  if (parsed.positionals.length < 1 || parsed.positionals.length > 20) throw new ControllerError(PUT_USAGE, EXIT.cli);
  const targets = parsed.positionals.map(parseTarget);
  if (new Set(targets.map(({ device, path }) => JSON.stringify([device, path]))).size !== targets.length) {
    throw new ControllerError("Choose different file paths for a collection.", EXIT.cli);
  }
  return withController(io, async (controller) => {
    const local: Array<LocalUpload | null> = [];
    try {
      for (const target of targets) local.push(target.device === null ? await transferIo.prepare(target.path) : null);
    } catch (error) { throw transferFailure(error, EXIT.cli); }

    if (targets.length === 1) {
      const target = targets[0]!;
      const step = local[0]
        ? await uploadLocal(controller, local[0], parsed, io)
        : await transferStep(controller, { action: "put", device: target.device, path: target.path }, parsed, io);
      if ("code" in step) return step.code;
      return emit(showView(viewOf(step.data)), { exitCode: EXIT.ok }, parsed, io);
    }

    const created = new Set<string>();
    const ids: string[] = [];
    let committed = false;
    try {
      let gallery;
      const device = targets[0]!.device;
      if (device !== null && targets.every((target) => target.device === device)) {
        gallery = await transferStep(controller, { action: "put_collection", device, paths: targets.map((target) => target.path) }, parsed, io);
      } else {
        for (const [index, target] of targets.entries()) {
          const prepared = local[index];
          const step = prepared
            ? await uploadLocal(controller, prepared, parsed, io, (id) => { created.add(id); })
            : await transferStep(controller, { action: "put", device: target.device, path: target.path }, parsed, io);
          if ("code" in step) return step.code;
          const id = asText(viewOf(step.data).id);
          if (!id) throw new ControllerError("The transfer service gave no file id.", EXIT.tool);
          ids.push(id);
          created.add(id);
        }
        // A lost response may still mean the gallery was created; never remove its members after dispatch.
        committed = true;
        gallery = await transferStep(controller, { action: "create_collection", ids }, parsed, io);
      }
      if ("code" in gallery) return gallery.code;
      const { url, code, count, expiresAt } = gallery.data;
      if (!asText(url) || !asText(code) || count !== targets.length) {
        throw new ControllerError("The transfer service gave an incomplete collection result.", EXIT.tool);
      }
      return emit({ text: [asText(url), "files: " + count, "expires: " + (asText(expiresAt) || "-")].join("\n"),
        result: { url, code, count, expiresAt } as ToolResult }, { exitCode: EXIT.ok }, parsed, io);
    } finally {
      if (!committed) await Promise.allSettled([...created].map((id) => controller.call("transfer", { action: "delete", id })));
    }
  });
}
function shellQuote(value: string): string { return `'${value.replace(/'/gu, "'\\''")}'`; }

function dropScript(file: string, claimUrl: string, completeUrl: string): string {
  return `f=${shellQuote(file)}; [ -f "$f" ] || { echo "No such file: $f" >&2; exit 1; }; n=$(basename "$f"); case "$n" in *[\\\"\\\\]*) echo 'Rename the file: double quotes and backslashes are not allowed' >&2; exit 1;; esac; s=$(wc -c < "$f" | tr -d ' '); h=$( (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d' ' -f1)
  u=$(curl -fsS -X POST -H 'content-type: application/json' --data "{\\\"name\\\":\\\"$n\\\",\\\"bytes\\\":$s,\\\"sha256\\\":\\\"$h\\\"}" ${shellQuote(`${claimUrl}?format=url`)}) && curl -fsS -T "$f" "$u" && curl -fsS -X POST ${shellQuote(completeUrl)}`;
}

/**
 * The same flow for Windows PowerShell 5.1 and later: hash and size with built-ins, the JSON body from ConvertTo-Json (so any file name is safe),
 * and curl.exe (shipped with Windows 10 1803+) for the upload, which streams the file and sends the real Content-Length the signed link needs.
 * `curl` alone is PowerShell's Invoke-WebRequest alias, hence `curl.exe`.
 */
function dropScriptPowerShell(file: string, claimUrl: string, completeUrl: string): string {
  const q = (value: string) => `'${value.replace(/'/gu, "''")}'`;
  return `[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $f=${q(file)}; if(-not (Test-Path -LiteralPath $f -PathType Leaf)){ throw "No such file: $f" }; $i=Get-Item -LiteralPath $f; $h=(Get-FileHash -LiteralPath $i.FullName -Algorithm SHA256).Hash.ToLower(); $b=[Text.Encoding]::UTF8.GetBytes((@{name=$i.Name;bytes=[int64]$i.Length;sha256=$h}|ConvertTo-Json -Compress))
$u=([string](Invoke-RestMethod -Method Post -ContentType 'application/json' -Body $b ${q(`${claimUrl}?format=url`)})).Trim(); curl.exe -fsS -T $i.FullName $u; if($LASTEXITCODE -eq 0){ Invoke-RestMethod -Method Post ${q(completeUrl)} | Out-Null; 'Uploaded.' }`;
}

const DROP_SHELLS = ["sh", "powershell"] as const;

async function dropCommand(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: [...COMMON_VALUES, "--shell"] });
  if (parsed.positionals.length > 1) throw new ControllerError("Usage: frely file drop [<file>] [--shell sh|powershell] [--json]", EXIT.cli);
  const shell = parsed.values.get("--shell") ?? "sh";
  if (!(DROP_SHELLS as readonly string[]).includes(shell)) throw new ControllerError("--shell must be sh or powershell.", EXIT.cli);
  const hint = parsed.positionals[0] ?? "FILE";
  // A Windows path has backslashes; the PowerShell script reads the name from the file itself, so only the sh script is picky.
  if (shell === "sh" && /["\\]/u.test(hint)) throw new ControllerError('The file hint cannot contain " or \\.', EXIT.cli);
  if (/[\u0000-\u001f]/u.test(hint)) throw new ControllerError("The file hint cannot contain control characters.", EXIT.cli);
  return withController(io, async (controller) => {
    const result = await controller.call("transfer", { action: "drop_link" });
    const outcome = outcomeOf(result);
    const data = resultData(result);
    if (outcome.exitCode !== EXIT.ok || !data) return emit(shownOf(result), outcome, parsed, io);
    const claimUrl = asText(data.claimUrl), completeUrl = asText(data.completeUrl);
    if (!claimUrl || !completeUrl) throw new ControllerError("The transfer service gave no drop addresses.", EXIT.tool);
    const script = (shell === "powershell" ? dropScriptPowerShell : dropScript)(hint, claimUrl, completeUrl);
    const expiresAt = asText(data.expiresAt) || "unknown";
    return emit({ text: `Drop command (expires ${expiresAt}):\n${script}\nWhen it finishes, the file shows in: frely file list`, result: { ...data, script } as ToolResult }, outcome, parsed, io);
  });
}

async function getCommand(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: [...COMMON_FLAGS, "--overwrite"], values: COMMON_VALUES });
  if (parsed.positionals.length < 1 || parsed.positionals.length > 2) throw new ControllerError("Usage: frely file get <id> [<local path> | <device>:<path>] [--overwrite]", EXIT.cli);
  const [id, destination] = parsed.positionals as [string, string | undefined];
  const overwrite = parsed.flags.has("--overwrite");
  const target = destination === undefined ? null : parseTarget(destination);
  return withController(io, async (controller) => {
    if (target?.device) {
      const step = await transferStep(controller, { action: "get", id, device: target.device, path: target.path, overwrite }, parsed, io);
      if ("code" in step) return step.code;
      return emit({ text: `Saved ${id} to ${target.device}:${target.path}`, result: step.data as ToolResult }, { exitCode: EXIT.ok }, parsed, io);
    }
    const link = await transferStep(controller, { action: "download_link", id }, parsed, io);
    if ("code" in link) return link.code;
    let view = viewOf(link.data);
    let bytes = num(view.bytes), sha256 = asText((link.data.transfer as { sha256?: unknown } | undefined)?.sha256 ?? link.data.sha256);
    if (bytes === undefined || !sha256) {
      const listed = await transferStep(controller, { action: "list" }, parsed, io);
      if ("code" in listed) return listed.code;
      const found = transferRows(listed.data).find((row) => row.id === id);
      view = found ? viewOf(found) : view;
      bytes = num(found?.bytes); sha256 = asText(found?.sha256);
    }
    if (bytes === undefined || !sha256) throw new ControllerError("The transfer service did not say the file's size and SHA-256, so it cannot be checked.", EXIT.tool);
    const full = resolve(target?.path ?? basename(asText(view.name) || id));
    if (!overwrite && await lstat(full).then(() => true, () => false)) throw new ControllerError(`${full} already exists. Choose another path or add --overwrite.`, EXIT.cli);
    const download = presigned(link.data, "download");
    try {
      await transferIo.download(full, { url: download.url }, { bytes, sha256 }, overwrite, new AbortController().signal);
    } catch (error) { throw transferFailure(error, EXIT.tool); }
    return emit({ text: `Saved ${full} (${sizeText(bytes)}, sha256 ${sha256})`, result: { path: full, bytes, sha256 } as ToolResult }, { exitCode: EXIT.ok }, parsed, io);
  });
}

function transferRows(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const list = [data.transfers, data.files, data.items].find(Array.isArray);
  return (list ?? []) as Array<Record<string, unknown>>;
}

async function filesCommand(args: string[], io: Output): Promise<number> {
  const [action, ...rest] = args;
  if (action === "rm" || action === "share") {
    const parsed = parseArgs(rest, { flags: COMMON_FLAGS, values: action === "share" ? [...COMMON_VALUES, "--scope"] : COMMON_VALUES });
    if (parsed.positionals.length !== 1) throw new ControllerError(action === "rm" ? "Usage: frely file rm <id>" : "Usage: frely file share <id> --scope self|team|link", EXIT.cli);
    const id = parsed.positionals[0]!;
    if (action === "rm") return toolCall(io, parsed, "transfer", { action: "delete", id });
    const scope = parsed.values.get("--scope");
    if (!scope || !(SHARE_SCOPES as readonly string[]).includes(scope)) throw new ControllerError("--scope must be self, team or link.", EXIT.cli);
    return toolCall(io, parsed, "transfer", { action: "share", id, scope });
  }
  if (action !== undefined && !action.startsWith("--")) throw new ControllerError("Usage: frely file list [rm <id> | share <id> --scope self|team|link]", EXIT.cli);
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: COMMON_VALUES });
  if (parsed.positionals.length !== 0) throw new ControllerError("Usage: frely file list [rm <id> | share <id> --scope self|team|link]", EXIT.cli);
  return withController(io, async (controller) => {
    const result = await controller.call("transfer", { action: "list" });
    const outcome = outcomeOf(result);
    const data = resultData(result);
    if (outcome.exitCode !== EXIT.ok || !data) return emit(shownOf(result), outcome, parsed, io);
    const rows = transferRows(data).map((row) => `${asText(row.id)}\t${asText(row.name)}\t${sizeText(num(row.bytes))}\t${asText(row.visibility) || "-"}\t${asText(row.expiresAt) || "-"}\t${asText(row.url) || "-"}`);
    return emit({ text: ["ID\tNAME\tSIZE\tVISIBILITY\tEXPIRES\tURL", ...rows].join("\n"), result }, outcome, parsed, io);
  });
}

async function toolsCommand(args: string[], io: Output): Promise<number> {
  const parsed = parseArgs(args, { flags: COMMON_FLAGS, values: COMMON_VALUES });
  return withController(io, async (controller) => {
    const tools = await controller.tools();
    const instructions = (await controller.instructions()) ?? "";
    const result: ToolResult = { content: [], structuredContent: { instructions, tools } };
    const text = [instructions, ...tools.map((tool) => `${tool.name}${tool.annotations?.readOnlyHint ? " [read]" : ""}  ${(tool.description ?? "").replace(/\s+/gu, " ").slice(0, 160)}`)].filter(Boolean).join("\n\n");
    return emit({ text, result: { ...result } }, { exitCode: EXIT.ok }, parsed, io);
  });
}

/** `--json` takes a JSON object here (as in frely api call); a bare --json still asks for the full result. */
function callArgs(args: string[]): { parsed: ParsedArgs; input: Record<string, unknown> | null } {
  const rest: string[] = [];
  let json: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const next = args[i + 1];
    if (args[i] === "--json" && next !== undefined && /^\s*[{[]/u.test(next)) { json = next; i++; } else rest.push(args[i]!);
  }
  const parsed = parseArgs(rest, { flags: COMMON_FLAGS, values: [...COMMON_VALUES, "--input"] });
  if (json !== undefined && parsed.values.has("--input")) throw new ControllerError("Use --json '<object>' or --input <file>, not both.", EXIT.cli);
  return { parsed, input: json !== undefined ? parseObject(json) : null };
}

function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new ControllerError("The input is not valid JSON.", EXIT.cli); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ControllerError("The input must be a JSON object.", EXIT.cli);
  return value as Record<string, unknown>;
}

async function callCommand(args: string[], io: Output): Promise<number> {
  const { parsed, input } = callArgs(args);
  const [name] = parsed.positionals;
  if (!name || parsed.positionals.length !== 1 || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(name)) throw new ControllerError("Usage: frely api call <tool> [--json '<object>' | --input <file>]", EXIT.cli);
  // A Frely account tool is named group.action (share_links.redeem): it is not a tool of a device, which would otherwise be asked for.
  if (/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(name)) throw new ControllerError(`${name} is a Frely account tool, not a device tool. Run: frely api call ${name} --json '<object>'`, EXIT.cli);
  const file = parsed.values.get("--input");
  const arguments_ = input ?? (file !== undefined ? parseObject((await readLocal(file, "The input")).toString("utf8")) : {});
  return toolCall(io, parsed, name, arguments_);
}

/**
 * The four authorization durations, plus `once` for a named command. Long-term has two spellings by resource:
 * `authorization` for ordinary resources (until the device authorization ends; Cloud up to 1 year) and
 * `permanent` for a narrow folder only, which needs a strong factor. The server enforces the high-risk
 * cap (7 days, no long-term); this CLI only suggests a mode and reports the actual mode the server answers with.
 */
export const PERMISSION_MODES = ["once", "lease", "window", "week", "authorization", "permanent"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const PERMISSION_MODE_LABELS: Readonly<Record<PermissionMode, string>> = {
  once: "this command only",
  lease: "15 minutes",
  window: "12 hours",
  week: "7 days",
  authorization: "long-term, until the device authorization ends (Cloud up to 1 year)",
  permanent: "long-term permanent, a narrow folder only; a strong factor (passkey or authenticator) is required, never an emailed code",
};
/** The letters an owner answers with, as the server maps them (A–E existing, F for the 7-day tier). */
export const PERMISSION_CHOICES = { A: "once", B: "window", C: "authorization", D: "permanent", E: "lease", F: "week" } as const satisfies Readonly<Record<string, PermissionMode>>;
export type PermissionChoice = keyof typeof PERMISSION_CHOICES;

/** A `path:` folder narrow enough for `permanent`: not `~`, not the root or a top-level folder, not a home directory itself. */
export function isNarrowFolderResource(resource: string): boolean {
  if (!resource.startsWith("path:")) return false;
  const raw = resource.slice("path:".length).replaceAll("\\", "/");
  const segments = raw.replace(/^[A-Za-z]:(?=\/)/u, "").split("/").filter((segment) => segment !== "" && segment !== ".");
  if (raw.startsWith("~")) return segments.length > 1;
  const homeParent = ["users", "home"].includes(segments[0]?.toLowerCase() ?? "");
  return segments.length > 1 && !(homeParent && segments.length === 2);
}

/**
 * The mode a request suggests: the narrowest by default (`once` when a command is named, else the
 * 15-minute `lease`). Long-term maps by resource without ever widening: `permanent` on anything but a
 * narrow folder becomes `authorization`, and the note names the actual mode.
 */
export function resolvePermissionMode(requested: string | undefined, resource: string, command: string | undefined): { mode: PermissionMode; note?: string } {
  if (requested === undefined) {
    return command
      ? { mode: "once", note: "Defaulted to the narrowest mode, once, because --command names one command." }
      : { mode: "lease", note: "Defaulted to the narrowest mode, lease (15 minutes), because no --command was named." };
  }
  if (!(PERMISSION_MODES as readonly string[]).includes(requested)) {
    throw new ControllerError(`--mode must be ${PERMISSION_MODES.join(", ")}. Durations: lease 15 minutes, window 12 hours, week 7 days, authorization/permanent long-term.`, EXIT.cli);
  }
  const mode = requested as PermissionMode;
  if (mode === "once" && !command) throw new ControllerError("--mode once needs --command <text> naming the one command; without a command use --mode lease (15 minutes).", EXIT.cli);
  if (mode === "permanent") {
    // Permanent is the owner's to grant (choice D), never a client's to suggest: the request itself
    // carries the long-term tier, authorization, and the owner may widen a narrow folder to permanent.
    return isNarrowFolderResource(resource)
      ? { mode: "authorization", note: "Long-term for this narrow folder is requested as authorization (actual mode: authorization); the owner may choose permanent (choice D) instead, which needs a strong factor (passkey or authenticator) and cannot be granted by an emailed code." }
      : { mode: "authorization", note: `Long-term for ${resource} maps to authorization, not permanent: permanent is only for a narrow folder (path:<folder>) and needs a strong factor. Actual mode: authorization.` };
  }
  return { mode };
}

/** What to tell the caller about the duration after the server answers: the actual mode, and a cap or refusal in plain words. */
function permissionModeNote(mode: PermissionMode, resolvedNote: string | undefined, result: ToolResult): string {
  const data = resultData(result);
  const actual = [data?.mode, data?.actualMode, data?.grantedMode, data?.suggestedMode, data?.cappedTo, data?.maxMode]
    .find((value): value is PermissionMode => typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value));
  const lines: string[] = [];
  if (resolvedNote) lines.push(resolvedNote);
  if (result.isError === true) {
    const capped = /cap|7 days|high-risk/iu.test(resultText(result));
    lines.push(`The server refused this request, so no duration was granted (requested mode: ${mode} — ${PERMISSION_MODE_LABELS[mode]}).${capped ? " High-risk resources are capped at 7 days (week); ask again with --mode week or narrower." : ""}`);
  } else if (actual !== undefined && actual !== mode) {
    lines.push(`The server capped the duration: requested ${mode} (${PERMISSION_MODE_LABELS[mode]}), actual mode ${actual} (${PERMISSION_MODE_LABELS[actual]}). High-risk resources are capped at 7 days (week).`);
  } else {
    lines.push(`Duration mode: ${actual ?? mode} (${PERMISSION_MODE_LABELS[actual ?? mode]}), as suggested to the owner; the owner can choose a narrower one.`);
  }
  if (data?.capped === true && actual === undefined) lines.push("The server reports this duration was capped (high-risk resources are capped at 7 days).");
  return lines.join("\n");
}

async function permissionCommand(args: string[], io: Output): Promise<number> {
  const [action, ...rest] = args;
  if (action === "request") {
    const parsed = parseArgs(rest, { flags: [...COMMON_FLAGS, "--no-wait"], values: [...COMMON_VALUES, "--resource", "--reason", "--command", "--cwd", "--mode"] });
    const [device] = parsed.positionals;
    const resource = parsed.values.get("--resource"), reason = parsed.values.get("--reason"), command = parsed.values.get("--command");
    if (!device || parsed.positionals.length !== 1 || !resource || !reason) throw new ControllerError("Usage: frely device permission request <device> --resource <name> --reason <text> [--command <text>] [--cwd <dir>] [--mode once|lease|window|week|authorization|permanent]", EXIT.cli);
    const { mode, note } = resolvePermissionMode(parsed.values.get("--mode"), resource, command);
    return withController(io, async (controller) => {
      // No command named for a folder: that is the file-tools opening (tool=files), the one
      // command-less device request the server takes; its default suggestion is the lease above.
      const result = await controller.call("request_permission", { device, resource, reason, ...(command ? { command } : resource.startsWith("path:") ? { tool: "files" } : {}), ...(parsed.values.has("--cwd") ? { cwd: parsed.values.get("--cwd") } : {}), mode });
      const outcome = outcomeOf(result);
      const modeNote = permissionModeNote(mode, note, result);
      const shownOutcome: Outcome = { ...outcome, note: outcome.note ? `${modeNote}\n${outcome.note}` : modeNote };
      // A person at a terminal waits here for the approval; a script or an AI gets the link and the wait command, and the exit code 3.
      const code = resultData(result)?.shortCode;
      if (outcome.exitCode !== EXIT.approval || typeof code !== "string" || !isInteractive() || parsed.flags.has("--no-wait") || parsed.flags.has("--json")) return emit(shownOf(result), shownOutcome, parsed, io);
      io.out(resultText(result) + "\n");
      io.err(modeNote + "\nWaiting for the owner to decide…\n");
      return waitForPermission(controller, { code }, 2 * 3_600_000, io);
    });
  }
  if (action === "confirm") {
    const parsed = parseArgs(rest, { flags: COMMON_FLAGS, values: COMMON_VALUES });
    const [code, rawChoice] = parsed.positionals;
    const choice = rawChoice?.toUpperCase();
    if (!code || parsed.positionals.length > 2 || (choice !== undefined && !(choice in PERMISSION_CHOICES))) {
      throw new ControllerError("Usage: frely device permission confirm <code> [A|B|C|D|E|F]  (A once, E lease 15 minutes, B window 12 hours, F week 7 days, C authorization long-term, D permanent long-term narrow folder only)", EXIT.cli);
    }
    return withController(io, async (controller) => {
      const result = await controller.call("approval", { action: "confirm", code, ...(choice ? { choice } : {}) });
      const outcome = outcomeOf(result);
      const mode = choice ? PERMISSION_CHOICES[choice as PermissionChoice] : undefined;
      const note = mode
        ? `Sent choice ${choice} = ${mode} (${PERMISSION_MODE_LABELS[mode]}).${mode === "permanent" ? " Permanent needs a strong factor (passkey or authenticator); an emailed code cannot grant it, so a refusal above means the owner must approve that way." : ""}`
        : undefined;
      return emit(shownOf(result), note ? { ...outcome, note: outcome.note ? `${note}\n${outcome.note}` : note } : outcome, parsed, io);
    });
  }
  if (action === "wait") {
    const parsed = parseArgs(rest, { values: ["--then", "--timeout"] });
    const [reference] = parsed.positionals;
    if (!reference || parsed.positionals.length !== 1 || !/^[A-Za-z]{4}-?[A-Za-z]{4}$/u.test(reference)) throw new ControllerError("Usage: frely device permission wait <approval code (ABCD-EFGH)> [--then '<command>'] [--timeout <s>]", EXIT.cli);
    const ref: ApprovalRef = { code: reference.replace("-", "").toUpperCase() };
    const timeout = intOption(parsed, "--timeout", 1, 3600) ?? 600;
    const status = await withController(io, (controller) => waitForPermission(controller, ref, timeout * 1000, io));
    const then = parsed.values.get("--then");
    if (status !== EXIT.ok || then === undefined) return status;
    // The approval of one command is bound to its exact text, so the command is run as given.
    return new Promise<number>((done, fail) => {
      const child = spawn(then, { shell: true, stdio: "inherit" });
      child.once("error", fail);
      child.once("exit", (exit) => done(exit ?? EXIT.tool));
    });
  }
  throw new ControllerError("Usage: frely device permission request|confirm|wait. See frely device permission --help.", EXIT.cli);
}

/** Waits until the owner decides: approved is 0, denied 2, and a request that ran out (or was revoked) or the time limit is 3, because approval is still needed. */
export async function waitForPermission(controller: Pick<Controller, "call">, ref: ApprovalRef, timeoutMs: number, io: Output, options: ApprovalWaitOptions = {}): Promise<number> {
  const outcome = await waitForApproval(controller, ref, timeoutMs, options);
  const { data } = outcome;
  switch (outcome.status) {
    case "approved": {
      const again = data?.kind === "cloud_confirmation" ? `Run the call again once, with approvalCode ${ref.code} added.` : "Run the command again unchanged.";
      const mode = typeof data?.mode === "string" ? data.mode : undefined;
      const label = mode && (PERMISSION_MODES as readonly string[]).includes(mode) ? PERMISSION_MODE_LABELS[mode as PermissionMode] : undefined;
      io.out(`Approved${mode ? ` (${mode}${label ? ` — ${label}` : ""})` : ""}${typeof data?.expiresAt === "string" ? ` until ${data.expiresAt}` : ""}. ${again}\n`);
      return EXIT.ok;
    }
    case "denied": io.err("The owner denied this request.\n"); return EXIT.tool;
    case "used": io.err("This approval was already used for a call. Check that call's result before repeating it.\n"); return EXIT.tool;
    case "expired": case "revoked": io.err(`The request is ${outcome.status}. Ask for it again.\n`); return EXIT.approval;
    case "pending": io.err("Still waiting for the owner. Run frely device permission wait again to keep waiting.\n"); return EXIT.approval;
    default: io.err(outcome.message + "\n"); return EXIT.tool;
  }
}
