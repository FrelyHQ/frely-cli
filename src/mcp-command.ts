import { approvalCodeOfLink, formatApprovalCode } from "./approval-code.js";
import { ensureDefaultWorkspace } from "./default-workspace.js";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { attachDeviceCodeMcp, isReauthorizationRequired, LOGIN_REFRESH_UNAVAILABLE, loginDevice, registerPrefilledDevicePairing, requireLogin } from "./auth.js";
import { clearMcpAuthorization, discardForeignMcpAuthorization, generateMcpKey, isLoginFailure, isStaleAuthorizationError, inspectMcpMetadata, inspectMcpMetadataOrQuarantine, MCP_DEFAULT_DAYS, parseMcpDays, requireLocalMcpAuthorization, requireMcpAuthorization, setupMcpAuthorization, takeDeviceCodeMcpPreapproval, type McpAuthorization, type McpMetadata, type McpPreset } from "./mcp-authorization.js";
import { installMcpService, serviceLogPath, serviceStatus, startMcpService } from "./service.js";
import { resetDeviceRegistration } from "./device/control.js";
import { classifyConnection, connectionStatusPath, type ConnectionHealth, type ConnectionStatus } from "./device/connection-status.js";

/**
 * The controlled-side group is `frely link`: whether this computer accepts remote control, whatever the channel (an MCP client, `frely device run`
 * from another computer, a hosted Agent). It has one switch, `link on` / `link off`, plus `link status`; a bare `frely link` prints the usage.
 * `link on` is the idempotent enable/start/print-URL action. The internal `frely mcp …` commands are not in help: `mcp serve` and `mcp stdio`
 * are what installed services and local MCP clients launch, `mcp service stop|start` is what update scripts run around an update, and
 * `mcp service adopt` is what the installers run so an existing background service runs the copy just installed.
 */
export function normalizeLinkArgs(input: readonly string[]): string[] {
  const args = [...input];
  if (args[0] === "mcp") {
    if (args[1] === "service" && args.length === 3 && (args[2] === "start" || args[2] === "stop" || args[2] === "adopt")) return args;
    if (args[1] !== "serve" && args[1] !== "stdio") throw new Error("Unknown command. Controlled-side commands are under frely link; run frely link --help.");
    return checkOptions(args, args[1]);
  }
  if (args[0] !== "link") return args;
  // Not about remote control itself: their own commands parse their arguments.
  if (args[1] === "computer" || args[1] === "desktop" || args[1] === "proxy" || args[1] === "tunnel") return args;
  if (args[1] === "--help" || args[1] === "-h" || args[1] === "help") return ["link", "help"];
  if (!args[1]) return ["link", "help"];
  if (!["workspace", "local", "on", "off", "status"].includes(args[1])) throw new Error("Unknown link command. Run frely link --help.");
  const action = args[1]!;
  if (action === "off") {
    if (args.length > 2) throw new Error("Unsupported link option. Run frely link --help.");
    return args;
  }
  if (action === "workspace") {
    // A bare `link workspace` has no action of its own; the CLI prints its subcommands.
    const subaction = args[2];
    if (subaction === undefined) return args;
    if (subaction === "list") {
      if (args.length > 4 || (args[3] !== undefined && args[3] !== "--json")) throw new Error("Unsupported workspace list option. Run frely link workspace.");
      return args;
    }
    if (subaction !== "add" && subaction !== "remove") throw new Error("Unknown workspace command. Run frely link workspace.");
    // `add <path> --primary|-p` also makes the folder the primary workspace; a bare `add` means the current directory.
    const flags = args.slice(3).filter((arg) => arg.startsWith("-"));
    const paths = args.slice(3).filter((arg) => !arg.startsWith("-"));
    const primary = flags.includes("--primary") || flags.includes("-p");
    if (flags.some((flag) => flag !== "--primary" && flag !== "-p") || (primary && subaction !== "add") || flags.length > 1) throw new Error(`Unsupported workspace ${subaction} option. Run frely link workspace.`);
    if (paths.length > 1) throw new Error(`Unsupported workspace ${subaction} option. Run frely link workspace.`);
    if (subaction === "remove" && paths.length === 0) throw new Error("frely link workspace remove requires a path argument.");
    return [...args.slice(0, 3), paths[0] ?? ".", ...(primary ? ["--primary"] : [])];
  }
  if (action === "local") {
    // Arguments after `--` belong to the local server's own command line and are not validated here.
    const subaction = args[2];
    if (subaction === undefined) return args;
    if (subaction === "list") {
      if (args.length > 4 || (args[3] !== undefined && args[3] !== "--json")) throw new Error("Unsupported local list option. Run frely link local.");
      return args;
    }
    if (subaction !== "add" && subaction !== "remove") throw new Error("Unknown local MCP command. Run frely link local.");
    if (!args[3]) throw new Error(`frely link local ${subaction} requires a name argument.`);
    return args;
  }
  return checkOptions(args, action);
}

const valueOptions: Record<string, readonly string[]> = {
  on: ["--workspace", "--days"],
  serve: ["--workspace", "--service-config-home", "--service-credential-store"],
  stdio: ["--workspace"],
};
const flagOptions: Record<string, readonly string[]> = {
  on: ["--json", "--no-browser"],
  status: ["--json"],
  serve: ["--provider-only", "--standby"],
};

function checkOptions(args: string[], action: string): string[] {
  const seen = new Set<string>();
  for (let i = 2; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) throw new Error("Duplicate option. Run frely link --help.");
    seen.add(arg);
    if ((valueOptions[action] ?? []).includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error("An option is missing its value. Run frely link --help.");
    } else if (!(flagOptions[action] ?? []).includes(arg)) {
      throw new Error("Unsupported option. Run frely link --help.");
    }
  }
  return args;
}

export function grantInactive(metadata: McpMetadata, now = Date.now()): boolean {
  const expiresAt = metadata.grant.expiresAt ? Date.parse(metadata.grant.expiresAt) : NaN;
  return metadata.grant.status !== "active" || !Number.isFinite(expiresAt) || expiresAt <= now;
}

type McpSetupInput = { workspace?: string; days?: string; notify: (message: string) => void; preset?: McpPreset };

async function checkWorkspace(metadata: McpMetadata | null, workspace: string | undefined): Promise<void> {
  if (!metadata || workspace === undefined) return;
  const requested = await realpath(resolve(workspace));
  if (requested !== metadata.grant.workspace) {
    throw new Error(`Device MCP is already enabled for ${metadata.grant.workspace}. Add another directory with frely link workspace add <path>, or change the primary workspace with frely link workspace add <path> --primary.`);
  }
}

/**
 * First-time setup or renewal: browser approval, then install and start the background service.
 * All prompts go through `notify` so stdout can carry only the URL or JSON.
 */
export async function setupMcp(
  metadata: McpMetadata | null,
  input: McpSetupInput,
  installService: typeof installMcpService = installMcpService,
): Promise<McpAuthorization> {
  const workspace = metadata?.grant.workspace ?? input.workspace ?? await ensureDefaultWorkspace();
  input.notify(metadata ? `Renewing device MCP authorization for ${workspace}\n` : `Enabling device MCP for ${workspace}\n`);
  const authorization = await setupMcpAuthorization(workspace, input.days, Boolean(metadata), ({ verificationUri, keyThumbprint, days }) => {
    input.notify(`Device MCP execution authorization: ${days} days\nMCP key: ${keyThumbprint}\nApprove: ${verificationUri}\n${approvalCodeOfLink(verificationUri) ? `Code: ${approvalCodeOfLink(verificationUri)}\n` : ""}`);
  }, input.preset);
  const service = await installService(authorization.grant.workspace);
  input.notify(`Background service: ${service.active ? "running" : "installed"}\n`);
  return authorization;
}

/** The account login could not be checked, but that credential is separate from the device MCP authorization. */
function accountLoginUnavailable(error: unknown): boolean {
  return isLoginFailure(error) || (error instanceof Error && error.message === LOGIN_REFRESH_UNAVAILABLE);
}

function accountLoginWarning(error: unknown): string {
  return isReauthorizationRequired(error)
    ? "Warning: this computer's Frely login can no longer be renewed (reauthorization_required). Device MCP keeps working on its own authorization; run `frely login` to use account commands here again.\n"
    : "Warning: this computer's Frely login could not be checked right now. Device MCP keeps working on its own authorization; run `frely login` if account commands fail.\n";
}

/**
 * Checks the saved authorization with Frely. When Frely no longer knows it (the device was removed or the grant revoked on the web, or the
 * server was reset), the saved copy is useless: clear it and the device registration and return null so the caller sets up again, instead of
 * failing with "MCP authorization not found" on every run.
 */
async function requireOrDiscardStale(metadata: McpMetadata, input: McpSetupInput): Promise<McpAuthorization | null> {
  try { return await requireMcpAuthorization(); }
  catch (error) {
    if (accountLoginUnavailable(error)) {
      // Start/keep the service on the still-valid device authorization; only warn about the account login.
      input.notify(accountLoginWarning(error));
      return requireLocalMcpAuthorization();
    }
    if (!isStaleAuthorizationError(error)) throw error;
    await clearMcpAuthorization(metadata);
    await resetDeviceRegistration();
    input.notify("Frely no longer has this computer's saved MCP authorization. Cleared it; setting up again.\n");
    return null;
  }
}

/**
 * Set up an unconfigured device, renew an expired grant (or when `--days` is given),
 * and otherwise return the existing authorization unchanged.
 */
export async function ensureMcpAuthorization(
  input: McpSetupInput,
  installService: typeof installMcpService = installMcpService,
): Promise<McpAuthorization> {
  const metadata = await discardForeignMcpAuthorization(await inspectMcpMetadataOrQuarantine(input.notify), input.notify);
  await checkWorkspace(metadata, input.workspace);
  if (metadata && !grantInactive(metadata) && input.days === undefined) {
    const current = await requireOrDiscardStale(metadata, input);
    if (current) return current;
    return setupMcp(null, { ...input, workspace: input.workspace ?? metadata.grant.workspace }, installService);
  }
  return setupMcp(metadata, input, installService);
}

export interface RunningConnection { health: ConnectionHealth; heartbeatAgeMs?: number; pid?: number; }
export interface McpStartDeps {
  installService: typeof installMcpService;
  startService: typeof startMcpService;
  serviceStatus: typeof serviceStatus;
  /** True when the running service is connected but no longer runs remote commands (its session closed, for example after the login expired). */
  serviceStalled?: () => Promise<boolean>;
  /**
   * The running service's relay verdict for this authorization, or null when unreadable.
   * Present in the default deps so `link on` verifies the connection instead of trusting
   * "process running"; absent only in tests that inject their own service doubles.
   */
  connectionHealth?: (authorizationId: string) => Promise<RunningConnection | null>;
  /** Asks the running service to skip its reconnect delay once (SIGUSR2). */
  requestReconnect?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** Reads the service status record and classifies it; a live verdict needs this authorization serving. */
export async function runningConnectionHealth(authorizationId: string): Promise<RunningConnection | null> {
  try {
    const status = JSON.parse(await readFile(connectionStatusPath(), "utf8")) as ConnectionStatus;
    if (!status || typeof status.pid !== "number" || typeof status.state !== "string") return null;
    const classified = classifyConnection(status);
    // Connected transport under another authorization/workspace is not this link being on.
    if (classified.health === "live" && (status.mcpEnabled !== true || status.authorizationId !== authorizationId)) {
      return { health: "stale", ...(classified.heartbeatAgeMs !== undefined ? { heartbeatAgeMs: classified.heartbeatAgeMs } : {}), pid: status.pid };
    }
    return { ...classified, pid: status.pid };
  } catch { return null; }
}

function requestServiceReconnect(pid: number): boolean {
  if (process.platform === "win32") return false;
  try { process.kill(pid, "SIGUSR2"); return true; } catch { return false; }
}

const VERIFY_POLL_MS = 1_500;
const VERIFY_POLLS_AFTER_NUDGE = 10;
const VERIFY_POLLS_AFTER_RESTART = 14;

async function pollLive(deps: McpStartDeps, authorizationId: string, polls: number): Promise<RunningConnection | null> {
  let last: RunningConnection | null = null;
  for (let i = 0; i < polls; i++) {
    last = await deps.connectionHealth!(authorizationId).catch(() => null);
    if (last?.health === "live") return last;
    if (i + 1 < polls) await (deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(VERIFY_POLL_MS);
  }
  return last;
}

function healthText(connection: RunningConnection | null): string {
  if (!connection) return "unknown (no readable status record)";
  const age = connection.heartbeatAgeMs !== undefined ? `, last heartbeat ${Math.round(connection.heartbeatAgeMs / 1000)}s ago` : "";
  return `${connection.health}${age}`;
}

/** A bare transport timeout gives the user nothing to do; name the step that failed and the next action. */
export function actionableLinkError(error: unknown, step: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (!/timed out/iu.test(message) && !(error instanceof TypeError)) return error;
  return new Error(`Frely request timed out while ${step}. The background service was not restarted. Check this computer's network/proxy, then run \`frely link on\` again; \`frely doctor -v\` shows the connection state and last heartbeat.`);
}

/** Reads the running service's own status record; unreadable or absent means "not known to be stalled". */
export async function runningServiceStalled(): Promise<boolean> {
  try {
    const status = JSON.parse(await readFile(connectionStatusPath(), "utf8")) as { state?: unknown; mcpEnabled?: unknown; workspace?: unknown };
    return status.state === "connected" && status.mcpEnabled === false && typeof status.workspace === "string";
  } catch { return false; }
}

/**
 * `frely link on`: configure when unconfigured or expired (or when `--days` is given);
 * otherwise make sure the already-authorized service is running.
 */
export async function startMcp(
  input: McpSetupInput,
  deps: McpStartDeps = { installService: installMcpService, startService: startMcpService, serviceStatus, serviceStalled: runningServiceStalled,
    connectionHealth: runningConnectionHealth, requestReconnect: requestServiceReconnect },
): Promise<McpAuthorization> {
  const metadata = await discardForeignMcpAuthorization(await inspectMcpMetadataOrQuarantine(input.notify), input.notify);
  await checkWorkspace(metadata, input.workspace);
  if (!metadata || grantInactive(metadata) || input.days !== undefined) return setupMcp(metadata, input, deps.installService);
  const authorization = await requireOrDiscardStale(metadata, input)
    .catch((error: unknown) => { throw actionableLinkError(error, "verifying this computer's MCP authorization"); });
  if (!authorization) return setupMcp(null, { ...input, workspace: input.workspace ?? metadata.grant.workspace }, deps.installService);
  const status = await deps.serviceStatus();
  const verify = deps.connectionHealth !== undefined;
  const authorizationId = authorization.grant.id;
  if (status.active && await deps.serviceStalled?.()) {
    // The authorization was just verified, yet the service refuses remote commands: only a restart gives it a new session.
    const service = await deps.installService(authorization.grant.workspace);
    input.notify(`Background service: restarted (it had stopped running remote commands)${service.active ? "" : "; not active"}\n`);
    if (verify && service.active) await reportVerified(input, deps, authorizationId, "after restart");
  } else if (status.active) {
    if (!verify) { input.notify("Background service: already running\n"); return authorization; }
    // "Already running" is not "online": verify a recent relay heartbeat for this
    // authorization, force a reconnect when stale, and restart when that does not recover.
    const connection = await deps.connectionHealth!(authorizationId).catch(() => null);
    if (connection?.health === "live") {
      input.notify(`Background service: already running; relay connection verified (${healthText(connection)})\n`);
      return authorization;
    }
    input.notify(`Background service: running, but the relay connection is ${healthText(connection)} — asking it to reconnect now\n`);
    const pid = connection?.pid ?? status.pid;
    if (pid && (deps.requestReconnect ?? requestServiceReconnect)(pid)) {
      const after = await pollLive(deps, authorizationId, VERIFY_POLLS_AFTER_NUDGE);
      if (after?.health === "live") {
        input.notify(`Relay connection: verified online after reconnect (${healthText(after)})\n`);
        return authorization;
      }
      input.notify(`Relay connection: still ${healthText(after)} — restarting the background service\n`);
    } else {
      input.notify("Relay connection: could not signal the service — restarting the background service\n");
    }
    const service = await deps.installService(authorization.grant.workspace);
    input.notify(`Background service: restarted${service.active ? "" : "; not active"}\n`);
    if (service.active) await reportVerified(input, deps, authorizationId, "after restart");
    else input.notify(notConnectedNextStep());
  } else {
    const service = status.installed ? await deps.startService() : await deps.installService(authorization.grant.workspace);
    input.notify(`Background service: ${service.active ? "running" : "not active"}\n`);
    if (verify && service.active) await reportVerified(input, deps, authorizationId, "after start");
    else if (verify) input.notify(notConnectedNextStep());
  }
  return authorization;
}

function notConnectedNextStep(): string {
  return `Relay connection: NOT verified online. Next: run \`frely doctor -v\` (connection state + last heartbeat), check this computer's network/proxy, and read the service log at ${serviceLogPath()}; then run \`frely link on\` again.\n`;
}

async function reportVerified(input: McpSetupInput, deps: McpStartDeps, authorizationId: string, when: string): Promise<void> {
  const after = await pollLive(deps, authorizationId, VERIFY_POLLS_AFTER_RESTART);
  if (after?.health === "live") input.notify(`Relay connection: verified online ${when} (${healthText(after)})\n`);
  else input.notify(`Relay connection: still ${healthText(after)} ${when}. ${notConnectedNextStep()}`);
}

export interface McpStartLoginDeps {
  requireLogin: typeof requireLogin;
  loginDevice: typeof loginDevice;
  inspectMetadata?: typeof inspectMcpMetadata;
  registerPrefilledDevicePairing?: typeof registerPrefilledDevicePairing;
  /** One browser approval for sign-in and device MCP; absent in tests that do not cover it. */
  attachDeviceCodeMcp?: typeof attachDeviceCodeMcp;
  takeDeviceCodeMcpPreapproval?: typeof takeDeviceCodeMcpPreapproval;
}

type McpStartLoginInput = { pairingCode?: string; workspace?: string; days?: string; notify: (message: string) => void };

/**
 * Sign in for `frely link on` when needed. A prefilled pairing code still needs the approval
 * page. A valid login is kept when no new pairing was requested.
 */
export async function mcpStartLogin(
  input: McpStartLoginInput,
  deps: McpStartLoginDeps = { requireLogin, loginDevice, attachDeviceCodeMcp, takeDeviceCodeMcpPreapproval, registerPrefilledDevicePairing },
): Promise<{ workspace?: string; days?: string; preset?: McpPreset }> {
  const signedIn = await deps.requireLogin().then((auth) => auth.user, async (error: unknown) => {
    // A still-valid device MCP authorization is enough to start the service: an account login that
    // cannot be renewed (or checked) only warns here, it must not block `link on` before the service
    // starts. Renewing the grant (--days) or a pairing code still needs a working account login.
    if (!input.pairingCode && input.days === undefined) {
      const metadata = await (deps.inspectMetadata ?? inspectMcpMetadata)().catch(() => null);
      if (metadata && !grantInactive(metadata)) { input.notify(accountLoginWarning(error)); return "device-authorized" as const; }
    }
    if (!(error instanceof Error && /Run `frely login`/u.test(error.message))) throw actionableLinkError(error, "checking the saved login");
    return null;
  });
  if (signedIn && !input.pairingCode) return {};
  // The preapproval is bound to the workspace: keep the one an earlier setup on this computer used.
  const earlier = input.workspace ? null : await inspectMcpMetadata().catch(() => null);
  const workspace = input.workspace || earlier?.grant.workspace ? await realpath(resolve(input.workspace || earlier!.grant.workspace)) : await ensureDefaultWorkspace();
  const days = parseMcpDays(input.days ?? process.env.FRELY_MCP_DAYS ?? MCP_DEFAULT_DAYS);
  const mcp = { ...generateMcpKey(), workspace, days };
  // MCP authorization needs an account: sign in first (the browser page also creates new accounts). The device MCP request is attached
  // to the device code, so approving the code on that page also enables device MCP and no second approval link is needed.
  let attached = false;
  const { pairingCode } = input;
  const { user, userCode } = await deps.loginDevice(undefined, ({ verificationPage, userCode }) => {
    input.notify(`Device code: ${formatApprovalCode(userCode)}\nOn a device signed in to Frely, open ${verificationPage} and enter the code.\n`
      + (attached ? `Approving also enables device MCP for ${workspace} (${days} days, key ${mcp.keyThumbprint}).\n` : "") + "Waiting for approval...\n");
  }, {
    openBrowser: false,
    beforeNotify: async (details) => {
      if (pairingCode) await (deps.registerPrefilledDevicePairing ?? registerPrefilledDevicePairing)(details, pairingCode);
      if (deps.attachDeviceCodeMcp) attached = await deps.attachDeviceCodeMcp(details.relayUrl, details.userCode, { keyThumbprint: mcp.keyThumbprint, workspace, days });
    },
  });
  input.notify(`Logged in as ${user.email}.\n`);
  const preapproval = attached && deps.takeDeviceCodeMcpPreapproval ? await deps.takeDeviceCodeMcpPreapproval(userCode).catch(() => null) : null;
  if (!preapproval) return {};
  return { workspace, days: String(days), preset: { privateKeyPem: mcp.privateKeyPem, preapproval } };
}
