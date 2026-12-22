import { syncAgentLinks } from "./skill/link-sync.js";
import { inspectUpdate } from "./update/update.js";
import { authConfigPath, inspectAuth, probeCredentialStore, whoami, type AuthSnapshot } from "./auth.js";
import { clearMcpAuthorization, inspectMcpMetadata, McpAuthorizationError, McpConfigInvalidError, mcpMetadataPath, requireMcpAuthorization } from "./mcp-authorization.js";
import { resetDeviceRegistration } from "./device/control.js";
import { readDeviceBinding } from "./device/state.js";
import { connectionIsLive, connectionStatusPath, readConnectionStatus } from "./device/connection-status.js";
import { credentialStore } from "./credential-store.js";
import { serviceStatus } from "./service.js";
import { VERSION } from "./version.js";
import { dirname } from "node:path";
import { readAppInstall, verifyCapsule } from "./agent/app-install.js";
import { isSandboxDisabled, sandboxUnavailableReason } from "./runtime/sandbox.js";
import { desktopAddonState } from "./desktop/addon.js";
import { desktopPermissionSummary, desktopState, type DesktopState } from "./desktop/command.js";

export interface DiagnosticCheck { name: string; ok: boolean; detail: string; status: "pass" | "fail" | "info" | "warn" }
export interface DoctorOptions { verbose?: boolean; }
/** Asks the running service (same version, so it handles the signal) to skip its reconnect delay once. */
function requestReconnect(pid: number): boolean {
  if (process.platform === "win32") return false;
  try { process.kill(pid, "SIGUSR2"); return true; } catch { return false; }
}
const defaultDependencies = { inspectAuth, probeCredentialStore, whoami, inspectMcpMetadata, requireMcpAuthorization,
  reconcileMcpAuthorization: async (metadata: Awaited<ReturnType<typeof inspectMcpMetadata>>, code: string) => {
    if (!metadata) return;
    await clearMcpAuthorization(metadata);
    if (code === "device_not_found" || code === "device_revoked") await resetDeviceRegistration();
  },
  readDeviceBinding, readConnectionStatus, serviceStatus, inspectUpdate, sandboxUnavailableReason,
  pendingSkillLinks: () => syncAgentLinks({ mode: "full", dryRun: true }), requestReconnect, desktopState };
type DoctorDependencies = Omit<typeof defaultDependencies, "reconcileMcpAuthorization" | "pendingSkillLinks" | "requestReconnect" | "desktopState"> & {
  desktopState?: () => Promise<DesktopState>;
  ocuPresent?: () => Promise<boolean>;
  reconcileMcpAuthorization?: typeof defaultDependencies.reconcileMcpAuthorization;
  pendingSkillLinks?: typeof defaultDependencies.pendingSkillLinks;
  requestReconnect?: (pid: number) => boolean;
};

export async function statusSnapshot() {
  const auth = await inspectAuth();
  const metadata = await inspectMcpMetadata().catch(() => null);
  return { version: VERSION, node: process.version, platform: process.platform, auth,
    mcp: metadata ? { configured: true, authorizationId: metadata.grant.id, expiresAt: metadata.grant.expiresAt,
      expired: !metadata.grant.expiresAt || Date.parse(metadata.grant.expiresAt) <= Date.now() } : { configured: false } };
}

/** Release checks are bounded and informational; verbose also validates account/MCP online. */
export async function doctor(options: DoctorOptions = {}, dependencies: DoctorDependencies = defaultDependencies) {
  const updatePromise = dependencies.inspectUpdate();
  const verbose = options.verbose === true;
  const checks: DiagnosticCheck[] = [];
  const add = (name: string, status: DiagnosticCheck["status"], detail: string) =>
    checks.push({ name, status, ok: status !== "fail", detail });
  add("runtime", Number(process.versions.node.split(".")[0]) >= 22 ? "pass" : "fail", process.version);

  const auth: AuthSnapshot = await dependencies.inspectAuth().catch(() => ({
    configured: false, credentialStored: false, configPath: authConfigPath(),
    credentialError: "Account configuration could not be read. Run frely login.",
  }));
  add("account", auth.credentialError || (auth.configured && !auth.credentialStored) ? "fail" : auth.credentialStored ? "pass" : "info",
    auth.credentialError ? "Account configuration or credentials could not be read. Run frely login."
      : auth.credentialStored ? `${auth.user ? `${auth.user.email} (${auth.user.id})` : "configured"}; stored, not checked online`
      : "Not logged in (optional). Run frely login to use account features.");

  // Doctor only reports; repair needs browser approval, so it is left to frely link on.
  let metadataIssue: string | null = null;
  const metadata = await dependencies.inspectMcpMetadata().catch((error: unknown) => {
    metadataIssue = !(error instanceof McpConfigInvalidError)
      ? process.platform === "win32" ? `Configuration unreadable: ${mcpMetadataPath()}`
        : `Configuration unreadable. Use owner-only permissions: chmod 700 ${dirname(mcpMetadataPath())} && chmod 600 ${mcpMetadataPath()}`
      : error.reason === "legacy_url" ? "Configuration from an older CLI. Run frely link on to repair."
      : "Configuration invalid. Run frely link on to repair.";
    return null;
  });
  const metadataError = metadataIssue !== null;
  const binding = await dependencies.readDeviceBinding().catch(() => null);
  const bindingMatches = Boolean(binding && binding.relayUrl === auth.relayUrl && binding.userId === auth.user?.id);
  const now = Date.now();
  const expired = Boolean(metadata && (metadata.grant.status !== "active" || !metadata.grant.expiresAt
    || !Number.isFinite(Date.parse(metadata.grant.expiresAt)) || Date.parse(metadata.grant.expiresAt) <= now));
  const mcpMatches = Boolean(metadata && bindingMatches && metadata.grant.deviceId === binding?.deviceId
    && metadata.relayUrl === binding?.relayUrl && metadata.userId === binding?.userId);
  add("mcp", metadataError || expired || (metadata && !mcpMatches) ? "fail" : metadata ? "pass" : "info",
    metadataIssue ?? (!metadata ? "Not enabled (optional)."
      : expired ? "Authorization expired or inactive. Run frely link on to renew."
      : !mcpMatches ? "Authorization does not match this account/device. Run frely link on."
      : `Configured; expires ${metadata.grant.expiresAt} (local authorization).`));

  const service = metadata || binding ? await dependencies.serviceStatus().catch(() => null) : null;
  add("service", service?.active ? "pass" : "info",
    !metadata && !binding ? "Not configured."
      : !service ? "Service status unavailable."
      : service.active ? service.detached ? "Background process running (no systemd user manager; it will not restart after a reboot)." : "Background service running."
      : service.installed ? "Background service stopped; a foreground relay may still be running."
      : "Background service not installed; a foreground relay may still be running.");

  const connection = bindingMatches && binding ? await dependencies.readConnectionStatus(binding).catch(() => null) : null;
  const live = Boolean(connection && connectionIsLive(connection));
  const mcpReady = live && Boolean(connection?.mcpEnabled && metadata && mcpMatches && !expired
    && connection.authorizationId === metadata.grant.id && connection.workspace === metadata.grant.workspace);
  const connectionState = !metadata && !binding ? "not_configured"
    : !bindingMatches || !connection ? "unknown"
    : live ? "connected"
    : connection.state === "disconnected" || connection.state === "stopped" ? connection.state : "unknown";
  // The status file is last-writer-wins across transports, so a stopped record beside an
  // active service is a stale or overwritten observation, not a final stop.
  const staleStopped = connectionState === "stopped" && Boolean(service?.active);
  add("connection", connectionState === "not_configured" ? "info" : live && (!metadata || mcpReady) ? "pass" : staleStopped ? "info" : "fail",
    connectionState === "not_configured" ? "Not configured."
      : live && metadata && !mcpReady ? "Device transport connected, but this MCP authorization/workspace is not active in the running service."
      : live ? "Device transport connected; recent heartbeat received."
      : staleStopped ? "Stale status record: a transport reported stopped, but the background service is running. Re-run frely doctor; restart with frely link on only if this persists."
      : connectionState === "disconnected" ? "Disconnected; the device transport is retrying."
      : connectionState === "stopped" ? "Device transport stopped. Run frely link on."
      : "Unknown: no recent heartbeat for this account/device. Run frely doctor -v.");

  const update = await updatePromise;
  add("installation", "info", `${update.installation.method}: ${update.installation.entry}`);
  add("update", update.state === "current" ? "pass" : "info", update.message);

  const appInstall = await readAppInstall().then((install) => verifyCapsule(install).then(() => install)).catch(() => null);
  add("app", appInstall ? "pass" : "info",
    appInstall ? `Frely App ${appInstall.appVersion} installed (capsule verified; project paused, Pi Node not launched unless FRELY_APP_PI_NODE=1).`
      : "Frely App not installed (project paused; the CLI does not install or launch it, Pi Node off by default).");
  const sandboxGap = dependencies.sandboxUnavailableReason();
  // Without a sandbox remote commands are refused, which only matters once device MCP is enabled.
  add("sandbox", isSandboxDisabled() ? "info" : sandboxGap ? (metadata ? "fail" : "info") : "pass",
    isSandboxDisabled() ? "Command sandbox disabled by environment (FRELY_SANDBOX=off)."
      : sandboxGap ? `Command sandbox unavailable (${sandboxGap}); remote commands are refused unless the owner approves running them unsandboxed. On Linux install bubblewrap, socat and ripgrep.`
      : "Command sandbox active (workspace + temp writes only).");
  if (dependencies.pendingSkillLinks) {
    const pending = await dependencies.pendingSkillLinks().catch(() => null);
    if (pending && pending.added.length > 0) add("skill_links", "info", `${pending.added.length} Skill link${pending.added.length === 1 ? "" : "s"} missing in ${[...new Set(pending.added.map((change) => change.agent))].join(", ")}. Run frely agent setup.`);
  }
  const refreshGuidance = connection?.autoRefresh && connection.pid === service?.pid
    ? "The service will switch after active work finishes and the installation passes its startup check."
    : "Finish running tasks and restart the service from a local terminal.";
  if (connection?.cliVersion && connection.cliVersion !== VERSION && service?.active && connection.pid === service.pid) {
    add("service_version", "info", `Running ${connection.cliVersion}; installed ${VERSION}. ${refreshGuidance}`);
  }

  if (verbose) {
    try { await dependencies.probeCredentialStore(); add("basic_storage", "pass", "Private session storage read/write/delete verified."); }
    catch { add("basic_storage", "fail", "Private session storage is unavailable or not writable."); }
    if (auth.credentialStored) {
      try { await dependencies.whoami(); add("account_session", "pass", "Account session verified by the server."); }
      catch { add("account_session", "fail", "Account session could not be verified. Check connectivity and login."); }
    } else add("account_session", "info", "Not checked: no stored account credential.");
    if (metadata && !expired && mcpMatches) {
      try { await dependencies.requireMcpAuthorization(); add("mcp_authorization", "pass", `Secure key and server authorization verified${credentialStore.lastBackend() ? ` (key stored in ${credentialStore.lastBackend()})` : ""}.`); }
      catch (error) {
        if (metadata && error instanceof McpAuthorizationError && ["mcp_authorization_not_found", "mcp_authorization_invalid", "device_not_found", "device_revoked"].includes(error.code)) {
          try {
            await dependencies.reconcileMcpAuthorization?.(metadata, error.code);
            add("mcp_authorization", "info", `Local MCP state repaired after server response: ${error.code}. Run frely link on to request approval.`);
          } catch { add("mcp_authorization", "fail", "MCP authorization is invalid and local state could not be repaired."); }
        } else add("mcp_authorization", "fail", "Secure key or server authorization could not be verified. Check connectivity, login and MCP renewal.");
      }
    } else add("mcp_authorization", "info", "Not checked: MCP configuration/authorization is unavailable.");
  }

  // Desktop takeover is optional and not installed with the CLI: a missing helper or permission is a warning, never a failure.
  // Once installed, doctor starts the helper briefly (no prompt) to read each macOS permission, so the owner can follow
  // their progress: macOS asks for the two one at a time, which otherwise looks like the same prompt coming back.
  const desktop = process.platform === "darwin" ? await (dependencies.desktopState ?? (() => desktopState(true)))().catch(() => undefined) : undefined;
  const desktopSummary = !desktop ? undefined
    : !desktop.installed ? "Not set up (Frely Desktop Helper is not installed; run frely link desktop on)"
    : !desktop.enabled ? "Blocked on this Mac (run frely link desktop on)"
    : desktopPermissionSummary(desktop);
  const desktopReady = desktopSummary?.startsWith("Ready") === true;
  if (desktopSummary) add("desktop_takeover", desktopReady ? "pass" : "warn", desktopSummary);
  // The computer-use runtime is the other half of the desktop add-on; it installs with either `frely link computer on` or `frely link desktop on`.
  const addon = await desktopAddonState({ ...(dependencies.ocuPresent ? { ocuPresent: dependencies.ocuPresent } : {}) }).catch(() => undefined);
  if (addon) add("computer_use_runtime", "info", addon.ocuInstalled ? `Installed (open-computer-use ${addon.ocuVersion})` : "Not installed yet; it installs with frely link computer on or frely link desktop on, or on first use");

  // After the report is built, so the diagnosis shows the state found, not the effect of this nudge.
  if (!live && connectionState === "disconnected" && service?.active && service.pid && connection?.pid === service.pid
    && connection.cliVersion === VERSION && (dependencies.requestReconnect ?? requestReconnect)(service.pid)) {
    add("reconnect", "info", "Asked the running service to retry the connection now (one attempt). Run frely doctor again to see the result.");
  }

  return {
    schemaVersion: "frely.cli.doctor.v1", version: VERSION, mode: verbose ? "verbose" : "summary",
    checkedAt: new Date().toISOString(), ok: checks.every((check) => check.ok),
    update,
    summary: {
      installation: `${update.installation.method}: ${update.installation.entry}`,
      update: update.message,
      account: auth.credentialError ? "Configuration unreadable" : auth.credentialStored
        ? (auth.user?.email ?? "Configured") + " (stored)" : "Not logged in",
      mcp: metadataIssue ?? (!metadata ? "Not enabled" : expired ? "Expired or inactive"
        : !mcpMatches ? "Account/device mismatch" : "Configured (local); expires " + metadata.grant.expiresAt),
      service: !metadata && !binding ? "Not configured" : !service ? "Unknown" : service.active ? (connection?.cliVersion && connection.pid === service.pid && connection.cliVersion !== VERSION
          ? `Running ${connection.cliVersion}; installed ${VERSION}. ${refreshGuidance}` : "Running")
        : service.installed ? "Stopped" : "Not installed",
      connection: connectionState === "not_configured" ? "Not configured"
        : live ? metadata && !mcpReady ? "Device transport connected; MCP unavailable" : "Connected (recent heartbeat)"
        : connectionState === "disconnected" ? "Disconnected (retrying)"
        : connectionState === "stopped" ? staleStopped ? "Stopped (stale record; service running)" : "Stopped"
        : "Unknown (no recent heartbeat)",
      // A ready helper keeps the summary short; only something to set up earns a line.
      ...(desktopSummary ? { desktop: desktopSummary } : {}),
    },
    checks,
    ...(verbose ? { details: {
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      configPath: auth.configPath, relayStatusPath: connectionStatusPath(), relayUrl: auth.relayUrl,
      credentialBackend: auth.credentialBackend, deviceId: binding?.deviceId, workspace: metadata?.grant.workspace,
      expiresAt: metadata?.grant.expiresAt, service,
      runningVersion: connection?.cliVersion, runningEntry: connection?.entry, startedAt: connection?.startedAt,
      connection: { state: connectionState, live, mcpReady, observation: connection },
      coverage: "Heartbeat verifies the active device transport. ChatGPT OAuth and end-to-end tool calls are not tested.",
    } } : {}),
  };
}

export function formatDoctor(report: Awaited<ReturnType<typeof doctor>>, color = process.stdout.isTTY === true && !process.env.NO_COLOR): string {
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
  const yellow = (value: string) => color ? `\u001b[33m${value}\u001b[39m` : value;
  const warned = new Set(report.checks.filter((check) => check.status === "warn").map((check) => check.name));
  const lines = [`Frely CLI ${report.version}`];
  if (report.mode === "summary") {
    for (const [label, detail] of Object.entries(report.summary)) {
      const line = `${label === "mcp" ? "MCP" : label === "desktop" ? "Desktop takeover" : label[0]!.toUpperCase() + label.slice(1)}: ${clean(detail)}`;
      lines.push(label === "desktop" && warned.has("desktop_takeover") ? yellow(line) : line);
    }
    if (!report.checks.find((check) => check.name === "runtime")!.ok) lines.push("Runtime: Node.js 22 or later is required.");
    lines.push("Run frely doctor -v for detailed diagnostics.");
  } else {
    for (const check of report.checks) {
      const line = `${check.status.toUpperCase()} ${check.name}: ${clean(check.detail)}`;
      lines.push(check.status === "warn" ? yellow(line) : line);
    }
    if (report.details) lines.push("", "Details:", ...JSON.stringify(report.details, null, 2).split("\n"));
  }
  return lines.join("\n") + "\n";
}
