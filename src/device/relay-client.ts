import { watchAgentLinks } from "../skill/link-sync.js";
import { syncRequiredSkills } from "../skill/required-sync.js";
import { syncSkillSubscriptions } from "../skill/subscription-sync.js";
import { syncSkillConfigs, watchSkillConfigs } from "../skill/config-sync.js";
import { pushSkillSync, watchSkillSync } from "../skill/skill-sync.js";
import { hostname } from "node:os";
import { callCloudRead } from "../cloud.js";
import { remoteLocked } from "../remote-lock.js";
import { watchServiceInstallation } from "../update/service-refresh.js";
import { removeLegacyAutoUpdate, restartWindowsService, startSelfUpgrade, upgradeStatus, Upgrader } from "../update/upgrade.js";
import { createDeviceAdminHub, isDeviceAdminToolCall } from "./device-admin.js";
import { applyPendingUpdate } from "../update/windows-pending.js";
import { inspectInstallation } from "../update/installation.js";
import { MaintenanceGate, serveMaintenance } from "../update/maintenance.js";
import { sweepConfigResidue } from "../config-cleanup.js";
import { isDefinitiveAuthorizationFailure, isLoginFailure, isLoginRefusedByServer, requireLocalMcpAuthorization, requireMcpAuthorization } from "../mcp-authorization.js";
import { storedLoginFingerprint } from "../auth.js";
import { McpLease } from "../runtime/mcp-lease.js";
import WebSocket, { type RawData } from "ws";
import { observeApprovals, setObserveIdentity } from "../trust/observe.js";
import { connectionGrant, directConnectionGrant, ensureDevice, refreshAccountTrust, storedDevice, type ConnectionGrant } from "./control.js";
import { nextDeviceTransportKey, selectDeviceTransport, transportKey, type DeviceTransportGrant } from "./transport.js";
import { ENTRY_FAST_FAIL_MS, EntryRecovery, EntrySwitch, EntryTracker, connectVia, handshakeTimeoutFor, probeEntry } from "./entries.js";
import { connectionReporter, type ConnectionEvent } from "./connection-status.js";
import { randomBytes } from "node:crypto";
import {
  DEVICE_RELAY_DEFAULT_MAX_INFLIGHT,
  DEVICE_RELAY_MAX_FRAME_BYTES,
  DEVICE_RELAY_PROTOCOL,
  DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS,
  decodeDeviceRelayEnvelope,
  encodeDeviceRelayEnvelope,
  isDesktopVideoFrame,
  isTakeoverJpeg,
  type DeviceRelayEnvelope,
  type DeviceRelayRequest,
  type DeviceRelayResponse,
} from "./protocol.js";
import { diagnostic, mcpDiagnosticContext, type DiagnosticLog } from "../runtime/diagnostics.js";
import { RelayMcpSession } from "../runtime/relay-mcp.js";
import { CommandRecordStore, defaultRecordsPath } from "../runtime/command-records.js";
import type { LocalMcpHub } from "../runtime/local-mcp.js";
import type { LocalSkillHub } from "../runtime/local-skill.js";
import type { LocalModelsHub } from "../provider/local-models.js";
import { OWNER_HTTP_PREVIEW_CAPABILITY, createOwnerPreviewDaemon, ownerPreviewSigner } from "../share/owner-http-preview.js";
import { loadOrCreateDeviceIdentity } from "./identity.js";
import type { PortShareHub } from "../share/port-share.js";
import type { BrowserTakeoverHub } from "./browser-takeover-hub.js";
import { DESKTOP_TAKEOVER_MAX_LEASE_MS, type DesktopTakeoverHub } from "./desktop-takeover-hub.js";
import type { RelaySession } from "../runtime/relay-session.js";
import { openLocalProviderRequest, readLocalProviderBody } from "../provider/local.js";
import { relayReachable, startStuckWatchdog } from "./stuck-watchdog.js";
import { forwardCoalesced } from "./stream-coalesce.js";

/** The browser takeover hub supplies the approved tab lease. A publisher cannot start capture. */
export type TakeoverPublisher = (lease: {
  readonly id: string;
  readonly expiresAt: number;
  readonly signal: AbortSignal;
  /** Recheck the local exclusive tab and epoch immediately before sending, never from a message. */
  readonly isCurrent: () => boolean;
}, jpeg: Uint8Array) => boolean;

export interface RelayServeOptions {
  workspace?: string;
  managedService?: boolean;
  restartForUpdate?: () => void;
  /** Managed service only: called when the relay has been reachable but this service stayed disconnected for 5 minutes. The caller exits so the supervisor restarts it. */
  restartForStuck?: () => void;
  signal: AbortSignal;
  log?: (message: string) => void;
  /**
   * Injected [RelaySession] factory for non-MCP transports (e.g. Pi Node).
   *
   * When provided the relay skips MCP authorization and bridges frames to the
   * injected session; pairing/access control is enforced by the owning runtime.
   * When omitted the relay falls back to the existing MCP path.
   */
  session?: () => Promise<RelaySession>;
  /** Device capability report sent once per connection for the web console (plan §6.4). */
  capabilities?: () => Record<string, unknown> | Promise<Record<string, unknown>> | undefined;
  /** Device-local MCP servers; enabled names arrive on each mcp request (plan mcp/本机MCP转发-方案.md). */
  localMcp?: LocalMcpHub;
  /** Device-local Agent Skills; who may read the global ones arrives on each mcp request (`localSkillAccess`). */
  localSkill?: LocalSkillHub;
  /** Lets device MCP probe and share loopback model servers (the local_models tool). */
  localModels?: LocalModelsHub;
  /** Lets the web page share an endpoint this device can reach (the relay-made port_share tool). */
  portShare?: PortShareHub;
  /** The relay-made `browser_takeover` tool and its frames. Default off. */
  browserTakeover?: BrowserTakeoverHub;
  /** The relay-made `desktop_takeover` tool and its video. Default off. */
  desktopTakeover?: DesktopTakeoverHub;
}

interface InflightRequest {
  request: DeviceRelayRequest;
  controller: AbortController;
  /** The connection the request arrived on; its response goes back there while that socket is open. */
  socket?: WebSocket | undefined;
}

/** A response is kept for the next connection this long; the relay holds its caller for 60 s, so later is useless. */
export const RELAY_OUTBOX_TTL_MS = 130_000;
/** After a migrate the old connection is closed once its own requests are answered, or after this long. */
export const RELAY_MIGRATE_DRAIN_CAP_MS = 130_000;
const RELAY_MIGRATE_DRAIN_CHECK_MS = 250;

/**
 * State that survives a dropped connection: MCP commands keep running and report on the next one.
 * `socket` is the current connection (looked up when a response is sent, never captured by a request).
 */
export interface RelayCarry {
  readonly inflight: Map<string, InflightRequest>;
  readonly cancelled: Set<string>;
  readonly outbox: Map<string, { envelope: DeviceRelayResponse; at: number }>;
  /** Responses already written to a socket whose delivery no pong has proven yet; sent again on the next connection. */
  readonly unacked: Map<string, { envelope: DeviceRelayResponse; at: number }>;
  /** Ids written since the last ping; the next ping takes them. */
  readonly unpinged: Set<string>;
  socket?: WebSocket | undefined;
  /** How the previous connection ended as this computer saw it; sent once in the next connection's first capability report so the relay can pair it with its own record of the drop. */
  lastClose?: { closeCode?: number; errorCode?: string; heartbeatTimeout?: boolean; durationMs: number } | undefined;
}

export function createRelayCarry(): RelayCarry {
  return { inflight: new Map(), cancelled: new Set(), outbox: new Map(), unacked: new Map(), unpinged: new Set() };
}

function hasCarriedMcp(carry: RelayCarry): boolean {
  for (const item of carry.inflight.values()) if (item.request.method === "mcp" && !item.controller.signal.aborted) return true;
  return false;
}

/** Aborts carried commands and forgets their results; nothing is re-executed. */
function abortCarried(carry: RelayCarry, session: RelaySession | null, log: DiagnosticLog, reason: string): void {
  if (carry.inflight.size > 0 || carry.outbox.size > 0 || carry.unacked.size > 0) diagnostic(log, `relay.carried_aborted.${reason}`, { inflight: carry.inflight.size });
  for (const [id, item] of carry.inflight) {
    carry.cancelled.add(id);
    item.controller.abort();
    if (item.request.method === "mcp") session?.cancel(id);
  }
  carry.outbox.clear();
  carry.unacked.clear();
  carry.unpinged.clear();
}

export interface HeldMcp { session: RelaySession; lease: McpLease }

/**
 * Commands that outlived a connection keep their session only for the same MCP authorization (and a live lease).
 * Anything else aborts them, drops their results and closes the session.
 */
export async function resumeOrRelease(carry: RelayCarry, held: HeldMcp | undefined, authorizationId: string | undefined, log: DiagnosticLog, reason: string): Promise<HeldMcp | undefined> {
  if (!held) return undefined;
  if (authorizationId !== undefined && held.lease.authorizationId === authorizationId && !held.lease.controller.signal.aborted && hasCarriedMcp(carry)) return held;
  abortCarried(carry, held.session, log, reason);
  held.lease.close();
  await closeSessionBounded(held.session, log);
  return undefined;
}

type Parked = Map<string, { envelope: DeviceRelayResponse; at: number }>;

function prune(entries: Parked, log: DiagnosticLog): void {
  const now = Date.now();
  for (const [id, entry] of entries) {
    if (now - entry.at <= RELAY_OUTBOX_TTL_MS) continue;
    entries.delete(id);
    diagnostic(log, "relay.outbox_dropped.expired", { requestId: id });
  }
}

function bound(entries: Parked, log: DiagnosticLog): void {
  while (entries.size > DEVICE_RELAY_DEFAULT_MAX_INFLIGHT) {
    const oldest = entries.keys().next().value as string;
    entries.delete(oldest);
    diagnostic(log, "relay.outbox_dropped.limit", { requestId: oldest });
  }
}

/** Writes a response and remembers it until a pong proves the relay got it (a dead socket can swallow the write). */
function writeTracked(carry: RelayCarry, socket: WebSocket, entry: { envelope: DeviceRelayResponse; at: number }, log: DiagnosticLog): void {
  if (!send(socket, entry.envelope, log)) return; // too large: the small error that replaced it is not worth repeating
  prune(carry.unacked, log);
  carry.unacked.delete(entry.envelope.id);
  carry.unacked.set(entry.envelope.id, entry);
  // A draining old connection is not the one pings are tracked on, so its writes are only resent, never counted as proven.
  if (socket === carry.socket) carry.unpinged.add(entry.envelope.id);
  bound(carry.unacked, log);
}

/** Sends on the current connection, or keeps the response (bounded) for the next one. */
export function deliverResponse(carry: RelayCarry, envelope: DeviceRelayResponse, log: DiagnosticLog): void {
  const origin = carry.inflight.get(envelope.id)?.socket;
  const socket = origin?.readyState === WebSocket.OPEN ? origin : carry.socket;
  if (socket && socket.readyState === WebSocket.OPEN) { writeTracked(carry, socket, { envelope, at: Date.now() }, log); return; }
  let kept = envelope;
  try { encodeDeviceRelayEnvelope(envelope); }
  catch (error) {
    diagnostic(log, "relay.response_failed", { requestId: envelope.id }, error);
    kept = errorResponse(envelope.id, "response_too_large", "Device Relay response exceeds the frame limit.");
  }
  prune(carry.outbox, log);
  carry.outbox.delete(kept.id);
  carry.outbox.set(kept.id, { envelope: kept, at: Date.now() });
  bound(carry.outbox, log);
}

/** Parked responses first, then those the previous connection never proved delivered. The relay ignores ids it no longer waits for. */
function flushOutbox(carry: RelayCarry, socket: WebSocket, log: DiagnosticLog): void {
  prune(carry.outbox, log);
  prune(carry.unacked, log);
  const again = [...carry.unacked.values()];
  carry.unpinged.clear();
  for (const [id, entry] of carry.outbox) {
    carry.outbox.delete(id);
    writeTracked(carry, socket, entry, log);
  }
  for (const entry of again) if (carry.unacked.get(entry.envelope.id) === entry && !carry.unpinged.has(entry.envelope.id)) writeTracked(carry, socket, entry, log);
}

/** Set while a managed service runs; the owner's Upgrade request from the web console reaches it through the Relay. */
let activeUpgrader: Upgrader | undefined;

export async function serveDeviceRelay(options: RelayServeOptions): Promise<void> {
  const log = options.log ?? (() => undefined);
  diagnostic(log, "relay.started");
  // A machine that is already enrolled starts without the web app; the checks run in the background.
  const device = await storedDevice() ?? await ensureDevice();
  const previewSigner = options.managedService && !options.session ? ownerPreviewSigner() : null;
  const previewIdentity = previewSigner ? await loadOrCreateDeviceIdentity(device.relayUrl,device.userId).catch(()=>null) : null;
  const preview = previewSigner && previewIdentity?.keyThumbprint === device.keyThumbprint
    ? (signal: AbortSignal) => createOwnerPreviewDaemon({ ownerId:device.userId,deviceId:device.deviceId,identity:previewIdentity,launchSigner:previewSigner,signal })
    : undefined;
  setObserveIdentity({ device: device.deviceId, deviceKey: device.keyThumbprint, relayUrl: device.relayUrl, userId: device.userId });
  const reporter = connectionReporter(device, options.workspace);
  const maintenance = options.managedService ? new MaintenanceGate() : undefined;
  // Shared by every session of this service, and kept on disk: an idempotency key and a process's outcome outlive one session.
  const records = new CommandRecordStore(defaultRecordsPath());
  // The socket lets `frely self update` drain the service; Windows has no unix sockets, so there the gate is only used in-process.
  const closeMaintenance = maintenance && process.platform !== "win32" ? await serveMaintenance(maintenance) : undefined;
  void removeLegacyAutoUpdate();
  // Dead maintenance sockets, stale atomic-write tmp files and install records whose
  // folder is gone accumulate when a process is killed; sweep at startup and daily.
  void sweepConfigResidue().catch(() => undefined);
  const sweepTimer = setInterval(() => { void sweepConfigResidue().catch(() => undefined); }, 24 * 60 * 60_000);
  sweepTimer.unref?.();
  // Windows: a swap that was blocked earlier is finished now, before this process holds anything. This process keeps the old code, so restart into the new one.
  if (process.platform === "win32" && options.managedService && options.restartForUpdate) {
    const installation = await inspectInstallation().catch(() => null);
    if (installation && await applyPendingUpdate(installation).catch(() => null)) { restartWindowsService(installation); options.restartForUpdate(); }
  }
  activeUpgrader = maintenance && options.restartForUpdate ? new Upgrader({ gate: maintenance, restart: options.restartForUpdate, log }) : undefined;
  // The relay-made `device_admin` tool (capability deviceAdmin:1): the relay's `device` tool stamps its authorized
  // upgrade/doctor calls for this device; the hub refuses anything else. Upgrade runs the same signed, idle-only
  // upgrader as the web console, in-process, so no shell or maintenance socket is involved.
  const deviceAdmin = createDeviceAdminHub({
    deviceId: device.deviceId,
    upgrade: async () => {
      if (!activeUpgrader || !maintenance) return { outcome: "unsupported_service" as const };
      // Answer busy without a release lookup while other work runs; the hub waits and retries.
      if (!maintenance.idle) return { outcome: "busy" as const };
      const outcome = await activeUpgrader.runOnce();
      const status = upgradeStatus();
      return { outcome, ...(status.target ? { target: status.target } : {}), ...(status.command ? { command: status.command } : {}) };
    },
    doctor: async () => (await import("../diagnostics.js")).doctor(),
    lastUpgrade: () => upgradeStatus(),
  });
  // Watch the current installation from the existing runtime, without an updater daemon.
  const closeRefresh = maintenance && options.restartForUpdate
    ? watchServiceInstallation({ gate: maintenance, signal: options.signal, restart: options.restartForUpdate, log, onEnabled: () => reporter.report({ type: "upgrade_watch", enabled: true }) })
      .catch((error) => { diagnostic(log, "relay.upgrade_watch_unavailable", {}, error); return () => {}; })
    : Promise.resolve(() => {});
  // Agents installed after a Skill get its link without another frely command (see skill/link-sync.ts).
  // The same loop keeps the Skills the account's Teams require installed (skill/required-sync.ts) and the Skills
  // the user subscribed their own devices to at their channel version (skill/subscription-sync.ts); a failed call is silent.
  const closeLinkSync = options.managedService ? watchAgentLinks({
    log,
    then: async () => {
      const result = await syncRequiredSkills({ call: callCloudRead });
      if (result.installed.length + result.updated.length > 0) log(`required_skills.synced installed=${result.installed.length} updated=${result.updated.length}`);
      const configs = await syncSkillConfigs({ call: callCloudRead }).catch(() => null);
      if (configs && (configs.uploaded.length + configs.downloaded.length + configs.conflicts.length + configs.refused.length + configs.enrolled.length > 0)) {
        log(`skill_configs.synced uploaded=${configs.uploaded.length} downloaded=${configs.downloaded.length} conflicts=${configs.conflicts.length} refused=${configs.refused.length} enrolled=${configs.enrolled.length}`);
      }
      const pushed = await pushSkillSync({ call: callCloudRead, device: { id: device.deviceId, name: hostname() } }).catch(() => null);
      if (pushed && (pushed.published.length + pushed.blocked.length + pushed.queued.length > 0)) {
        log(`skill_sync.pass published=${pushed.published.length} blocked=${pushed.blocked.length} queued=${pushed.queued.length}`);
      }
      const subscribed = await syncSkillSubscriptions({ call: callCloudRead });
      if (subscribed.installed.length + subscribed.updated.length + subscribed.pendingConfirmation.length > 0) {
        log(`skill_subscriptions.synced installed=${subscribed.installed.length} updated=${subscribed.updated.length} pending_confirmation=${subscribed.pendingConfirmation.length}`);
      }
    },
  }) : () => {};
  // Skill config files sync encrypted when they change (debounced), and on the periodic pass above.
  const closeConfigSync = options.managedService ? watchSkillConfigs({ call: callCloudRead, log }) : () => {};
  // Push-enabled Skills auto-publish local edits after 45 s of quiet (skill/skill-sync.ts); the
  // periodic pass above also flushes the offline queue. Unattended publish rides the device
  // authorization the user granted at `frely item sync enable --push`; without it the relay refuses
  // and the Skill is marked blocked, never silently published.
  const closeSkillSync = options.managedService
    ? watchSkillSync({ call: callCloudRead, device: { id: device.deviceId, name: hostname() }, log })
    : () => {};
  let delayMs = 1000;
  let connectedAt: number | undefined;
  let restartSince: number | undefined;
  // A key from transportKey(): the entry to try next after one failed. Undefined starts from the best entry not known to be down.
  let preferredTransport: string | undefined;
  // Public entries (dmit-la first, the direct address last) that failed lately, and the request that moves a live connection back once one recovers.
  const entryTracker = new EntryTracker();
  const entrySwitch = new EntrySwitch();
  let liveKey: string | undefined;
  let pendingKey: string | undefined;
  let recovery: EntryRecovery | undefined;
  // MCP commands that outlive a connection keep their session and lease here until they finish.
  const carry = createRelayCarry();
  let held: HeldMcp | undefined;
  // Nothing else pulls a service back that is alive but never reconnects: ask the supervisor for a fresh process.
  const watchdog = maintenance && options.restartForStuck
    ? startStuckWatchdog({ busy: () => !maintenance.idle || hasCarriedMcp(carry) || held !== undefined, reachable: () => relayReachable(device.relayUrl), onStuck: options.restartForStuck, signal: options.signal, log })
    : undefined;
  let carryAuthorization: string | undefined;
  const releaseHeld = async (reason: string) => { const previous = held; held = undefined; await resumeOrRelease(carry, previous, undefined, log, reason); };
  const retryNow = createRetryNow(options.signal);
  try {
    while (!options.signal.aborted) {
      let session: RelaySession | null = null;
      let lease: McpLease | null = null;
      let selectedTransport: DeviceTransportGrant | undefined;
      let transports: readonly DeviceTransportGrant[] = [];
      let retryWithoutDelay = false;
      let iterationConnectedAt: number | undefined;
      // Ends this connection alone, so the loop builds a new lease (the login came back after it had expired).
      const turn = new AbortController();
      try {
        let authorization = null;
        if (options.session) {
          // Injected session (e.g. Pi Node). No MCP authorization is required;
          // the relay bridges frames to this session and the owning runtime
          // enforces pairing/access control.
          await releaseHeld("session_replaced");
          try {
            session = await options.session();
          } catch (error) {
            diagnostic(log, "relay.session_unavailable", {}, error);
            reporter.report({ type: "authorization_unavailable", error: (error as Error)?.message ?? String(error) });
            session = null;
          }
        } else if (options.workspace) {
          try {
            authorization = await requireLocalMcpAuthorization(options.workspace);
            if (authorization.grant.deviceId !== device.deviceId) throw new Error("MCP device differs from the connected device.");
            const previous = held;
            held = undefined;
            const resumed = await resumeOrRelease(carry, previous, authorization.grant.id, log, "authorization_changed");
            if (resumed) {
              // Same authorization: the commands still running keep their session.
              ({ session, lease } = resumed);
            } else {
              lease = new McpLease(authorization.grant.id, Date.parse(authorization.grant.expiresAt!));
              const guard = lease;
              session = await RelayMcpSession.create(options.workspace, {
                assertAuthorized: () => guard.assert(), signal: guard.controller.signal, log, records, ...(maintenance ? { maintenance } : {}),
                ...(options.localMcp ? { localMcp: options.localMcp } : {}),
                ...(options.localSkill ? { localSkill: options.localSkill } : {}),
                ...(options.localModels ? { localModels: options.localModels } : {}),
                ...(options.portShare ? { portShare: options.portShare } : {}),
                ...(options.browserTakeover ? { browserTakeover: options.browserTakeover } : {}),
                ...(options.desktopTakeover ? { desktopTakeover: options.desktopTakeover } : {}),
                deviceAdmin,
                ...(activeUpgrader ? { requestUpgrade: () => startSelfUpgrade(activeUpgrader!) } : {}),
              });
              const activeSession = session;
              guard.controller.signal.addEventListener("abort", () => {
                // While disconnected nobody would notice; connected, the closing session fails its requests.
                if (!carry.socket) abortCarried(carry, activeSession, log, "lease_aborted");
                void activeSession.close();
              }, { once: true });
            }
          } catch (error) {
            diagnostic(log, "relay.authorization_unavailable", {}, error);
            reporter.report({ type: "authorization_unavailable", error });
            authorization = null;
            lease?.close();
            await session?.close();
            session = null; lease = null;
            await releaseHeld("authorization_unavailable");
          }
        } else {
          await releaseHeld("workspace_removed");
        }
        // Results kept for resending belong to one authorization; a different one never sees them.
        if (carryAuthorization !== authorization?.grant.id) { carry.outbox.clear(); carry.unacked.clear(); carry.unpinged.clear(); carryAuthorization = authorization?.grant.id; }
        const grant = await obtainGrant(device, authorization, lease, options.workspace, log, turn);
        transports = grant.transports;
        selectedTransport = selectDeviceTransport(transports, preferredTransport ?? entryTracker.pick(transports));
        const selectedKey = transportKey(selectedTransport);
        liveKey = selectedKey; pendingKey = undefined;
        const isFallback = preferredTransport !== undefined && selectedKey === preferredTransport;
        const label = selectedTransport.entry ? `${selectedTransport.kind}.${selectedTransport.entry}` : selectedTransport.kind;
        reporter.report({ type: "connecting", mcpEnabled: Boolean(authorization), authorizationId: authorization?.grant.id, transport: selectedTransport.kind });
        diagnostic(log, isFallback ? `relay.transport_selected_fallback.${label}` : `relay.transport_selected.${label}`);
        await serveConnection(
          selectedTransport.websocketUrl,
          selectedTransport.accessToken,
          device.deviceId,
          session,
          lease,
          AbortSignal.any([options.signal, turn.signal]),
          log,
          (event) => {
            if (event.type === "connected") {
              connectedAt = Date.now(); iterationConnectedAt = connectedAt; restartSince = undefined; watchdog?.connected();
              // A moved connection is on the new entry from here; a better entry that is down is probed until it is back.
              if (pendingKey !== undefined) { liveKey = pendingKey; pendingKey = undefined; }
              recovery?.stop();
              recovery = liveKey !== undefined ? new EntryRecovery({
                transports, currentKey: liveKey, tracker: entryTracker, probe: (transport) => probeEntry(transport.websocketUrl, fetch, undefined, transport.address),
                onRecovered: (key) => { diagnostic(log, `relay.entry_recovered.${key}`); entrySwitch.request(key); },
              }) : undefined;
              recovery?.start();
            }
            if (event.type === "disconnected") { watchdog?.disconnected(); recovery?.stop(); }
            reporter.report(event);
          },
          maintenance,
          options.capabilities,
          carry,
          async (targetKey) => {
            const next = await obtainGrant(device, authorization, lease, options.workspace, log, turn);
            const transport = selectDeviceTransport(next.transports, targetKey ?? liveKey);
            transports = next.transports;
            const key = transportKey(transport);
            pendingKey = key;
            const handshakeTimeoutMs = handshakeTimeoutFor(next.transports, key);
            return { websocketUrl: transport.websocketUrl, accessToken: transport.accessToken, key, ...(handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs } : {}), ...(transport.address ? { address: transport.address } : {}) };
          },
          false,
          undefined,
          {
            key: selectedKey,
            ...(preview ? { ownerPreview:preview } : {}),
            ...(selectedTransport.address ? { address: selectedTransport.address } : {}),
            ...(handshakeTimeoutFor(transports, selectedKey) !== undefined ? { handshakeTimeoutMs: handshakeTimeoutFor(transports, selectedKey)! } : {}),
            switch: entrySwitch,
            ...(options.browserTakeover ? { browserTakeover: options.browserTakeover } : {}),
            ...(options.desktopTakeover ? { desktopTakeover: options.desktopTakeover } : {}),
            onMigrateFailed: (key) => { pendingKey = undefined; entryTracker.markDown(key); diagnostic(log, `relay.entry_move_failed.${key}`); recovery?.start(); },
          },
        );
        preferredTransport = undefined;
        delayMs = 1000;
      } catch (error) {
        if (options.signal.aborted) break;
        const loginRefusal = relayLoginRefusal(error);
        if (loginRefusal !== null) {
          diagnostic(log, "relay.login_refused", {}, error);
          log(loginRefusal);
          if (options.managedService && process.platform === "linux") {
            reporter.report({ type: "stopped" });
            await reporter.flush();
            throw error;
          }
          break;
        }
        recovery?.stop();
        // An entry that failed before it held for long is skipped by the next attempts, until a probe shows it is back.
        if (selectedTransport?.entry && (iterationConnectedAt === undefined || Date.now() - iterationConnectedAt < ENTRY_FAST_FAIL_MS) && liveKey !== undefined) entryTracker.markDown(liveKey);
        if (selectedTransport && isTransportFallbackEligible(error)) {
          const fallback = nextDeviceTransportKey(transports, liveKey ?? transportKey(selectedTransport));
          if (fallback) {
            preferredTransport = fallback;
            retryWithoutDelay = true;
            diagnostic(log, `relay.transport_fallback.${selectedTransport.kind}_to_${fallback}`, {}, error);
          } else {
            preferredTransport = undefined;
          }
        } else {
          preferredTransport = undefined;
        }
        diagnostic(log, selectedTransport ? `relay.disconnected.${selectedTransport.kind}` : "relay.disconnected", {}, error);
        if (isConnectionReplacedClose(error)) log("Another process connected to Frely with this computer's device key; this one retries in a minute. Run only one `frely link` service per computer.");
        reporter.report({ type: "disconnected", error });
        watchdog?.disconnected();
        if (!retryWithoutDelay) {
          // Only a connection that held resets the backoff; one that drops at once keeps growing it.
          if (connectedAt !== undefined && Date.now() - connectedAt >= RELAY_STABLE_CONNECTION_MS) delayMs = 1000;
          connectedAt = undefined;
          const next = nextReconnectDelay({ backoffMs: delayMs, restartSince }, error, Date.now());
          restartSince = next.restartSince;
          delayMs = next.backoffMs;
          await wait(next.delayMs, options.signal, retryNow);
        }
      } finally {
        turn.abort();
        if (session && lease && !options.signal.aborted && !lease.controller.signal.aborted && hasCarriedMcp(carry)) held = { session, lease };
        else { lease?.close(); await closeSessionBounded(session, log); }
      }
    }
    reporter.report({ type: "stopped" });
    await reporter.flush();
  } finally { watchdog?.stop(); await releaseHeld("stopped"); closeLinkSync(); closeConfigSync(); closeSkillSync(); (await closeRefresh)(); await closeMaintenance?.(); }
}

/** Closing the previous session must never keep the device offline: after the limit the loop reconnects anyway. */
export const SESSION_CLOSE_LIMIT_MS = 10_000;
export async function closeSessionBounded(session: { close(): Promise<void> } | null, log: DiagnosticLog, limitMs = SESSION_CLOSE_LIMIT_MS): Promise<void> {
  if (!session) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = session.close().then(() => true, () => true);
  const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), limitMs); });
  if (!await Promise.race([closed, timedOut])) diagnostic(log, "relay.session_close_timeout");
  clearTimeout(timer);
}

class DeviceTransportConnectionError extends Error {
  constructor(message: string, readonly fallbackEligible: boolean, readonly closeCode?: number) {
    super(message);
    this.name = "Error";
  }
}

export function isTransportFallbackEligible(error: unknown): boolean {
  return error instanceof DeviceTransportConnectionError && error.fallbackEligible;
}

/**
 * A login the OAuth server refused (`400/401 invalid_grant`, a signed-out session, a revoked link)
 * can never recover by reconnecting. Retrying it posts the same dead refresh token to
 * /api/auth/oauth2/token on every backoff cycle, for hours, from every running service.
 * Returns the message to show when the relay loop must stop, or null for a retryable failure.
 */
export function relayLoginRefusal(error: unknown): string | null {
  return isDefinitiveAuthorizationFailure(error)
    ? "Frely login is no longer valid; the device relay stopped. Run `frely login` and restart the service."
    : null;
}

function closedTransportError(code: number, reason: Buffer): DeviceTransportConnectionError {
  const text = reason.toString();
  const noFallback = new Set(["hard_lifetime", "connection_replaced", "device_revoked", "revocation_check_failed", "frame_invalid"]);
  return new DeviceTransportConnectionError(
    `WebSocket closed (${code}${text ? `: ${text}` : ""})`,
    !noFallback.has(text) && !isRelayRestartCode(code),
    code,
  );
}

/** 1012 (Service Restart) and 1001 (Going Away): the relay is restarting and will be back within seconds. */
function isRelayRestartCode(code: number): boolean {
  return code === 1012 || code === 1001;
}

/** 4409: the relay accepted a newer connection for this same device, so another process holds this computer's device key. */
export function isConnectionReplacedClose(error: unknown): boolean {
  return error instanceof DeviceTransportConnectionError && error.closeCode === 4409;
}

export function isRelayRestartClose(error: unknown): boolean {
  return error instanceof DeviceTransportConnectionError && error.closeCode !== undefined && isRelayRestartCode(error.closeCode);
}

export const RELAY_RESTART_RETRY_WINDOW_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 15_000;
/** A connection must stay up this long before the next reconnect starts again from the shortest delay. */
export const RELAY_STABLE_CONNECTION_MS = 30_000;
/** The exponential delay is spread by +-20% so devices that dropped together do not return together. */
const BACKOFF_JITTER = 0.2;
/** The relay pings every 15 s and so do we. Nothing at all from it (no ping, pong or frame) for this long means the socket is dead even if it still looks open. */
export const RELAY_SILENCE_LIMIT_MS = 35_000;
const RELAY_PING_MS = 15_000;
const RELAY_SILENCE_CHECK_MS = 5_000;
/**
 * After 4409 the newer connection keeps the device. Coming straight back would close that one in turn, and the two would take turns
 * cancelling each other's commands, so the replaced side waits a minute.
 */
export const RELAY_REPLACED_RETRY_MS = 60_000;

/**
 * After the relay announced a restart, retry about every 2 seconds for ten minutes (also when attempts fail
 * while the container is still starting), then fall back to the exponential backoff. A release that stops the
 * whole application keeps the relay away for minutes, so the window must outlast it or devices return up to 15 s late.
 */
export function nextReconnectDelay(
  state: { backoffMs: number; restartSince?: number | undefined },
  error: unknown,
  now: number,
  random: () => number = Math.random,
): { delayMs: number; backoffMs: number; restartSince?: number | undefined } {
  if (isConnectionReplacedClose(error)) {
    return { delayMs: Math.round(RELAY_REPLACED_RETRY_MS * (1 + random() * BACKOFF_JITTER)), backoffMs: MAX_BACKOFF_MS };
  }
  const restartSince = state.restartSince ?? (isRelayRestartClose(error) ? now : undefined);
  if (restartSince !== undefined && now - restartSince < RELAY_RESTART_RETRY_WINDOW_MS) {
    return { delayMs: Math.round(1600 + random() * 800), backoffMs: state.backoffMs, restartSince };
  }
  return { delayMs: Math.round(state.backoffMs * (1 - BACKOFF_JITTER + random() * 2 * BACKOFF_JITTER)), backoffMs: Math.min(state.backoffMs * 2, MAX_BACKOFF_MS) };
}

export interface ServeEntry {
  ownerPreview?: (connectionSignal: AbortSignal) => ReturnType<typeof createOwnerPreviewDaemon>;
  browserTakeover?: BrowserTakeoverHub;
  desktopTakeover?: DesktopTakeoverHub;
  /** The {@link transportKey} of the address this connection opened. */
  key?: string;
  /** Where to open the TCP connection (an edge that forwards to the relay); TLS still names the URL's host. */
  address?: string;
  /** Handshake limit for this address; short while another entry is behind it. */
  handshakeTimeoutMs?: number;
  /** A request here moves a live connection to that entry with the same zero-drop migration a relay restart uses. */
  switch?: EntrySwitch;
  /** The replacement for a requested move could not be opened; the old connection keeps serving. */
  onMigrateFailed?: (targetKey: string) => void;
}

export async function serveConnection(
  websocketUrl: string,
  accessToken: string,
  deviceId: string,
  session: RelaySession | null,
  lease: McpLease | null,
  signal: AbortSignal,
  log: (message: string) => void,
  report: (event: ConnectionEvent) => void = () => undefined,
  maintenance?: MaintenanceGate,
  capabilities?: () => Record<string, unknown> | Promise<Record<string, unknown>> | undefined,
  carry: RelayCarry = createRelayCarry(),
  /** Credentials for the connection a `migrate` frame asks for; defaults to the ones this connection used. */
  migrateGrant: (targetKey?: string) => Promise<{ websocketUrl: string; accessToken: string; key?: string; handshakeTimeoutMs?: number; address?: string }> = async () => ({ websocketUrl, accessToken }),
  /** Internal: this connection is the replacement of a migrating one; it takes over once its capability report is out. */
  migrating = false,
  onReady?: () => void,
  /** Which public entry this connection is on, and how the loop can move it to another one (see entries.ts). */
  entry?: ServeEntry,
): Promise<void> {
  if (signal.aborted) return;
  // The lease this connection serves under, as this computer sees it: the web compares it with its own record.
  const reported = capabilities;
  let closeReported = false;
  capabilities = async () => {
    const lastClose = closeReported ? undefined : carry.lastClose;
    closeReported = true;
    // relayMigrate: the relay may send `migrate` instead of closing with 1012.
    const report = { ...(await reported?.() ?? {}) };
    delete report.ownerHttpPreview;
    return { ...report, ...(entry?.ownerPreview ? { ownerHttpPreview:OWNER_HTTP_PREVIEW_CAPABILITY } : {}), relayMigrate: true, mcpLease: lease ? lease.state() : null, ...(lastClose ? { lastClose } : {}) };
  };
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(websocketUrl, DEVICE_RELAY_PROTOCOL, {
      headers: { authorization: `Bearer ${accessToken}`, "x-frely-device-id": deviceId },
      maxPayload: DEVICE_RELAY_MAX_FRAME_BYTES,
      perMessageDeflate: false,
      handshakeTimeout: entry?.handshakeTimeoutMs ?? 15_000,
      ...(entry?.address ? { createConnection: connectVia(entry.address, websocketUrl.startsWith("wss:")) as never } : {}),
    });
    // Do not switch while completed responses are still buffered for the relay.
    const unregisterOutput = maintenance?.registerProcesses(() => socket.bufferedAmount);
    const { inflight, cancelled } = carry;
    let finished = false;
    const connectedAt = Date.now();
    let heartbeatNonce: Buffer | undefined;
    // Timestamps and the socket error code let a disconnect be attributed (relay timeout, network reset, device stall).
    let lastPingAt = connectedAt;
    let lastPongAt = connectedAt;
    let lastFrameAt = connectedAt;
    let lastInboundAt = connectedAt;
    let socketErrorCode: string | undefined;
    let heartbeatTimedOut = false;
    // Responses written before a ping are delivered once its pong returns (TCP keeps order); then they are no longer kept.
    const pinged = new Map<string, string[]>();
    const ping = () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      heartbeatNonce = randomBytes(16);
      if (carry.unpinged.size > 0) { pinged.set(heartbeatNonce.toString("hex"), [...carry.unpinged]); carry.unpinged.clear(); }
      socket.ping(heartbeatNonce);
    };
    const heartbeat = setInterval(ping, RELAY_PING_MS);
    heartbeat.unref?.();
    // Detects a dead connection (no ping, pong or frame from the relay) instead of waiting for the OS to notice.
    const silenceWatch = setInterval(() => {
      if (Date.now() - lastInboundAt <= RELAY_SILENCE_LIMIT_MS) return;
      diagnostic(log, "relay.heartbeat_timeout", { ageMs: Date.now() - connectedAt, sinceLastPongMs: Date.now() - lastPongAt, sinceLastFrameMs: Date.now() - lastFrameAt, inflight: inflight.size });
      heartbeatTimedOut = true;
      finish(new DeviceTransportConnectionError("Device transport heartbeat timed out.", true));
    }, RELAY_SILENCE_CHECK_MS);
    silenceWatch.unref?.();
    // Device-local MCP servers come and go, so the report is refreshed while connected.
    const capabilityTimer = setInterval(() => { void sendCapabilities(socket, capabilities); }, 60_000);
    capabilityTimer.unref?.();

    // Zero-drop release: the replacement connection is opened and made current before this one is closed.
    let migration: Promise<void> | undefined;
    let migrationReady = false;
    let plannedClose = false;
    let drainTimer: ReturnType<typeof setInterval> | undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    const closeMigrated = (reason: string) => {
      if (plannedClose || finished) return;
      plannedClose = true;
      diagnostic(log, "relay.migrated", { durationMs: Date.now() - migrationStartedAt, inflight: ownInflight() });
      socket.close(1000, "migrated");
    };
    let migrationStartedAt = 0;
    const ownInflight = () => { let count = 0; for (const item of inflight.values()) if (item.socket === socket) count++; return count; };
    const takeoverConnection = new AbortController();
    const ownerPreview = entry?.ownerPreview?.(takeoverConnection.signal);
    const previewInflight = new Set<string>();

    const migrate = (targetKey?: string) => {
      if (migration) return;
      migrationStartedAt = Date.now();
      let ready: () => void = () => undefined;
      const started = new Promise<void>((resolve) => { ready = resolve; });
      migration = (async () => {
        const next = await migrateGrant(targetKey);
        await serveConnection(next.websocketUrl, next.accessToken, deviceId, session, lease, signal, log, report, maintenance, reported, carry, migrateGrant, true, ready, {
          ...(next.key !== undefined ? { key: next.key } : {}),
          ...(next.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: next.handshakeTimeoutMs } : {}),
          ...(next.address !== undefined ? { address: next.address } : {}),
          ...(entry?.switch ? { switch: entry.switch } : {}),
          ...(entry?.ownerPreview ? { ownerPreview:entry.ownerPreview } : {}),
          ...(entry?.browserTakeover ? { browserTakeover: entry.browserTakeover } : {}),
          ...(entry?.desktopTakeover ? { desktopTakeover: entry.desktopTakeover } : {}),
          ...(entry?.onMigrateFailed ? { onMigrateFailed: entry.onMigrateFailed } : {}),
        });
      })();
      const current = migration;
      void started.then(() => {
        if (finished || migration !== current) return;
        migrationReady = true;
        takeoverConnection.abort();
        drainTimer = setInterval(() => { if (ownInflight() === 0) closeMigrated("drained"); }, RELAY_MIGRATE_DRAIN_CHECK_MS);
        drainTimer.unref?.();
        capTimer = setTimeout(() => closeMigrated("drain_cap"), RELAY_MIGRATE_DRAIN_CAP_MS);
        capTimer.unref?.();
      });
      current.then(() => { if (migrationReady) finish(); }, (error) => {
        if (migrationReady) { finish(error); return; }
        // The replacement never came up: keep serving here; the old relay closes with 1012 later and the usual retry applies.
        diagnostic(log, "relay.migrate_failed", { durationMs: Date.now() - migrationStartedAt }, error);
        if (targetKey !== undefined) entry?.onMigrateFailed?.(targetKey);
        if (migration === current) migration = undefined;
      });
    };

    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      takeoverConnection.abort();
      if (!error) diagnostic(log, "relay.closed", { durationMs: Date.now() - connectedAt });
      else if (!signal.aborted) {
        const at = Date.now();
        carry.lastClose = {
          ...(error instanceof DeviceTransportConnectionError && error.closeCode !== undefined ? { closeCode: error.closeCode } : {}),
          ...(socketErrorCode ? { errorCode: socketErrorCode } : {}),
          ...(heartbeatTimedOut ? { heartbeatTimeout: true } : {}),
          durationMs: at - connectedAt,
        };
        diagnostic(log, "relay.socket_closed", {
          ...(error instanceof DeviceTransportConnectionError && error.closeCode !== undefined ? { closeCode: error.closeCode } : {}),
          ...(socketErrorCode ? { socketErrorCode } : {}),
          ageMs: at - connectedAt, sinceLastPingMs: at - lastPingAt, sinceLastPongMs: at - lastPongAt, sinceLastFrameMs: at - lastFrameAt,
          inflight: inflight.size,
        });
      }
      unregisterOutput?.();
      clearInterval(heartbeat);
      clearInterval(silenceWatch);
      clearInterval(capabilityTimer);
      if (drainTimer) clearInterval(drainTimer);
      if (capTimer) clearTimeout(capTimer);
      unsubscribeSwitch?.();
      if (carry.socket === socket) carry.socket = undefined;
      // MCP commands keep running when only the connection dropped (same lease, not stopping); their results go out on the next one.
      const keepMcp = !signal.aborted && session !== null && lease !== null && !lease.controller.signal.aborted;
      // Requests that arrived on another connection that is still open (the old or the new side of a migrate) are not ours to cancel.
      const own = [...inflight].filter(([, item]) => item.socket === socket || item.socket?.readyState !== WebSocket.OPEN);
      const carried = keepMcp ? own.filter(([, item]) => item.request.method === "mcp" && !item.controller.signal.aborted).length : 0;
      if (carried > 0) diagnostic(log, "relay.inflight_carried", { inflight: carried, durationMs: Date.now() - connectedAt });
      // The relay answers these callers with "cancelled"; a retry here could repeat a mutation, so only record them.
      if (own.length > carried) diagnostic(log, "relay.inflight_cancelled", { inflight: own.length - carried, durationMs: Date.now() - connectedAt }, error);
      for (const [id, item] of own) {
        if (keepMcp && item.request.method === "mcp") continue;
        cancelled.add(id);
        item.controller.abort();
        if (item.request.method === "mcp") session?.cancel(id);
      }
      signal.removeEventListener("abort", onAbort);
      lease?.controller.signal.removeEventListener("abort", onLeaseAbort);
      socket.removeAllListeners();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate();
      // After a migrate this connection's outcome is the replacement's: the loop must not start a third one.
      if (migration) migration.then(resolve, reject);
      else if (error) reject(error); else resolve();
    };
    const onAbort = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });

    // The relay learns at once why this computer stopped, instead of at the next periodic report.
    const onLeaseAbort = () => { takeoverConnection.abort(); report({ type: "mcp_disabled" }); void sendCapabilities(socket, capabilities); };
    lease?.controller.signal.addEventListener("abort", onLeaseAbort, { once: true });
    // The loop asks for a move (an entry that was down is back): only a connection that is up, not already moving, and not on that entry acts.
    let active = false;
    const unsubscribeSwitch = entry?.switch?.subscribe((key) => { if (active && !finished && !migration && key !== entry.key) migrate(key); });
    // Frames never enter the response outbox or move to a replacement socket.
    const publishTakeover: TakeoverPublisher = (tab, jpeg) => {
      if (!lease || !active || finished || signal.aborted || takeoverConnection.signal.aborted || tab.signal.aborted || carry.socket !== socket ||
          socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 0 || !isTakeoverJpeg(jpeg)) return false;
      const now = Date.now();
      if (!Number.isFinite(tab.expiresAt) || tab.expiresAt <= now || tab.expiresAt - now > DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS) return false;
      try {
        lease.assert();
        if (!tab.isCurrent() || tab.signal.aborted) return false;
        socket.send(encodeDeviceRelayEnvelope({ protocol: DEVICE_RELAY_PROTOCOL, type: "browser_takeover_frame", id: tab.id, data: Buffer.from(jpeg).toString("base64url") }));
        return true;
      } catch { return false; } // No logs, retry or queue for screenshots.
    };
    // Desktop video: same rules as browser frames, and a frame is skipped while the socket is still sending earlier data.
    const publishDesktop = (tab: { id: string; expiresAt: number; signal: AbortSignal; isCurrent: () => boolean }, frame: Uint8Array): boolean => {
      if (!lease || !active || finished || signal.aborted || takeoverConnection.signal.aborted || tab.signal.aborted || carry.socket !== socket ||
          socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 0 || !isDesktopVideoFrame(frame)) return false;
      const now = Date.now();
      if (!Number.isFinite(tab.expiresAt) || tab.expiresAt <= now || tab.expiresAt - now > DESKTOP_TAKEOVER_MAX_LEASE_MS) return false;
      try {
        lease.assert();
        if (!tab.isCurrent() || tab.signal.aborted) return false;
        socket.send(encodeDeviceRelayEnvelope({ protocol: DEVICE_RELAY_PROTOCOL, type: "desktop_takeover_frame", id: tab.id, data: Buffer.from(frame).toString("base64url") }));
        return true;
      } catch { return false; }
    };
    const opened = () => {
      active = true;
      carry.socket = socket;
      flushOutbox(carry, socket, log);
      diagnostic(log, "relay.connected");
      report({ type: "connected" });
      if (lease?.controller.signal.aborted) report({ type: "mcp_disabled" });
      if (!migrating) void sendCapabilities(socket, capabilities);
      ping();
      onReady?.();
      // A migrating replacement attaches too: its link replaces the old one here, before the old
      // connection's takeover signal aborts, and the hubs only clear a link that is still theirs.
      if (lease?.state().active) {
        const endTakeover = (id: string) => {
          if (finished || takeoverConnection.signal.aborted || carry.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
          try { socket.send(encodeDeviceRelayEnvelope({ protocol: DEVICE_RELAY_PROTOCOL, type: "browser_takeover_end", id })); } catch { /* the relay also ends it at expiry */ }
        };
        try { entry?.browserTakeover?.attach({ publish: publishTakeover, end: endTakeover, connection: takeoverConnection.signal }); } catch { /* An optional hub cannot interrupt the device connection. */ }
        const endDesktop = (id: string) => {
          if (finished || takeoverConnection.signal.aborted || carry.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
          try { socket.send(encodeDeviceRelayEnvelope({ protocol: DEVICE_RELAY_PROTOCOL, type: "desktop_takeover_end", id })); } catch { /* the relay also ends it at expiry */ }
        };
        try { entry?.desktopTakeover?.attach({ publish: publishDesktop, end: endDesktop, connection: takeoverConnection.signal }); } catch { /* An optional hub cannot interrupt the device connection. */ }
      }
    };
    socket.once("open", () => {
      // A replacement announces itself before it takes any traffic from the old connection.
      if (migrating) void sendCapabilities(socket, capabilities).then(() => { if (!finished) opened(); });
      else opened();
    });
    socket.on("ping", () => { lastPingAt = lastInboundAt = Date.now(); });
    socket.on("pong", (data: Buffer) => {
      lastPongAt = lastInboundAt = Date.now();
      const acknowledged = pinged.get(data.toString("hex"));
      if (acknowledged) { pinged.delete(data.toString("hex")); for (const id of acknowledged) carry.unacked.delete(id); }
      if (heartbeatNonce && data.equals(heartbeatNonce)) { heartbeatNonce = undefined; report({ type: "heartbeat" }); }
    });
    socket.once("error", (socketError: unknown) => {
      const code = socketError instanceof Error && "code" in socketError && typeof socketError.code === "string" ? socketError.code : undefined;
      socketErrorCode = code;
      finish(new DeviceTransportConnectionError("Device transport WebSocket failed.", true));
    });
    socket.once("close", (code, reason) => {
      if (signal.aborted || plannedClose) finish();
      else finish(closedTransportError(code, reason));
    });
    socket.on("message", (data) => {
      lastFrameAt = lastInboundAt = Date.now();
      // WebSocket peers may deliver the same JSON envelope as either a text
      // or a binary frame. `rawDataBuffer` normalizes both forms before the
      // protocol validator parses the JSON.
      void handleFrame(rawDataBuffer(data), socket, carry, session, lease, log, maintenance, capabilities, migrate, active && !takeoverConnection.signal.aborted ? entry?.browserTakeover : undefined, active && !takeoverConnection.signal.aborted ? entry?.desktopTakeover : undefined, active && !takeoverConnection.signal.aborted ? ownerPreview : undefined,previewInflight).catch((error) => { diagnostic(log, "relay.frame_failed", {}, error); finish(error); });
    });
  });
}

async function handleFrame(
  data: Buffer,
  socket: WebSocket,
  carry: RelayCarry,
  session: RelaySession | null,
  lease: McpLease | null,
  log: DiagnosticLog,
  maintenance?: MaintenanceGate,
  capabilitiesSource?: () => Record<string, unknown> | Promise<Record<string, unknown>> | undefined,
  onMigrate?: () => void,
  takeover?: BrowserTakeoverHub,
  desktop?: DesktopTakeoverHub,
  preview?: ReturnType<typeof createOwnerPreviewDaemon>,
  previewInflight = new Set<string>(),
): Promise<void> {
  const { inflight, cancelled } = carry;
  const envelope = decodeDeviceRelayEnvelope(data);
  if (envelope.type === "owner_preview_result") return;
  if (envelope.type === "owner_preview_request") {
    if (!preview || carry.socket !== socket || previewInflight.size >= 4 || previewInflight.has(envelope.id)) return;
    previewInflight.add(envelope.id);
    try {
      const response = await preview.handle(envelope.payload).then(value => ({ ok:true, value }), () => ({ ok:false }));
      // Do not log or defer on reconnect: this proof belongs only to the exact socket generation.
      if (carry.socket === socket && socket.readyState === WebSocket.OPEN)
        await sendAsync(socket,{protocol:DEVICE_RELAY_PROTOCOL,type:"owner_preview_result",id:envelope.id,payload:response}).catch(()=>undefined);
    } finally { previewInflight.delete(envelope.id); }
    return;
  }
  if (envelope.type === "browser_takeover_input") { takeover?.receive({ type: "input", id: envelope.id, input: envelope.input }); return; }
  if (envelope.type === "browser_takeover_stop") { takeover?.receive({ type: "stop", id: envelope.id }); return; }
  if (envelope.type === "browser_takeover_end" || envelope.type === "browser_takeover_frame") return;
  if (envelope.type === "desktop_takeover_input") { desktop?.receive({ type: "input", id: envelope.id, input: envelope.input }); return; }
  if (envelope.type === "desktop_takeover_stop") { desktop?.receive({ type: "stop", id: envelope.id }); return; }
  if (envelope.type === "desktop_takeover_end" || envelope.type === "desktop_takeover_frame") return;
  if (envelope.type === "mcp_disabled") {
    if (lease?.authorizationId === envelope.id) { lease.close(); await session?.close(); }
    return;
  }
  if (envelope.type === "upgrade") {
    // The result is not a response: the console reads it from the capability report, which is refreshed here and after the run.
    void activeUpgrader?.runOnce().finally(() => sendCapabilities(socket, capabilitiesSource));
    void sendCapabilities(socket, capabilitiesSource);
    return;
  }
  if (envelope.type === "migrate") { onMigrate?.(); return; }
  if (envelope.type === "cancel") {
    carry.outbox.delete(envelope.id);
    carry.unacked.delete(envelope.id);
    const item = inflight.get(envelope.id);
    if (item) {
      cancelled.add(envelope.id);
      item.controller.abort();
      if (item.request.method === "mcp") session?.cancel(envelope.id);
    }
    return;
  }
  if (envelope.type !== "request") return;
  if (inflight.has(envelope.id)) { diagnostic(log, "relay.request_rejected", { requestId: envelope.id }, new Error("Duplicate Device Relay request id.")); send(socket, errorResponse(envelope.id, "duplicate_request", "Duplicate Device Relay request id."), log); return; }
  if (inflight.size >= DEVICE_RELAY_DEFAULT_MAX_INFLIGHT) { diagnostic(log, "relay.request_rejected", { requestId: envelope.id }); send(socket, errorResponse(envelope.id, "inflight_limit", "Device Relay request window is full."), log); return; }
  let release: (() => void) | undefined;
  // device_admin is left out of the gate: its upgrade waits for the gate to go idle, so counting the call itself would
  // make it always busy, and its doctor stays readable while an update pauses admission. The hub's owner-stamp check
  // is what keeps an agent from using the exemption.
  const gateExempt = envelope.method === "mcp" && isDeviceAdminToolCall(envelope.payload);
  try { release = gateExempt ? undefined : maintenance?.enter(); }
  catch { send(socket, errorResponse(envelope.id, "upgrade_in_progress", "Frely is preparing an update. Retry after it completes."), log); return; }
  const controller = new AbortController();
  inflight.set(envelope.id, { request: envelope, controller, socket });
  const operation = envelope.method === "provider"
    ? executeProviderRequest(envelope, socket, controller.signal, cancelled, log)
    : executeMcpRequest(envelope, session, lease, log).then((payload) => {
        if (!cancelled.has(envelope.id)) deliverResponse(carry, { protocol: DEVICE_RELAY_PROTOCOL, type: "response", id: envelope.id, ok: true, payload }, log);
      });
  void operation.catch((error) => {
    diagnostic(log, "relay.request_failed", { requestId: envelope.id, ...(envelope.method === "mcp" ? mcpDiagnosticContext(envelope.payload) : {}) }, error);
    if (!cancelled.has(envelope.id)) {
      const failure = errorResponse(envelope.id, relayErrorCode(envelope.method), safeMessage(error));
      if (envelope.method === "mcp") deliverResponse(carry, failure, log); else send(socket, failure, log);
    }
  }).finally(() => {
    release?.();
    inflight.delete(envelope.id);
    cancelled.delete(envelope.id);
  });
}

async function executeMcpRequest(request: DeviceRelayRequest, session: RelaySession | null, lease: McpLease | null, log?: DiagnosticLog): Promise<unknown> {
  if (!session || !lease || request.authorizationId !== lease.authorizationId) throw new Error("MCP execution authorization is missing or mismatched.");
  lease.assert();
  // The local lock of the three-state remote link is checked on every request, so `frely link off` takes effect at once.
  if (await remoteLocked()) throw new Error("Remote control is turned off on this computer. Run `frely link on` on it to allow it again.");
  // Observation only (plan P1): count whether the signed approvals riding on this request verify; never blocks.
  await observeApprovals(request.payload, log);
  return session.execute(request.payload, request.id, request.toolsets, request.localMcps, request.localSkillAccess);
}

function relayErrorCode(method: string): string {
  if (method === "mcp") return "mcp_execution_failed";
  return "provider_execution_failed";
}

async function executeProviderRequest(request: DeviceRelayRequest, socket: WebSocket, signal: AbortSignal, cancelled: Set<string>, log: DiagnosticLog): Promise<void> {
  const opened = await openLocalProviderRequest(request.payload, signal);
  try { await forwardProviderResponse(opened, request, socket, signal, cancelled, log); } finally { await opened.release?.(); }
}

async function forwardProviderResponse(opened: Awaited<ReturnType<typeof openLocalProviderRequest>>, request: DeviceRelayRequest, socket: WebSocket, signal: AbortSignal, cancelled: Set<string>, log: DiagnosticLog): Promise<void> {
  if (opened.contentType !== "text/event-stream") {
    const body = await readLocalProviderBody(opened.response);
    if (!cancelled.has(request.id)) send(socket, {
      protocol: DEVICE_RELAY_PROTOCOL, type: "response", id: request.id, ok: true,
      payload: { status: opened.status, contentType: opened.contentType, body },
    }, log);
    return;
  }
  if (cancelled.has(request.id)) return;
  await sendAsync(socket, { protocol: DEVICE_RELAY_PROTOCOL, type: "stream_start", id: request.id, status: opened.status, contentType: opened.contentType });
  const reader = opened.response.body?.getReader();
  if (!reader) {
    await sendAsync(socket, { protocol: DEVICE_RELAY_PROTOCOL, type: "stream_end", id: request.id });
    return;
  }
  let completed = false;
  try {
    completed = await forwardCoalesced(
      reader,
      (piece) => sendAsync(socket, { protocol: DEVICE_RELAY_PROTOCOL, type: "stream_chunk", id: request.id, data: Buffer.from(piece).toString("base64url") }),
      () => cancelled.has(request.id),
    );
  } catch (error) {
    if (signal.aborted || cancelled.has(request.id)) return;
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (completed && !cancelled.has(request.id) && socket.readyState === WebSocket.OPEN) {
    await sendAsync(socket, { protocol: DEVICE_RELAY_PROTOCOL, type: "stream_end", id: request.id });
  }
}

/** True when the envelope itself went out; false when the socket was not open or only the too-large fallback was sent. */
function send(socket: WebSocket, envelope: DeviceRelayEnvelope, log: DiagnosticLog): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try { socket.send(encodeDeviceRelayEnvelope(envelope)); return true; }
  catch (error) {
    diagnostic(log, "relay.response_failed", { requestId: envelope.id }, error);
    if (envelope.type !== "response") return false;
    const fallback = errorResponse(envelope.id, "response_too_large", "Device Relay response exceeds the frame limit.");
    socket.send(encodeDeviceRelayEnvelope(fallback));
    return false;
  }
}

async function sendAsync(socket: WebSocket, envelope: DeviceRelayEnvelope): Promise<void> {
  if (socket.readyState !== WebSocket.OPEN) throw new Error("Device Relay connection is not open.");
  const encoded = encodeDeviceRelayEnvelope(envelope);
  await new Promise<void>((resolve, reject) => {
    socket.send(encoded, (error) => error ? reject(error) : resolve());
  });
}

const CAPABILITIES_MAX_BYTES = 4096;

/** Best-effort capability report; relay-side rejection must never drop the connection. */
async function sendCapabilities(socket: WebSocket, capabilities?: () => Record<string, unknown> | Promise<Record<string, unknown>> | undefined): Promise<void> {
  try {
    const report: Record<string, unknown> = { ...(await capabilities?.() ?? {}) };
    if (socket.readyState !== WebSocket.OPEN) return;
    // The relay closes the connection on a report over 4 KB: drop the diagnostic fields first, and send nothing rather than too much.
    const size = () => Buffer.byteLength(JSON.stringify(report));
    if (size() > CAPABILITIES_MAX_BYTES) { delete report.instance; delete report.mcpLease; delete report.lastClose; }
    if (size() > CAPABILITIES_MAX_BYTES) return;
    socket.send(encodeDeviceRelayEnvelope({ protocol: DEVICE_RELAY_PROTOCOL, type: "device_capabilities", id: `caps_${randomBytes(8).toString("hex")}`, capabilities: report }));
  } catch {
    // Older relays reject unknown frames; capability reporting is advisory only.
  }
}

function errorResponse(id: string, code: string, message: string): DeviceRelayResponse {
  return { protocol: DEVICE_RELAY_PROTOCOL, type: "response", id, ok: false, error: { code: code.slice(0, 64), message: message.slice(0, 512) } };
}
function rawDataBuffer(data: RawData): Buffer { if (Buffer.isBuffer(data)) return data; if (data instanceof ArrayBuffer) return Buffer.from(data); return Buffer.concat(data); }
function safeMessage(error: unknown): string { return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/gu, " ").slice(0, 240); }
/** Sleeps for `ms`, ending early on abort or when `retryNow` fires (frely doctor asks a disconnected service to retry once). */
async function wait(ms: number, signal: AbortSignal, retryNow?: RetryNow): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms); const onAbort = () => done();
    function done() { clearTimeout(timer); signal.removeEventListener("abort", onAbort); retryNow?.cancel(done); resolve(); }
    signal.addEventListener("abort", onAbort, { once: true });
    retryNow?.arm(done);
  });
}

/** Lets a signal cut the current reconnect delay short. It does not reset the backoff and is ignored while connected. */
export const RETRY_NOW_SIGNAL = "SIGUSR2";
export interface RetryNow { arm(fn: () => void): void; cancel(fn: () => void): void }
export function createRetryNow(signal: AbortSignal, platform: NodeJS.Platform = process.platform, proc: Pick<NodeJS.Process, "on" | "off"> = process): RetryNow {
  let waiting: (() => void) | undefined;
  if (platform !== "win32") {
    const handler = () => { const fn = waiting; waiting = undefined; fn?.(); };
    proc.on(RETRY_NOW_SIGNAL, handler);
    signal.addEventListener("abort", () => proc.off(RETRY_NOW_SIGNAL, handler), { once: true });
  }
  return { arm: (fn) => { waiting = fn; }, cancel: (fn) => { if (waiting === fn) waiting = undefined; } };
}

export const LOGIN_RECHECK_MS = 60_000;

/**
 * After the login expired: wait for the stored login to change (a new `frely login`), verify it, then reconnect so a fresh lease is made.
 * The expired login is never sent again, so a signed-out computer does not keep posting a dead refresh token.
 */
export async function resumeAfterLogin(input: {
  failed: string | null; fingerprint: () => Promise<string | null>; check: () => Promise<unknown>;
  signal: AbortSignal; reconnect: () => void; log: DiagnosticLog; intervalMs?: number;
}): Promise<void> {
  let failed = input.failed;
  while (!input.signal.aborted) {
    await wait(input.intervalMs ?? LOGIN_RECHECK_MS, input.signal);
    if (input.signal.aborted) return;
    const current = await input.fingerprint().catch(() => null);
    if (current === null || current === failed) continue;
    try {
      await input.check();
    } catch (error) {
      if (isLoginFailure(error)) { failed = current; continue; }
      // Another definitive answer (authorization changed or expired) is not fixed by a login; an outage is retried next round.
      if (isDefinitiveAuthorizationFailure(error)) return;
      continue;
    }
    diagnostic(input.log, "relay.login_restored");
    input.log("Frely login is valid again; remote control resumes.");
    input.reconnect();
    return;
  }
}

/**
 * Direct to Device Relay first, so a web app outage does not stop reconnecting. A relay that predates the
 * direct endpoint (404/405) gets the previous flow: login and authorization checked up front, grant via the web app.
 * With the direct grant the same checks run in the background and stop the session only on a definitive answer.
 */
async function obtainGrant(
  device: Awaited<ReturnType<typeof ensureDevice>>,
  authorization: Awaited<ReturnType<typeof requireLocalMcpAuthorization>> | null,
  lease: McpLease | null,
  workspace: string | undefined,
  log: (message: string) => void,
  turn?: AbortController,
): Promise<ConnectionGrant> {
  if (authorization) {
    const direct = await directConnectionGrant(device, { authorizationId: authorization.grant.id, mcpResource: authorization.mcpResource, sign: authorization.sign });
    if (direct) {
      // The direct grant skips the web app, so the trust chain is pulled here too (best effort, never blocks the connection).
      void refreshAccountTrust({ relayUrl: device.relayUrl, userId: device.userId });
      const check = () => requireMcpAuthorization(workspace);
      // Read before the check, so a login made while it runs still counts as a change.
      const loginBefore = storedLoginFingerprint().catch(() => null);
      void check().then(() => { if (lease) lease.loginExpired = false; }, async (error: unknown) => {
        diagnostic(log, "relay.background_check_failed", {}, error);
        if (!isDefinitiveAuthorizationFailure(error)) return;
        if (!lease || !isLoginFailure(error)) { lease?.close(); return; }
        if (isLoginRefusedByServer(error)) {
          // The relay verified the device key and the signed MCP authorization for this connection and rechecks them itself;
          // a login the server no longer renews takes nothing away from that, so remote control keeps running and the state is only reported.
          lease.loginExpired = true;
          log("Frely login expired on this computer. Remote control keeps working; run `frely login` to use frely commands here again.");
          return;
        }
        // No login is stored here (the owner signed out on this computer): stop, say why, and come back once they sign in.
        lease.close("login_expired");
        log("Frely login expired on this computer, so remote commands are paused. Run `frely login`; remote control resumes by itself within a minute.");
        if (turn) await resumeAfterLogin({ failed: await loginBefore, fingerprint: storedLoginFingerprint, check, signal: turn.signal, reconnect: () => turn.abort(), log });
      });
      return direct;
    }
    await requireMcpAuthorization(workspace);
  }
  return await connectionGrant(device, authorization ? { authorizationId: authorization.grant.id, sign: authorization.sign } : undefined);
}
