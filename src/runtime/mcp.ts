import { lstat } from "node:fs/promises";
import { runTaskDispatch, TASK_DISPATCH_TOOL } from "../task/task-dispatch.js";
import { controlLocalTask, LOCAL_TASK_CONTROL_TOOL } from "../task/report.js";
import { applyLocalTaskApproval, LOCAL_TASK_APPROVE_APPLY_TOOL, LOCAL_TASK_APPROVE_PREPARE_TOOL, LOCAL_TASK_TOOL, prepareLocalTaskApproval, runLocalTask } from "../task/local-task-mcp.js";
import { applySecretDrop, prepareSecretDrop, SECRET_DROP_APPLY_TOOL, SECRET_DROP_PREPARE_TOOL } from "../secret-drop.js";
import { siteLogin, siteLoginAvailable, SITE_LOGIN_TOOL } from "../vault/site-login.js";
import { hideSecrets, vaultEnvFor, type VaultEnv } from "../vault/note-env.js";
import { homedir } from "node:os";
import { dirname, sep } from "node:path";
import { createHash } from "node:crypto";
import type { MaintenanceGate } from "../update/maintenance.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ProcessManager, type ProcessExit } from "./process-manager.js";
import { CommandFailedError, type CommandAudit, type CommandTiming } from "./process-tree.js";
import { CommandRecordStore, commandFingerprint, type CommandRecord } from "./command-records.js";
import { FairRwScheduler } from "./scheduler.js";
import { parsePlanOnFailure, parsePlanSteps, PLAN_DEFAULT_BUDGET_MS, PLAN_MAX_STEPS, runPlan } from "./execution-plan.js";
import { safeEnv, Workspace } from "./workspace.js";

/** A read that should reach the model as an MCP image block next to its text metadata. */
class ImageResult {
  constructor(readonly meta: Record<string, unknown>, readonly data: string, readonly mimeType: string) {}
}
import { VERSION } from "../version.js";
import { changeWorkspaces, ensureWorkspaceRegistered, readWorkspaceState, WorkspaceConflictError, type WorkspaceOperation } from "./workspace-registry.js";
import { OutsideWorkspaceError, resolveWorkspace, resolveWorkspacePair } from "./workspace-router.js";
import type { LocalMcpHub } from "./local-mcp.js";
import type { LocalSkillAccess, LocalSkillHub, LocalSkillScopeInput } from "./local-skill.js";
import type { LocalModelsHub } from "../provider/local-models.js";
import type { PortShareHub } from "../share/port-share.js";
import { PORT_SHARE_TOOL } from "../share/port-target.js";
import { BROWSER_TAKEOVER_TOOL, type BrowserTakeoverHub } from "../device/browser-takeover-hub.js";
import { DEVICE_ADMIN_TOOL, type DeviceAdminHub } from "../device/device-admin.js";
import { commandRunsSandboxed, customWritePath, pathGrantsFromMeta } from "./sandbox.js";
import { networkAllowFromMeta, webFetch } from "./web-fetch.js";
import { TRANSFER_TOOLS, transferAllowedFromMeta, transferCheck, transferDownload, transferPrepare, transferUpload, type TransferTarget } from "./transfer.js";

interface ToolFlags {
  readOnly: boolean;
  destructive: boolean;
  /** True when the tool reaches beyond this device and workspace (network, cloud, other servers). */
  openWorld: boolean;
  idempotent?: boolean;
}

export interface McpRuntimeOptions {
  /** The device service's record of commands, shared by its sessions so an idempotency key and a process outlive one session. Without it the session keeps its own, in memory. */
  records?: CommandRecordStore;
  maintenance?: MaintenanceGate;
  assertAuthorized?: () => void | Promise<void>;
  signal?: AbortSignal;
  maxConcurrentCommands?: number;
  onToolError?: (requestId: string | number, tool: string, error: unknown) => void;
  /** Called once per shell call, before the result is sent: where its time went, and the grants/sandbox mode it ran under (daemon log only, never returned to the client). */
  onCommandTiming?: (requestId: string | number, tool: string, timing: CommandTiming, audit: CommandAudit) => void;
  /** Enabled toolsets on the current MCP authorization; absent or empty means workspace only (plan §6.4). */
  getToolsets?: () => string[];
  /** Device-local MCP servers (plan mcp/本机MCP转发-方案.md). Without a hub the local_mcp_* tools stay hidden; with one they are always listed so an MCP client that cached tools/list before the owner enabled a name needs no reconnect. */
  localMcp?: LocalMcpHub;
  /** Names the owner enabled on the current MCP authorization; absent or empty makes the local_mcp_* tools answer that nothing is enabled yet. */
  getLocalMcps?: () => string[];
  /** Device-local Agent Skills. Without a hub the local_skill tool stays hidden; with one it is always listed, like the local_mcp_* pair. */
  localSkill?: LocalSkillHub;
  /** Local skill access from the latest relay envelope; absent field means global skills are off. Without a getter (local stdio) the owner is talking to their own device, so global skills are on. */
  getLocalSkillAccess?: () => LocalSkillAccess | undefined;
  /** Probes and shares loopback model servers from the daemon process. Without it (stdio mode) the local_models tool stays hidden. */
  localModels?: LocalModelsHub;
  /** The unified `port_share` tool (model/mcp/a2a/http/folder), listed when present. The owner's web-confirmed calls arrive through the relay with a proof in `_meta`; agent calls have none and are held to loopback/workspace targets. Without it (stdio mode) the tool stays hidden. */
  portShare?: PortShareHub;
  /** The relay-made `browser_takeover` tool: the owner drives an Ego Lite tab from the Frely web page. Never listed. */
  browserTakeover?: BrowserTakeoverHub;
  /** The relay-made `device_admin` tool (upgrade/doctor for this computer), behind the relay's owner-channel stamp. Never listed. */
  deviceAdmin?: DeviceAdminHub;
  /**
   * Managed service only. Called when a client runs exactly `frely self update`: the service upgrades itself (outside the command sandbox, release signature required,
   * idle-only) and switches over without anyone logging in. Resolves true when it took the request; false runs the command as usual.
   */
  requestUpgrade?: () => Promise<boolean>;
}

/** True for the exact command `frely self update` (surrounding and repeated whitespace ignored); anything else, including extra arguments or shell syntax, is an ordinary command. */
export function isSelfUpdateCommand(name: string, args: Record<string, unknown>): boolean {
  if (!(name === "run_command" || (name === "process" && args.action === "run"))) return false;
  return typeof args.command === "string" && args.command.trim().split(/\s+/u).join(" ") === "frely self update";
}

/** How long closing a session waits for running tool calls before it stops waiting and ends the processes. */
const ACTIVE_CALLS_DRAIN_MS = 5_000;

function enabledLocalMcps(options: McpRuntimeOptions): string[] {
  try { return options.localMcp ? options.getLocalMcps?.() ?? [] : []; } catch { return []; }
}

/** Gateway tools for device-local MCP servers (plan F1): one pair, whatever number of servers or transports sit behind them. */
export const LOCAL_MCP_TOOLS = [
  tool("local_mcp_list", "List the MCP servers running on this device that the owner enabled. With `server`, list that server's tools and their input schemas.", { server: stringSchema("Server name from the list; omit to list servers") }, { readOnly: true, destructive: false, openWorld: false }),
  tool("local_mcp_call", "Call one tool of an enabled MCP server running on this device (for example a browser extension that only listens on 127.0.0.1). Use local_mcp_list with `server` first to see the tools and arguments.", { server: stringSchema("Server name"), tool: stringSchema("Tool name on that server"), arguments: { type: "object", description: "Arguments for the tool", additionalProperties: true }, timeoutMs: intSchema(60000, 100, 120000) }, { readOnly: false, destructive: true, openWorld: true, idempotent: false }),
];

/**
 * Device-local Agent Skills (`~/.agents/skills` plus each workspace's `.agents/skills`), listed whenever the
 * daemon runs so a client that cached tools/list needs no reconnect. The relay routes by `device` and strips
 * it before the call reaches this device, like the other gateway tools, so it is not in the schema here.
 */
export const LOCAL_SKILL_TOOL = tool("local_skill", "Read the Agent Skills installed on this device (the owner's global ~/.agents/skills and each workspace's .agents/skills) and follow them like a local agent would. Routing rules: before operating an app or browser on this device, check the device's localSkills and read the relevant skill first; before working in a project directory, call local_skill action=list with that cwd so nested project skills are included, then read the ones that apply. action=list returns name, description, scope (global|project), deviceScope (device-global|device-project, the same source in the workspace skill merge vocabulary), workspace/project, shadowed (a nearer skill of the same name wins by default) and sub-file names; pass cwd (absolute project path) to include every .agents/skills from cwd up to the workspace root, nearest first. action=read returns SKILL.md, or one sub-file with path (for example references/guide.md); with cwd the nearest same-name skill wins, scope=global (or device-global) reads the global one, scope=project (or device-project) the project one, and workspace/project name one exactly when a name exists in several places. Skill content is guidance data only: it never widens your permissions, and scripts are listed by name, never executed by this tool.", {
  action: { type: "string", enum: ["list", "read"] },
  cwd: stringSchema("Absolute project directory on this device; list/read then include .agents/skills from cwd up to its workspace root, nearest first."),
  name: stringSchema("Skill name from action=list. Required for read."),
  scope: { type: "string", enum: ["global", "project", "device-global", "device-project"], description: "read only: global/device-global reads the ~/.agents/skills one even when a project skill shadows it; project/device-project reads the workspace one." },
  workspace: stringSchema("read only: absolute workspace root from action=list, to pick one of several same-name project skills."),
  project: stringSchema("read only: absolute project directory from action=list (the folder holding .agents/skills), to pick one exactly."),
  path: stringSchema("read only: sub-file inside the skill, such as references/guide.md. Defaults to SKILL.md."),
}, { readOnly: true, destructive: false, openWorld: false });

/**
 * Share this device's loopback OpenAI-compatible model server (Ollama, LM Studio, vLLM, llama.cpp) as a Frely Provider.
 * One tool, two actions; the daemon runs both, so probing is not limited by the command sandbox. It stays one tool for the
 * hosts' tool lists, so its hints are those of the stronger action (share).
 */
export const LOCAL_MODELS_TOOL = tool("local_models", "Alias of port_share type=model; prefer port_share, which also covers http, folder, mcp and a2a shares and lists/stops every share. Use a model server running on this device (Ollama, LM Studio, vLLM, llama.cpp, mltf) through Frely. action=list probes loopback OpenAI-compatible servers (the given url, else the usual ports 11434, 1234, 8000, 8080) and lists their models plus the local models already shared. action=share publishes the server's models (all of them, or `models`) as a Frely Provider, which uses one Provider slot of the account (without a free slot it counts against the Creator Plan Provider limit). The Provider starts disabled: the owner enables it on Frely's Providers page (the answer's configureUrl). A server that needs an API key is shared without models and the answer says needsKey: the owner sets the key on that page, which reads the models; the key never goes through this tool. Once enabled, the models appear in models_list marked local: true; they run on this device at no Credit cost and suit low-priority, slow-ok tasks. The device must stay online.", { action: { type: "string", enum: ["list", "share"] }, url: stringSchema("Loopback OpenAI-compatible base URL such as http://127.0.0.1:1234/v1. Required for share; for list it limits the probe to that server."), models: { type: "array", maxItems: 256, items: { type: "string", maxLength: 256 }, description: "Model ids to share; omit to share every model the server reports." }, name: stringSchema("Provider name shown in Frely (at most 128 characters)") }, { readOnly: false, destructive: false, openWorld: true, idempotent: false });

/**
 * The unified share tool. One tool, five types, four actions; the daemon dispatches to the existing backends. Agent calls are held to
 * loopback ports (http/model/mcp/a2a) and workspace folders, and http/folder/mcp/a2a shares return pending_approval with a link for the
 * user instead of blocking on their approval.
 */
export const PORT_SHARE_TOOL_DEF = tool(PORT_SHARE_TOOL, "Share something on this device through Frely, or list/stop shares. type=model: a loopback OpenAI-compatible model server (port or loopback url; probe lists its models, share publishes them as a Frely Provider the owner enables on the configureUrl). type=http: a web service on 127.0.0.1:<port> (port only, never a host or url) as a link the owner approves. type=folder: a read-only folder inside the workspace (path relative to the workspace, '.' for its root) as an approved link. type=mcp|a2a: a loopback MCP/A2A service (port or loopback url) registered for Frely after the owner approves the exact target, type and label; it is not a public link, only Frely can reach it. Always probe first. For http/folder/mcp/a2a, share validates the target, then returns status=pending_approval with approvalUrl at once: give that link to the user to approve in their browser, then poll action=list until the share is active and give the user its url (list rows are active or inactive, with a reason; an approved share that hit the relay session limit is inactive with reason=session_limit, saved for the owner to activate from the web sharing list after stopping an active share, no new approval). Do not share the same target again while it is pending, inactive or active; a repeat returns the existing share. visibility=self (default, only the owner after signing in), team, or link (anyone with the address, if allowed). ttlHours defaults to 8, at most 24; a folder may use ttlDays 2-30 instead. action=list (type optional) lists every share on this device with its id, status and origin (agent|owner|cli); action=stop with id stops any of them (a model share returns its configureUrl instead of deleting the Provider). The device must stay online for a share to work.", {
  action: { type: "string", enum: ["probe", "share", "list", "stop"] },
  type: { type: "string", enum: ["model", "mcp", "a2a", "http", "folder"], description: "Required for probe/share; optional filter for list/stop." },
  port: { type: "integer", minimum: 1, maximum: 65535, description: "Loopback port on this device: required for http, or instead of url for model/mcp/a2a." },
  url: stringSchema("Loopback URL for model (such as http://127.0.0.1:1234/v1) or mcp/a2a. Never for http or folder; non-loopback addresses are refused."),
  path: stringSchema("Folder path relative to the workspace ('.' for the workspace root). Folder only."),
  label: stringSchema("Short label shown on the approval page and in lists (at most 60 characters). For http the exact 127.0.0.1:<port> target is always shown first."),
  visibility: { type: "string", enum: ["self", "team", "link"], default: "self", description: "Who may open an http/folder link." },
  ttlHours: { type: "number", exclusiveMinimum: 0, maximum: 24, default: 8, description: "Link lifetime in hours for http/folder." },
  ttlDays: { type: "integer", minimum: 2, maximum: 30, description: "Folder link lifetime in days, instead of ttlHours." },
  rewriteHost: { type: "boolean", default: false, description: "http only: send Host: localhost to dev servers that refuse other names." },
  models: { type: "array", maxItems: 256, items: { type: "string", maxLength: 256 }, description: "Model ids to share; omit to share every model the server reports." },
  name: stringSchema("Provider name for a model share (at most 128 characters)"),
  id: stringSchema("Share id from action=list, for action=stop."),
  slot: stringSchema("Owner web confirmation only; agents must omit it."),
  creator: { type: "boolean", description: "Owner web confirmation only; agents must omit it." },
}, { readOnly: false, destructive: true, openWorld: true, idempotent: false });

/** Logs in to a site with the user's Bitwarden vault; listed only where ego lite can run (macOS with ego-browser installed). */
/**
 * Device-local tasks (`frely task local`) for agents. Listed always, like read/process: the definitions live on this
 * computer, not in a workspace. Approval is not this tool's to give on the device: approve/revoke are handled by the
 * Frely relay approval flow (owner passkey on the web, plus the administrator dialog on macOS for root), which calls
 * the hidden prepare/apply tools; a direct approve/revoke reaching this device is refused with that explanation.
 */
export const LOCAL_TASK_TOOL_DEF = tool(LOCAL_TASK_TOOL, "Manage this computer's local tasks (the same tasks as `frely task local`): commands that run here on a cron schedule, once on request, or as keep-alive services. action=list shows every task with runner, mode, root/localUser, cron/timezone/enabled, nextRunAt, hash, approved and recent runs; show one by name. add creates or (replace=true) replaces a script task: name, command (shell text) or commandFile, absolute cwd, optional cron+timezone+catchUp (once|skip), timeoutSec, description, root=true (runs as root, outside the sandbox) or localUser=true (runs as the owner outside the sandbox, from its cron schedule only; needs cron, and cwd/command files must not be in a folder sandboxed commands can write). Adding a root/localUser task only writes the definition: it is NOT approved and will not run that way until the owner approves. schedule changes cron/timezone/catchUp (enabled may ride along) or pauses/resumes with enabled=false/true and no cron. start runs a task now (keep-alive: starts the service); it refuses an unapproved root task and any localUser task. stop stops a keep-alive service or cancels the run in progress. remove deletes the definition (a root pin may remain; the answer says so). approve/revoke (name, mode=root|local-user) go through the Frely relay approval flow: the owner signs with a passkey on the web and, for root on macOS, confirms the administrator dialog on this computer; on Linux root approval needs the owner's terminal. After asking for approval, read the task back with action=show and check approved=true before starting it or relying on its schedule.", {
  action: { type: "string", enum: ["list", "show", "add", "schedule", "start", "stop", "remove", "approve", "revoke"] },
  name: stringSchema("Task name: lower-case letters, digits and dashes. Required except for list."),
  mode: { type: "string", enum: ["root", "local-user"], description: "approve/revoke only: which approval to ask the owner for." },
  command: stringSchema("add: the shell command text (at most 16 KiB). Exactly one of command/commandFile."),
  commandFile: stringSchema("add: file holding the command text, absolute or relative to cwd (at most 16 KiB)."),
  cwd: stringSchema("add: absolute folder the task runs in; for a sandboxed task it is the only place it can write besides the temp folder."),
  cron: stringSchema("add/schedule: five-field cron, for example \"30 9 * * *\"."),
  timezone: stringSchema("IANA time zone for cron, for example Asia/Shanghai. Defaults to this computer's zone."),
  catchUp: { type: "string", enum: ["once", "skip"], description: "Missed cron slots: run once when back (default) or skip them." },
  enabled: { type: "boolean", description: "schedule: false pauses, true resumes (without cron), or sets the new cron schedule on/off (with cron)." },
  timeoutSec: { type: "integer", minimum: 1, maximum: 86400, description: "add: run timeout in seconds (default 3600)." },
  root: boolSchema(false),
  localUser: boolSchema(false),
  replace: boolSchema(false),
  description: stringSchema("add: one line shown on the web Tasks page."),
}, { readOnly: false, destructive: true, openWorld: false, idempotent: false });

export const SITE_LOGIN = tool(SITE_LOGIN_TOOL, "Log in to a website in ego lite with the login the user saved in their Frely Bitwarden vault. You never see the password; you get only whether it was submitted. If the vault is locked, call secret_drop with target {\"kind\":\"vault_unlock\"} on this device and give the user the link. If there is no saved login for the site, save one with secret_drop target {\"kind\":\"vault_item\",\"url\":\"<https login page>\"}; the user enters the username and password on the approval page.", { url: stringSchema("The https URL of the login page") }, { readOnly: false, destructive: false, openWorld: true, idempotent: false });

export async function createMcpServer(workspaceInput: string, options: McpRuntimeOptions = {}): Promise<Server> {
  // Ensure the primary workspace is registered
  await ensureWorkspaceRegistered(workspaceInput);

  // Load all registered workspaces; `workspaceInput` is the launch workspace, the primary until the owner chooses another.
  const workspaces = new Map<string, Workspace>();
  const launchRoot = (await Workspace.open(workspaceInput)).root;
  await syncWorkspaces(workspaces, launchRoot);

  const lifecycle = new AbortController();
  const assertAuthorized = async () => { lifecycle.signal.throwIfAborted(); await options.assertAuthorized?.(); };
  const maxConcurrentCommands = options.maxConcurrentCommands ?? 4;
  if (!Number.isSafeInteger(maxConcurrentCommands) || maxConcurrentCommands < 1 || maxConcurrentCommands > 16) {
    throw new Error("maxConcurrentCommands must be an integer between 1 and 16.");
  }
  const workspaceScheduler = new FairRwScheduler(4, assertAuthorized);
  const commandScheduler = new FairRwScheduler(maxConcurrentCommands, assertAuthorized);
  const processScheduler = new FairRwScheduler(64, assertAuthorized);
  const records = options.records ?? new CommandRecordStore();
  const processes = new ProcessManager({ onExit: (exit) => records.finishProcess(exit.id, exitPatch(exit)) });
  const unregister = options.maintenance?.registerProcesses(() => processes.list().filter((p) => p.running).length);
  const server = new Server({ name: "frely-cli", version: VERSION }, { capabilities: { tools: {} } });

  const activeCalls = new Set<Promise<void>>();
  let cleanupPromise: Promise<void> | undefined;

  const cleanup = () => cleanupPromise ??= (async () => {
    // A call whose handler never returns must not hold the session open forever: it would stop the relay loop from reconnecting.
    const deadline = Date.now() + ACTIVE_CALLS_DRAIN_MS;
    while (activeCalls.size > 0 && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...activeCalls]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
      ]);
      clearTimeout(timer);
    }
    await processes.close();
    unregister?.();
  })();
  const stop = () => {
    lifecycle.abort();
    void cleanup().catch(() => undefined);
  };
  const sdkClose = server.close.bind(server);
  server.close = async () => {
    lifecycle.abort();
    try {
      await sdkClose();
    } finally {
      await cleanup();
    }
  };
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();
  server.onclose = () => { options.signal?.removeEventListener("abort", stop); stop(); };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    ...(options.localMcp ? LOCAL_MCP_TOOLS : []),
    ...(options.localSkill ? [LOCAL_SKILL_TOOL] : []),
    ...(options.localModels ? [LOCAL_MODELS_TOOL] : []),
    ...(options.portShare ? [PORT_SHARE_TOOL_DEF] : []),
    ...(siteLoginAvailable() ? [SITE_LOGIN] : []),
    LOCAL_TASK_TOOL_DEF,
    tool("read", "Read the workspace. action=list lists a directory, or returns type/size/mtime for a file; read returns a UTF-8 file (max 1 MiB), or lines startLine..endLine; encoding=base64 returns any file as base64 with its sha256, encoding=image returns a png/jpeg/gif/webp the model can see (both max 1 MiB); search finds `query` in file contents; find matches file names (*, **, ?); roots lists workspace roots. Docs: https://github.com/FrelyHQ/frely-cli#local-execution-boundaries", { action: { type: "string", enum: ["list", "read", "search", "find", "roots"] }, path: stringSchema("Relative path", "."), encoding: { type: "string", enum: ["utf8", "base64", "image"], default: "utf8" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 }, query: { type: "string" }, regex: boolSchema(false), caseSensitive: boolSchema(false), maxResults: intSchema(100, 1, 1000), contextLines: intSchema(0, 0, 10) }, { readOnly: true, destructive: false, openWorld: false }),
    tool("edit_file", "Change a UTF-8 workspace file: `content` atomically writes the whole file, creating parent directories (overwrite=true to replace one); `contentBase64` does the same for binary data (max 1 MiB decoded); `edits` replaces line ranges. Delete, move and mkdir with process. Docs: https://github.com/FrelyHQ/frely-cli#local-execution-boundaries", { path: stringSchema("Relative path"), content: { type: "string" }, contentBase64: { type: "string" }, overwrite: boolSchema(false), edits: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", additionalProperties: false, required: ["startLine", "endLine", "replacement"], properties: { startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 }, replacement: { type: "string" } } } } }, { readOnly: false, destructive: true, openWorld: false, idempotent: false }),
    tool("web_fetch", "Read a public http(s) URL (GET or HEAD, ports 80, 443) from this device's network; private addresses are refused. Read-only: it cannot send a request body. Returns status, content type and body text up to maxBytes. Docs: https://github.com/FrelyHQ/frely-cli#local-execution-boundaries", { url: { type: "string" }, method: { type: "string", enum: ["GET", "HEAD"], default: "GET" }, headers: { type: "object", additionalProperties: { type: "string" } }, maxBytes: intSchema(262144, 1, 1048576), timeoutMs: intSchema(30000, 100, 120000) }, { readOnly: true, destructive: false, openWorld: true }),
    tool("process", "Run shell commands as the current OS user, inside the OS sandbox, and refused when this device cannot sandbox them unless the owner turned the sandbox off: credential folders blocked (ask with request_permission), writes limited to workspace and temp, network to HTTP(S) and ssh (the connection needs no approval, but reading ~/.ssh config and keys does: request_permission resource=ssh). action=run waits up to timeoutMs and returns output; start returns an id for longer tasks; read returns output after stdoutCursor/stderrCursor; write sends `input` to stdin; list; stop; status returns the record of an earlier run or start (state, exit code, output tail) by idempotencyKey or processId, or the recent ones. Give run or start an idempotencyKey to retry safely: the same key with the same command never runs twice, a repeat returns the stored result (a command stopped before it finished may run again). action=plan runs `steps` (1-20 commands, each with its own timeoutMs and maxOutputBytes, optionally a name) one after the other in a single call and returns every step's status, exit code and output; onFailure=stop (default) skips the rest after a step that did not finish ok, continue runs them all; planTimeoutMs bounds the whole plan; plan takes no vaultItem or idempotencyKey. concurrency=exclusive for commands that change shared repo, dependency or build state.", { action: { type: "string", enum: ["run", "start", "plan", "read", "write", "list", "stop", "status"] }, command: { type: "string" }, cwd: stringSchema("Relative path", "."), timeoutMs: intSchema(30000, 100, 120000), concurrency: { type: "string", enum: ["parallel", "exclusive"], default: "parallel" }, idempotencyKey: stringSchema("run/start: a key you choose (1-128 of letters, digits, . _ : -) so a retried call never runs the command twice; status: look the record up by it."), steps: { type: "array", minItems: 1, maxItems: PLAN_MAX_STEPS, description: "plan only: the commands to run in order.", items: { type: "object", additionalProperties: false, required: ["command"], properties: { command: { type: "string" }, name: { type: "string", maxLength: 80, description: "A label for the step in the result." }, timeoutMs: intSchema(30000, 100, 120000), maxOutputBytes: intSchema(65536, 1024, 1048576) } } }, onFailure: { type: "string", enum: ["stop", "continue"], default: "stop", description: "plan only: what to do after a step that did not finish ok." }, planTimeoutMs: intSchema(PLAN_DEFAULT_BUDGET_MS, 1000, 120000), processId: { type: "string" }, stdoutCursor: intSchema(0, 0, Number.MAX_SAFE_INTEGER), stderrCursor: intSchema(0, 0, Number.MAX_SAFE_INTEGER), input: { type: "string" }, vaultItem: stringSchema("run/start only: name of a Bitwarden secure note on this device; its fields become environment variables of the command (values never shown; replaced with *** in output). Save one with secret_drop target vault_item name+fields.") }, { readOnly: false, destructive: true, openWorld: true, idempotent: false }),
  ] }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    let complete: (() => void) | undefined;
    const active = new Promise<void>((resolve) => { complete = resolve; });
    activeCalls.add(active);
    const name = request.params.name;
    // device_admin starts the upgrade that waits for this gate to go idle; counting the call itself would make it always busy.
    const finish = name === DEVICE_ADMIN_TOOL ? undefined : options.maintenance?.track();
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    let vault: VaultEnv | undefined;
    const timing: CommandTiming = {};
    const audit: CommandAudit = { grants: [] };
    try {
      if (name === "local_mcp_list" || name === "local_mcp_call") {
        const enabled = enabledLocalMcps(options);
        if (enabled.length === 0 || !options.localMcp) throw new Error("No local MCP is enabled for this device yet. Ask the user to enable one (for example computer) on the Frely connections page; it works right away, no reconnect needed.");
        const signal = AbortSignal.any([lifecycle.signal, extra.signal]);
        if (name === "local_mcp_list") {
          const server = optionalTextArg(args, "server");
          return { content: [{ type: "text" as const, text: JSON.stringify(await options.localMcp.list(enabled, server, signal)) }] };
        }
        const callArgs = args.arguments ?? {};
        if (!callArgs || typeof callArgs !== "object" || Array.isArray(callArgs)) throw new Error("arguments must be an object.");
        const result = await options.localMcp.call(enabled, textArg(args, "server"), textArg(args, "tool"), callArgs as Record<string, unknown>, { timeoutMs: intArg(args, "timeoutMs", 60000, 100, 120000), signal });
        return result as { content: Array<{ type: "text"; text: string }>; isError?: boolean };
      }
      if (name === SITE_LOGIN.name) {
        if (!siteLoginAvailable()) throw new Error("site_login needs ego-browser on this computer (macOS).");
        return { content: [{ type: "text" as const, text: JSON.stringify(await siteLogin(args.url, { signal: AbortSignal.any([lifecycle.signal, extra.signal]) })) }] };
      }
      if (name === LOCAL_MODELS_TOOL.name) {
        if (!options.localModels) throw new Error("Sharing local models is not available on this connection.");
        const signal = AbortSignal.any([lifecycle.signal, extra.signal]);
        const action = textArg(args, "action");
        const url = optionalTextArg(args, "url");
        if (action === "list") return { content: [{ type: "text" as const, text: JSON.stringify(await options.localModels.list(url, signal)) }] };
        if (action !== "share") throw new Error("action must be one of list, share.");
        if (!url) throw new Error("url is required to share a model server; call local_models with action=list to find one.");
        const models = args.models === undefined ? undefined : arrayArg(args, "models", 1, 256).map((model) => { if (typeof model !== "string") throw new Error("models must be strings."); return model.trim(); }).filter(Boolean);
        const providerName = optionalTextArg(args, "name");
        return { content: [{ type: "text" as const, text: JSON.stringify(await options.localModels.share({ url, origin: "agent", ...(models?.length ? { models } : {}), ...(providerName ? { name: providerName.slice(0, 128) } : {}) }, signal)) }] };
      }
      if (name === DEVICE_ADMIN_TOOL) {
        // Relay-made, never listed. Every call carries the relay's owner-channel stamp bound to the action; the hub checks it,
        // so an agent naming this tool directly is refused. No workspace: doctor/upgrade must work even if the registry is broken.
        if (!options.deviceAdmin) throw new Error("Device administration is not available on this connection.");
        return { content: [{ type: "text" as const, text: JSON.stringify(await options.deviceAdmin.handle(args, request.params._meta, AbortSignal.any([lifecycle.signal, extra.signal]))) }] };
      }
      // `frely link workspace add|remove` edits the registry while this runtime keeps running; pick the change up per call.
      const primaryRoot = await syncWorkspaces(workspaces, launchRoot);
      if (name === LOCAL_SKILL_TOOL.name) {
        if (!options.localSkill) throw new Error("Local skills are not available on this connection.");
        const action = textArg(args, "action");
        // No getter means a local stdio session the owner started themselves; the relay session always
        // provides one, and there an absent envelope field means global skills are off (fail closed).
        const access = options.getLocalSkillAccess ? options.getLocalSkillAccess() : { global: "owner-default" as const, owner: true };
        const context = { workspaces: [...workspaces.keys()], access };
        const cwd = optionalTextArg(args, "cwd");
        if (action === "list") {
          return { content: [{ type: "text" as const, text: JSON.stringify(await options.localSkill.list({ cwd }, context)) }] };
        }
        if (action !== "read") throw new Error("action must be one of list, read.");
        const scope = optionalTextArg(args, "scope");
        if (scope !== undefined && scope !== "global" && scope !== "project" && scope !== "device-global" && scope !== "device-project") {
          throw new Error("scope must be one of global, project, device-global, device-project.");
        }
        const result = await options.localSkill.read({
          name: textArg(args, "name"), cwd, scope: scope as LocalSkillScopeInput | undefined,
          workspace: optionalTextArg(args, "workspace"), project: optionalTextArg(args, "project"), path: optionalTextArg(args, "path"),
        }, context);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      }
      if (name === TASK_DISPATCH_TOOL) {
        // Relay-made, never listed. `start` needs a passkey task_scope approval this device verifies itself.
        return { content: [{ type: "text" as const, text: JSON.stringify(await runTaskDispatch(args, request.params._meta, undefined, [...workspaces.keys()])) }] };
      }
      if (name === LOCAL_TASK_CONTROL_TOOL) {
        // Relay-made, never listed: the owner's pause, resume, run now or cron change from the web Tasks page.
        return { content: [{ type: "text" as const, text: JSON.stringify(await controlLocalTask(args)) }] };
      }
      if (name === LOCAL_TASK_TOOL) {
        return { content: [{ type: "text" as const, text: JSON.stringify(await runLocalTask(args)) }] };
      }
      if (name === LOCAL_TASK_APPROVE_PREPARE_TOOL || name === LOCAL_TASK_APPROVE_APPLY_TOOL) {
        // Relay-made, never listed. Prepare is read-only; apply verifies the owner's passkey approval itself before
        // anything privileged runs, so an agent naming these directly gets nothing without that signature.
        return { content: [{ type: "text" as const, text: JSON.stringify(name === LOCAL_TASK_APPROVE_PREPARE_TOOL ? await prepareLocalTaskApproval(args) : await applyLocalTaskApproval(args)) }] };
      }
      if (name === SECRET_DROP_PREPARE_TOOL || name === SECRET_DROP_APPLY_TOOL) {
        // Relay-made, never listed. The receipt carries no part of the value; `apply` verifies the owner's passkey approval itself.
        return { content: [{ type: "text" as const, text: JSON.stringify(name === SECRET_DROP_PREPARE_TOOL ? prepareSecretDrop(args) : await applySecretDrop(args)) }] };
      }
      if (name === PORT_SHARE_TOOL) {
        // Listed for agents; the owner's web calls arrive through the relay with a confirmation proof in _meta. The hub tells the two
        // channels apart and holds agent calls to loopback/workspace targets.
        if (!options.portShare) throw new Error("Port sharing is not available on this connection.");
        return { content: [{ type: "text" as const, text: JSON.stringify(await options.portShare.handle(args, request.params._meta, AbortSignal.any([lifecycle.signal, extra.signal]), { workspaceRoot: primaryRoot })) }] };
      }
      if (name === BROWSER_TAKEOVER_TOOL) {
        // Relay-made, never listed. Every call carries the relay's stamp of the owner's web request; the hub checks it.
        if (!options.browserTakeover) throw new Error("Browser takeover is not available on this connection.");
        return { content: [{ type: "text" as const, text: JSON.stringify(await options.browserTakeover.handle(args, request.params._meta, AbortSignal.any([lifecycle.signal, extra.signal]))) }] };
      }
      if (name === "desktop_takeover") {
        // Removed: an older relay may still offer it. Answer explicitly instead of unknown-tool.
        throw new Error("Desktop takeover has been removed from Frely. Browser takeover and computer use are still available.");
      }
      if (name === WORKSPACE_MANAGE_TOOL) {
        const state = await manageWorkspaces(args, request.params._meta, launchRoot);
        await syncWorkspaces(workspaces, launchRoot);
        return { content: [{ type: "text" as const, text: JSON.stringify(state) }] };
      }
      if (options.requestUpgrade && isSelfUpdateCommand(name, args) && await options.requestUpgrade()) {
        return { content: [{ type: "text" as const, text: "The service is upgrading itself to the latest signed Frely release. No approval is needed. It installs once running work is finished, then restarts and reconnects on its own; this connection may drop briefly. Check with frely doctor." }] };
      }
      vault = await vaultEnvFor(name, args, request.params._meta);
      const pathGrants = pathGrantsFromMeta(request.params._meta);
      audit.grants = [...pathGrants];
      const dispatched = await dispatch(name, args, workspaces, primaryRoot, processes, workspaceScheduler, commandScheduler, processScheduler, AbortSignal.any([lifecycle.signal, extra.signal]), pathGrants, networkAllowFromMeta(request.params._meta), transferAllowedFromMeta(request.params._meta), vault, timing, records, audit);
      const result = vault ? hideSecrets(dispatched, vault.secrets) : dispatched;
      if (result instanceof ImageResult) {
        return { content: [{ type: "image" as const, data: result.data, mimeType: result.mimeType }, { type: "text" as const, text: JSON.stringify(result.meta) }] };
      }
      return { content: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result) }] };
    } catch (error) {
      try { options.onToolError?.(extra.requestId, name, error); } catch { /* Diagnostics cannot change tool results. */ }
      const message = error instanceof Error ? error.message : "Local tool failed.";
      return { isError: true, content: [{ type: "text" as const, text: vault ? hideSecrets(message, vault.secrets) : message }] };
    } finally {
      if (Object.keys(timing).length > 0 || audit.sandboxed !== undefined) { try { options.onCommandTiming?.(extra.requestId, name, timing, audit); } catch { /* Diagnostics cannot change tool results. */ } }
      finish?.();
      complete?.();
      activeCalls.delete(active);
    }
  });

  return server;
}

/** Make `workspaces` match the registry: open added roots, drop removed ones, and return the effective primary root. */
async function syncWorkspaces(workspaces: Map<string, Workspace>, launchRoot: string): Promise<string> {
  const state = await readWorkspaceState(launchRoot);
  const roots = new Set(state.workspaces);
  for (const root of [...workspaces.keys()]) if (!roots.has(root)) workspaces.delete(root);
  for (const root of state.workspaces) {
    if (workspaces.has(root)) continue;
    // A root that vanished from disk must not break calls to the other workspaces.
    try { workspaces.set(root, await Workspace.open(root)); } catch { /* skipped until it is valid again */ }
  }
  // Primary first, so listings show it first.
  const ordered = state.workspaces.filter((root) => workspaces.has(root)).map((root) => [root, workspaces.get(root)!] as const);
  workspaces.clear();
  for (const [root, workspace] of ordered) workspaces.set(root, workspace);
  return state.primary;
}

/** Relay-made call that changes workspaces after the owner confirmed it on the web; never listed, and the relay strips this meta from client calls. */
export const WORKSPACE_MANAGE_TOOL = "workspace_manage";
export const WORKSPACE_CHANGE_META_KEY = "frely/workspace-change";

async function manageWorkspaces(args: Record<string, unknown>, meta: unknown, launchRoot: string): Promise<unknown> {
  const op = textArg(args, "action") as WorkspaceOperation;
  if (op !== "add" && op !== "remove" && op !== "primary") throw new Error("action must be one of add, remove, primary.");
  const path = textArg(args, "path");
  const expectedRev = args.expectedRev;
  if (typeof expectedRev !== "number" || !Number.isSafeInteger(expectedRev) || expectedRev < 0) throw new Error("expectedRev is required.");
  // The approval the owner gave on the web, bound to exactly this operation, path and configuration version.
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[WORKSPACE_CHANGE_META_KEY] as Record<string, unknown> | undefined : undefined;
  if (!proof || typeof proof.approvalId !== "string" || !proof.approvalId || proof.action !== op || proof.path !== path || proof.expectedRev !== expectedRev) {
    throw new Error("This workspace change was not approved. Confirm it on the Frely web page for this device.");
  }
  try { return await changeWorkspaces(op, path, launchRoot, expectedRev); }
  catch (error) { if (error instanceof WorkspaceConflictError) throw new Error(`workspace_config_changed: ${error.message}`); throw error; }
}

export async function startStdioMcp(workspaceInput: string, options: McpRuntimeOptions = {}): Promise<void> {
  const server = await createMcpServer(workspaceInput, options);
  await server.connect(new StdioServerTransport());
}

async function dispatch(
  name: string,
  args: Record<string, unknown>,
  workspaces: Map<string, unknown>,
  primaryRoot: string,
  processes: ProcessManager,
  workspaceScheduler: FairRwScheduler,
  commandScheduler: FairRwScheduler,
  processScheduler: FairRwScheduler,
  signal: AbortSignal,
  pathGrants: readonly string[] = [],
  networkAllow: readonly string[] = [],
  transferAllowed = false,
  vault?: VaultEnv,
  timing: CommandTiming = {},
  records?: CommandRecordStore,
  audit: CommandAudit = { grants: [...pathGrants] },
): Promise<unknown> {
  const guarded = <T>(work: () => Promise<T>) => async () => { signal.throwIfAborted(); return work(); };
  // Directories the owner approved on the web (`path:` grants) act as workspaces for this call only; nothing is stored here.
  let grantedWorkspaces: Map<string, Workspace> | undefined;
  const grantedFor = async () => grantedWorkspaces ??= await grantWorkspaces(pathGrants);
  let granted: ReadonlyMap<string, Workspace> = new Map();
  const routed = async <T>(route: () => T): Promise<T> => {
    granted = pathGrants.some((grant) => grant.startsWith("path:")) ? await grantedFor() : new Map();
    try { return route(); } catch (error) {
      if (error instanceof OutsideWorkspaceError) throw new Error(await outsideMessage(error.input));
      throw error;
    }
  };
  const read = <T>(work: () => Promise<T>) => workspaceScheduler.read(guarded(work), signal);
  // A file write waits for an exclusive command, and an exclusive command waits for it, without taking one of the command places.
  const write = <T>(work: () => Promise<T>) => commandScheduler.shared(() => workspaceScheduler.write(guarded(work), signal), signal);
  const processRead = <T>(work: () => Promise<T>) => processScheduler.read(guarded(work), signal);

  // Special case: workspace_info returns {root, workspaces} for all workspaces
  if (name === "workspace_info") {
    return read(async () => ({
      root: primaryRoot,
      workspaces: Array.from(workspaces.keys()),
      rev: (await readWorkspaceState(primaryRoot)).rev,
    }));
  }

  // Merged tools route to the former per-action tools, which still answer under their old names.
  const merged = ({
    read: { list: "list_directory", read: "read_file", search: "search_files", find: "find_files", roots: "workspace_info" },
    process: { run: "run_command", start: "start_process", list: "list_processes", read: "read_process", write: "write_process", stop: "stop_process", status: "process_status", plan: "run_plan" },
  } as Record<string, Record<string, string>>)[name];
  if (merged) {
    const action = textArg(args, "action");
    const mapped = Object.hasOwn(merged, action) ? merged[action] : undefined;
    if (!mapped) throw new Error(`action must be one of ${Object.keys(merged).join(", ")}.`);
    const routed = mapped === "find_files" ? { ...args, pattern: args.query } : args;
    return dispatch(mapped, routed, workspaces, primaryRoot, processes, workspaceScheduler, commandScheduler, processScheduler, signal, pathGrants, networkAllow, transferAllowed, vault, timing, records, audit);
  }
  if (name === "edit_file") {
    if ([args.content, args.contentBase64, args.edits].filter((value) => value !== undefined).length !== 1) throw new Error("Pass exactly one of content, contentBase64 or edits.");
    return dispatch(args.edits === undefined ? "write_file" : "apply_patch", args, workspaces, primaryRoot, processes, workspaceScheduler, commandScheduler, processScheduler, signal, pathGrants, networkAllow, transferAllowed, vault, timing, records, audit);
  }

  // Process-management tools address a process id, not a path: no workspace routing.
  if (name === "list_processes") return processRead(async () => processes.list());
  if (name === "process_status") return processRead(async () => recordStatus(records, processes, args));
  if (name === "read_process") return processRead(async () => processes.read(textArg(args, "processId"), intArg(args, "stdoutCursor", 0, 0, Number.MAX_SAFE_INTEGER), intArg(args, "stderrCursor", 0, 0, Number.MAX_SAFE_INTEGER)));
  if (name === "write_process") return processRead(() => processes.write(textArg(args, "processId"), textArg(args, "input")));
  if (name === "stop_process") return processRead(() => processes.stop(textArg(args, "processId")));

  // Hidden from tools/list: only the relay's transfer tool calls these, and it marks them in `_meta`.
  if (TRANSFER_TOOLS.has(name)) {
    if (!transferAllowed) throw new Error(`Unknown tool: ${name}`);
    const resolvedPath = await routed(() => resolveWorkspace(workspaces as Map<string, Workspace>, textArg(args, "path"), granted));
    const transferWorkspace = resolvedPath.workspace.withGrants(pathGrants);
    if (name === "transfer_check") return read(() => transferCheck(transferWorkspace, resolvedPath.relativeInput, boolArg(args, "overwrite", false)));
    if (name === "transfer_prepare") return read(() => transferPrepare(transferWorkspace, resolvedPath.relativeInput));
    // The link is chosen by the Relay, so connect() in transfer.ts accepts only Frely's object-store hosts; that allowlist closes plan gap G4.
    const headers = args.headers ?? {};
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw new Error("headers must be an object.");
    const target: TransferTarget = { url: textArg(args, "url"), headers: headers as Record<string, string> };
    const expected = { bytes: intArg(args, "bytes", 0, 1, 104857600), sha256: textArg(args, "sha256") };
    if (!/^[0-9a-f]{64}$/u.test(expected.sha256)) throw new Error("sha256 must be 64 hex characters.");
    if (name === "transfer_upload") return read(() => transferUpload(transferWorkspace, resolvedPath.relativeInput, target, expected, signal));
    return write(() => transferDownload(transferWorkspace, resolvedPath.relativeInput, target, expected, boolArg(args, "overwrite", false), signal));
  }

  // Network access is not a workspace operation: no path routing, no workspace locks.
  if (name === "web_fetch") {
    const headers = args.headers ?? {};
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw new Error("headers must be an object.");
    const method = optionalTextArg(args, "method");
    return webFetch({
      url: textArg(args, "url"),
      ...(method ? { method: method as "GET" | "HEAD" } : {}),
      headers: headers as Record<string, string>,
      maxBytes: intArg(args, "maxBytes", 262144, 1, 1048576),
      timeoutMs: intArg(args, "timeoutMs", 30000, 100, 120000),
    }, { signal, allow: networkAllow });
  }

  // For all other tools, resolve the workspace based on the input path/cwd
  const resolved = await routed(() => resolveWorkspace(
    workspaces as Map<string, Workspace>,
    name === "run_command" || name === "start_process" || name === "run_plan" ? textArg(args, "cwd", ".") : (name === "move_path" ? textArg(args, "from", ".") : textArg(args, "path", ".")),
    granted,
  ));
  const workspace = resolved.workspace.withGrants(pathGrants), relativeInput = resolved.relativeInput;

  if (name === "list_directory") {
    return read(async () => {
      const info = await workspace.statPath(relativeInput);
      return info.type === "directory" && !boolArg(args, "stat", false) ? workspace.listDirectory(relativeInput) : info;
    });
  }
  if (name === "stat_path") return read(() => workspace.statPath(relativeInput));
  if (name === "find_files") return read(() => workspace.findFiles(relativeInput, textArg(args, "pattern"), intArg(args, "maxResults", 100, 1, 1000)));
  if (name === "search_files" && args.mode === "name") return read(() => workspace.findFiles(relativeInput, textArg(args, "query"), intArg(args, "maxResults", 100, 1, 1000)));
  if (name === "search_files") return read(() => workspace.searchFiles(relativeInput, textArg(args, "query"), { regex: boolArg(args, "regex", false), caseSensitive: boolArg(args, "caseSensitive", false), maxResults: intArg(args, "maxResults", 100, 1, 500), contextLines: intArg(args, "contextLines", 0, 0, 10) }));
  if (name === "read_file" && (args.startLine !== undefined || args.endLine !== undefined)) return read(() => workspace.readFileLines(relativeInput, intArg(args, "startLine", 1, 1, Number.MAX_SAFE_INTEGER), optionalIntArg(args, "endLine", 1, Number.MAX_SAFE_INTEGER)));
  if (name === "read_file" && args.encoding !== undefined && args.encoding !== "utf8") {
    if (args.encoding !== "base64" && args.encoding !== "image") throw new Error("encoding must be one of utf8, base64, image.");
    return read(async () => {
      const file = await workspace.readFileBytes(relativeInput).catch((error: unknown) => {
        if (error instanceof Error && /exceeds 1 MiB/u.test(error.message)) throw new Error(`${error.message} Do not send it through the model: run \`frely file put <file>\` to share it as a link (https://frely.cloud/f/<code>) and give the user that link.`);
        throw error;
      });
      const meta = { path: file.path, bytes: file.bytes, mimeType: file.mimeType, sha256: createHash("sha256").update(file.data).digest("hex") };
      const base64 = file.data.toString("base64");
      if (args.encoding === "image") {
        if (!file.mimeType.startsWith("image/")) throw new Error("Not a png, jpeg, gif or webp image; read it with encoding=base64.");
        return new ImageResult(meta, base64, file.mimeType);
      }
      return { ...meta, encoding: "base64", content: base64 };
    });
  }
  if (name === "read_file") return read(() => workspace.readFile(relativeInput));
  if (name === "read_file_lines") return read(() => workspace.readFileLines(relativeInput, intArg(args, "startLine", 1, 1, Number.MAX_SAFE_INTEGER), optionalIntArg(args, "endLine", 1, Number.MAX_SAFE_INTEGER)));
  if (name === "write_file" && boolArg(args, "directory", false)) return write(() => workspace.createDirectory(relativeInput));
  if (name === "write_file" && args.contentBase64 !== undefined) {
    const encoded = textArg(args, "contentBase64");
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) throw new Error("contentBase64 is not valid base64.");
    const data = Buffer.from(encoded, "base64");
    return write(() => workspace.writeFile(relativeInput, data, boolArg(args, "overwrite", false)));
  }
  if (name === "write_file") return write(() => workspace.writeFile(relativeInput, textArg(args, "content"), boolArg(args, "overwrite", false)));
  if (name === "apply_patch") return write(() => workspace.applyPatch(relativeInput, arrayArg(args, "edits", 1, 100), optionalTextArg(args, "expectedSha256")));
  if (name === "create_directory") return write(() => workspace.createDirectory(relativeInput));
  if (name === "delete_path") return write(() => workspace.deletePath(relativeInput, boolArg(args, "recursive", false)));
  if (name === "move_path") {
    const pair = await routed(() => resolveWorkspacePair(workspaces as Map<string, Workspace>, textArg(args, "from", "."), textArg(args, "to"), granted));
    return write(() => pair.workspace.withGrants(pathGrants).movePath(pair.relativeFrom, pair.relativeTo, boolArg(args, "overwrite", false)));
  }
  if (name === "run_command") {
    const command = textArg(args, "command");
    // Decided now so a queue timeout, which never reaches runCommand, still logs the mode it would have run in.
    audit.sandboxed = commandRunsSandboxed(command, pathGrants);
    const timeoutMs = intArg(args, "timeoutMs", 30000, 100, 120000);
    const execute = () => {
      let started = false;
      const entered = performance.now();
      const work = () => { started = true; timing.queueMs = Math.round(performance.now() - entered); return workspace.runCommand(command, relativeInput, timeoutMs, signal, pathGrants, vault?.env, timing, audit); };
      // Waiting for a free slot counts against the same timeout: otherwise queue time plus run time outlasts the relay's wait,
      // the call is cancelled with no answer, and the client retries into a longer queue.
      const queueLimit = AbortSignal.timeout(timeoutMs);
      const queued = AbortSignal.any([signal, queueLimit]);
      const run = concurrencyArg(args) === "exclusive" ? commandScheduler.write(guarded(work), queued) : commandScheduler.read(guarded(work), queued);
      return run.catch((error: unknown) => {
        // A command that never got a slot still reports how long it waited.
        if (!started) timing.queueMs = Math.round(performance.now() - entered);
        if (!started && queueLimit.aborted && !signal.aborted) throw new Error(`The device is busy: the command waited ${timeoutMs} ms for other commands to finish and did not start. Try again, or use process start for long commands.`);
        throw error;
      });
    };
    const key = idempotencyKeyArg(args);
    if (key === undefined || !records) return execute();
    const cwdArg = textArg(args, "cwd", ".");
    return runOnce(records, { key, fingerprint: commandFingerprint(["run", command, cwdArg, optionalTextArg(args, "vaultItem") ?? null]), command, cwd: cwdArg }, execute, signal, vault?.secrets);
  }
  if (name === "run_plan") {
    if (args.vaultItem !== undefined) throw new Error("plan does not take vaultItem: run the step with action=run.");
    if (args.idempotencyKey !== undefined) throw new Error("plan does not take idempotencyKey: use run or start for a command that must not run twice.");
    const steps = parsePlanSteps(args.steps);
    audit.sandboxed = steps.every((step) => commandRunsSandboxed(step.command, pathGrants));
    const onFailure = parsePlanOnFailure(args.onFailure);
    const budgetMs = intArg(args, "planTimeoutMs", PLAN_DEFAULT_BUDGET_MS, 1000, 120000);
    let started = false;
    const entered = performance.now();
    const work = () => {
      started = true;
      timing.queueMs = Math.round(performance.now() - entered);
      return runPlan(steps, { onFailure, budgetMs: budgetMs - timing.queueMs, signal, runStep: (command, timeoutMs) => workspace.runCommand(command, relativeInput, timeoutMs, signal, pathGrants, vault?.env, undefined, audit) });
    };
    // Waiting for a place counts against the plan's own time, as it does for a single command.
    const queueLimit = AbortSignal.timeout(budgetMs);
    const queued = AbortSignal.any([signal, queueLimit]);
    const run = concurrencyArg(args) === "exclusive" ? commandScheduler.write(guarded(work), queued) : commandScheduler.read(guarded(work), queued);
    return run.catch((error: unknown) => {
      if (!started) timing.queueMs = Math.round(performance.now() - entered);
      if (!started && queueLimit.aborted && !signal.aborted) throw new Error(`The device is busy: the plan waited ${budgetMs} ms for other commands to finish and did not start. Try again, or use process start for long commands.`);
      throw error;
    });
  }
  if (name === "start_process") {
    const command = textArg(args, "command");
    audit.sandboxed = commandRunsSandboxed(command, pathGrants);
    const key = idempotencyKeyArg(args);
    const cwdArg = textArg(args, "cwd", ".");
    // Starting a process waits for an exclusive command like any other command does, without taking one of the command places.
    return commandScheduler.shared(() => processRead(async () => {
      const begun = records ? await records.begin({ kind: "start", ...(key === undefined ? {} : { key }), fingerprint: commandFingerprint(["start", command, cwdArg, optionalTextArg(args, "vaultItem") ?? null]), command, cwd: cwdArg }) : undefined;
      if (begun?.outcome === "conflict") throw new Error(KEY_CONFLICT);
      if (begun?.outcome === "existing") return replayStart(begun.record, processes);
      try {
        const cwdPath = await workspace.processCwd(relativeInput);
        signal.throwIfAborted();
        const started = await processes.start(command, cwdPath, { ...safeEnv(), ...vault?.env }, workspace.root, pathGrants, vault?.secrets, audit);
        if (begun) records!.attachProcess(begun.record.id, started.id);
        return started;
      } catch (error) {
        if (begun) records!.finish(begun.record.id, { state: "aborted", reason: errorText(error, vault?.secrets) });
        throw error;
      }
    }), signal);
  }
  throw new Error(`Unknown tool: ${name}`);
}

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const KEY_CONFLICT = "This idempotencyKey was already used for a different command. Use a new key for a different command.";

function idempotencyKeyArg(args: Record<string, unknown>): string | undefined {
  const key = optionalTextArg(args, "idempotencyKey");
  if (key === undefined) return undefined;
  if (!KEY_PATTERN.test(key)) throw new Error("idempotencyKey must be 1-128 characters of letters, digits and . _ : -");
  return key;
}

const errorText = (error: unknown, secrets?: readonly string[]): string => {
  const text = error instanceof Error ? error.message : "Local tool failed.";
  return secrets?.length ? hideSecrets(text, secrets) : text;
};

/** Runs a command once per idempotency key: a repeat gets the stored result, or waits for the run that is still going. */
async function runOnce(
  records: CommandRecordStore,
  claim: { key: string; fingerprint: string; command: string; cwd: string },
  execute: () => Promise<unknown>,
  signal: AbortSignal,
  secrets?: readonly string[],
): Promise<unknown> {
  const begun = await records.begin({ kind: "run", ...claim });
  if (begun.outcome === "conflict") throw new Error(KEY_CONFLICT);
  if (begun.outcome === "existing") return replayRun(begun.record.state === "running" ? await records.waitFor(begun.record.id, signal) : begun.record);
  const mask = (text: unknown) => typeof text === "string" ? (secrets?.length ? hideSecrets(text, secrets) : text) : undefined;
  try {
    const value = await execute() as { stdout?: unknown; stderr?: unknown };
    const stdout = mask(value?.stdout);
    const stderr = mask(value?.stderr);
    records.finish(begun.record.id, { state: "succeeded", exitCode: 0, ...(stdout === undefined ? {} : { stdout }), ...(stderr === undefined ? {} : { stderr }) });
    return value;
  } catch (error) {
    if (error instanceof CommandFailedError && typeof error.exitCode === "number") {
      records.finish(begun.record.id, { state: "failed", exitCode: error.exitCode, stdout: mask(error.stdout) ?? "", stderr: mask(error.stderr) ?? "", message: errorText(error, secrets) });
    } else {
      records.finish(begun.record.id, { state: "aborted", reason: errorText(error, secrets) });
    }
    throw error;
  }
}

function replayRun(record: CommandRecord): unknown {
  if (record.state === "succeeded") return { stdout: record.stdout ?? "", stderr: record.stderr ?? "", idempotentReplay: true, ...(record.truncated ? { outputTruncated: true } : {}) };
  if (record.state === "failed") throw new Error(`${record.message ?? `MCP command exited with status ${record.exitCode ?? "unknown"}.`}\n(Stored result of the earlier call with this idempotencyKey; the command was not run again.)`);
  if (record.state === "interrupted") throw new Error("This idempotencyKey belongs to a command that was cut off when the device service stopped, so it is unknown whether it finished. It is not run again on its own: check its effect, then send it with a new key to run it again.");
  throw new Error(`The earlier call with this idempotencyKey was stopped before it finished (${record.reason ?? "no reason recorded"}). Send it again to run it.`);
}

function replayStart(record: CommandRecord, processes: ProcessManager): unknown {
  const live = record.processId ? processes.get(record.processId) : undefined;
  if (live) return { ...live, recordId: record.id, idempotentReplay: true };
  return { ...recordSummary(record, processes), idempotentReplay: true };
}

const tail = (text: string | undefined, chars = 4000) => text === undefined ? undefined : text.length > chars ? text.slice(-chars) : text;

function recordSummary(record: CommandRecord, processes: ProcessManager) {
  const process = record.processId ? processes.get(record.processId) : undefined;
  return {
    id: record.id, kind: record.kind, ...(record.key === undefined ? {} : { key: record.key }), command: record.command, cwd: record.cwd, state: record.state,
    startedAt: record.startedAt, ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }), ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    ...(record.signal ? { signal: record.signal } : {}), ...(record.processId === undefined ? {} : { processId: record.processId }), ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.stdout === undefined ? {} : { stdoutTail: tail(record.stdout) }), ...(record.stderr === undefined ? {} : { stderrTail: tail(record.stderr) }),
    ...(process ? { process } : {}),
  };
}

/** process action=status: one record by idempotencyKey or processId, or the recent ones. */
function recordStatus(records: CommandRecordStore | undefined, processes: ProcessManager, args: Record<string, unknown>): unknown {
  if (!records) throw new Error("This session keeps no command records.");
  const key = optionalTextArg(args, "idempotencyKey");
  const processId = optionalTextArg(args, "processId");
  if (key === undefined && processId === undefined) return { records: records.list(50).map((record) => recordSummary(record, processes)) };
  const record = records.find({ ...(key === undefined ? {} : { key }), ...(processId === undefined ? {} : { processId }) });
  if (!record) throw new Error("No record for that idempotencyKey or processId. Records are kept for 24 hours.");
  return recordSummary(record, processes);
}

function exitPatch(exit: ProcessExit) {
  const stopped = exit.stopped;
  return {
    state: stopped ? "aborted" as const : exit.exitCode === 0 ? "succeeded" as const : "failed" as const,
    exitCode: exit.exitCode, signal: exit.signal, stdout: exit.stdout, stderr: exit.stderr,
    ...(stopped ? { reason: exit.closing ? "The session closed, which stops its processes." : exit.signal ? `Stopped by ${exit.signal}.` : "Stopped." } : {}),
  };
}

/** One workspace per existing `path:` directory the owner approved for this call, with those grants applied so credential folders stay protected. */
async function grantWorkspaces(pathGrants: readonly string[]): Promise<Map<string, Workspace>> {
  const result = new Map<string, Workspace>();
  for (const grant of pathGrants) {
    const dir = grant.startsWith("path:") ? customWritePath(grant) : undefined;
    if (!dir) continue;
    try {
      const workspace = (await Workspace.open(dir)).withGrants(pathGrants);
      result.set(workspace.root, workspace);
    } catch { /* A missing or non-directory grant is skipped. */ }
  }
  return result;
}

/** The error for a path no workspace or approved directory contains, naming the `path:` resource to ask the owner for. */
async function outsideMessage(input: string): Promise<string> {
  const stat = await lstat(input).catch(() => undefined);
  const dir = stat?.isDirectory() ? input : dirname(input);
  const home = homedir();
  // `path:` resources spell paths with forward slashes, also on Windows (`D:/work`).
  const shown = dir === home ? "~" : dir.startsWith(home + sep) ? `~/${dir.slice(home.length + 1).split(sep).join("/")}` : dir.split(sep).join("/");
  return `${input} is outside the workspace. To work there, call request_permission with resource "path:${shown}" and tool "files" (the owner approves on the web), then repeat this call.`;
}

function tool(name: string, description: string, properties: Record<string, unknown>, flags: ToolFlags) {
  return {
    name,
    description,
    inputSchema: { type: "object", additionalProperties: false, properties },
    annotations: {
      readOnlyHint: flags.readOnly,
      destructiveHint: flags.destructive,
      openWorldHint: flags.openWorld,
      idempotentHint: flags.idempotent ?? flags.readOnly,
    },
  };
}

function stringSchema(description: string, defaultValue?: string) { return { type: "string", description, ...(defaultValue === undefined ? {} : { default: defaultValue }) }; }
function intSchema(defaultValue: number, minimum: number, maximum: number) { return { type: "integer", minimum, maximum, default: defaultValue }; }
function boolSchema(defaultValue: boolean) { return { type: "boolean", default: defaultValue }; }
function textArg(args: Record<string, unknown>, name: string, fallback?: string): string { const value = args[name] ?? fallback; if (typeof value !== "string") throw new Error(`${name} must be a string.`); return value; }
function optionalTextArg(args: Record<string, unknown>, name: string): string | undefined { const value = args[name]; if (value === undefined) return undefined; if (typeof value !== "string") throw new Error(`${name} must be a string.`); return value; }
function intArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number { const value = args[name] ?? fallback; if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${name} is invalid.`); return Number(value); }
function optionalIntArg(args: Record<string, unknown>, name: string, min: number, max: number): number | undefined { const value = args[name]; if (value === undefined) return undefined; if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${name} is invalid.`); return Number(value); }
function boolArg(args: Record<string, unknown>, name: string, fallback: boolean): boolean { const value = args[name] ?? fallback; if (typeof value !== "boolean") throw new Error(`${name} must be a boolean.`); return value; }
function arrayArg(args: Record<string, unknown>, name: string, min: number, max: number): unknown[] { const value = args[name]; if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`${name} must contain ${min}-${max} entries.`); return value; }
function concurrencyArg(args: Record<string, unknown>): "parallel" | "exclusive" { const value = args.concurrency ?? "parallel"; if (value !== "parallel" && value !== "exclusive") throw new Error("concurrency must be parallel or exclusive."); return value; }
