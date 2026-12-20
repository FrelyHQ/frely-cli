import { VERSION } from "../version.js";
import type { UpgradeOutcome } from "../update/upgrade.js";

/**
 * The daemon's side of the relay-made `device_admin` tool: the relay's `device` tool (action=upgrade|doctor) forwards here so an
 * authorized client can upgrade or diagnose this computer without running `frely self update` through the command sandbox (whose
 * private maintenance socket is protected). Never listed for agents: every call must carry the relay's owner-channel stamp in
 * `_meta` (see `requireDeviceAdminProof`), the same level as the `port_share` owner proof; an AI client naming this tool
 * directly has no stamp (the relay strips the key from client calls) and is refused.
 */
export const DEVICE_ADMIN_TOOL = "device_admin";
/**
 * The relay's owner-channel stamp, bound to exactly one action: `{ approvalId, action, deviceId? }`. The relay strips this key
 * from client calls and sets it only on calls it authorized itself (its `device` tool), so its presence is what separates the
 * owner channel from an agent naming `device_admin` directly.
 */
export const DEVICE_ADMIN_META_KEY = "frely/deviceAdmin";

export type DeviceAdminAction = "upgrade" | "doctor";

/** One run of the daemon's own upgrader (`Upgrader.runOnce`), or why it cannot run here at all. */
export interface DeviceUpgradeRun {
  outcome: UpgradeOutcome | "unsupported_service";
  /** The release the run aimed at, when it got far enough to learn one. */
  target?: string;
  /** The manual update command for a package-manager installation. */
  command?: string;
}

/** The slice of the `frely doctor` report (`diagnostics.ts`) this tool reshapes; kept structural so no import cycle forms. */
export interface DoctorReportLike {
  ok: boolean;
  version: string;
  checkedAt: string;
  summary: Record<string, string>;
  checks: Array<{ name: string; ok: boolean; detail: string; status: string }>;
  update: {
    state: string;
    currentVersion: string;
    latestVersion?: string;
    message: string;
    installation: { method: string };
  };
}

export interface DeviceAdminDeps {
  /** Runs the service's own signed upgrade once; `busy` must be answerable without side effects so the hub can wait and retry. */
  upgrade: () => Promise<DeviceUpgradeRun>;
  /** The `frely doctor` report, summary mode. */
  doctor: () => Promise<DoctorReportLike>;
  /** The last upgrade attempt's status, for the doctor answer; omitted when unknown. */
  lastUpgrade?: () => unknown;
  /** This process's version. */
  version?: string;
  /** This device's id: a stamp or routing argument naming another device is refused instead of acting on the wrong computer. */
  deviceId?: string;
  /** How long an upgrade waits for other work on this device to finish before answering `busy`. */
  busyWaitMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DeviceAdminHub {
  handle(args: Record<string, unknown>, meta: unknown, signal: AbortSignal): Promise<unknown>;
}

const DEFAULT_BUSY_WAIT_MS = 20_000;
const BUSY_POLL_MS = 1_000;

function requireDeviceAdminProof(meta: unknown, action: DeviceAdminAction, deviceId?: string): void {
  const fail = (): never => {
    throw new Error("device_admin is only available through Frely's device tool on the owner channel; it cannot be called directly.");
  };
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[DEVICE_ADMIN_META_KEY] : undefined;
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return fail();
  const fields = proof as Record<string, unknown>;
  if (typeof fields.approvalId !== "string" || !fields.approvalId || fields.approvalId.length > 128 || fields.action !== action) return fail();
  // A stamp minted for another tool's target (a share, a workspace) must never replay here.
  if (fields.url !== undefined || fields.port !== undefined || fields.path !== undefined || fields.id !== undefined || fields.type !== undefined) return fail();
  if (fields.deviceId !== undefined && (typeof fields.deviceId !== "string" || (deviceId !== undefined && fields.deviceId !== deviceId))) return fail();
}

/**
 * Whether a relay MCP payload is a `device_admin` call. The relay client and the MCP runtime use this to leave the call out of
 * the maintenance gate: the upgrade it starts waits for the gate to go idle, so counting the call itself would make every
 * upgrade answer `busy`. Naming the tool earns nothing else — the hub still refuses a call without the owner stamp.
 */
export function isDeviceAdminToolCall(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  if (record.method !== "tools/call") return false;
  const params = record.params && typeof record.params === "object" ? record.params as Record<string, unknown> : undefined;
  return params?.name === DEVICE_ADMIN_TOOL;
}

export interface DeviceUpgradeResult {
  ok: boolean;
  state: DeviceUpgradeRun["outcome"];
  fromVersion: string;
  toVersion: string;
  /** True only once this daemon process itself runs the new version; an installed update switches by restarting, so this stays false in the answer that installed it. */
  daemonSwitched: boolean;
  message: string;
  command?: string;
}

function upgradeResult(run: DeviceUpgradeRun, fromVersion: string): DeviceUpgradeResult {
  const toVersion = run.target ?? fromVersion;
  switch (run.outcome) {
    case "current":
      return { ok: true, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: `Frely ${fromVersion} is already up to date.` };
    case "updated":
      return { ok: true, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: `Frely ${toVersion} is installed and verified. The background service now restarts into it on its own, so this connection may drop briefly; check the device version again in a few seconds.` };
    case "pending_restart":
      return { ok: true, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: `Frely ${toVersion} is downloaded and verified, but the running executable is held (Windows). The swap finishes at the next service start (a sign-in or a restart).` };
    case "busy":
      return { ok: false, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: "This device is busy with other work, so nothing was changed. Retry the upgrade once its tasks finish." };
    case "manual":
      return { ok: false, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: `Frely ${toVersion} is available, but this installation is managed by a package manager, which a remote request never drives. Run the command on the computer itself.`, ...(run.command ? { command: run.command } : {}) };
    case "unsupported":
      return { ok: false, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: "This installation cannot upgrade itself remotely. Update Frely on the computer itself, then run frely doctor." };
    case "unsupported_service":
      return { ok: false, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: "This device is not running as the managed background service, so it cannot upgrade itself. Run frely self update on the computer itself." };
    case "failed":
      return { ok: false, state: run.outcome, fromVersion, toVersion, daemonSwitched: false, message: `The upgrade to Frely ${toVersion} failed and nothing was switched. Run frely doctor on the computer for details, then retry.` };
  }
}

/** The doctor answer: the `frely doctor` summary, minus what an agent must not learn (the account email, local paths). */
function doctorResult(report: DoctorReportLike, lastUpgrade: unknown): Record<string, unknown> {
  const summary: Record<string, string> = { ...report.summary };
  if (summary.account !== undefined && summary.account.endsWith("(stored)")) summary.account = "Configured (stored)";
  if (summary.installation !== undefined) summary.installation = report.update.installation.method;
  const checks = report.checks.map((check) => {
    if (check.name === "account" && check.status === "pass") return { ...check, detail: "Configured; stored, not checked online" };
    if (check.name === "installation") return { ...check, detail: report.update.installation.method };
    return check;
  });
  return {
    ok: report.ok,
    version: report.version,
    checkedAt: report.checkedAt,
    daemon: summary.service ?? "Unknown",
    connection: summary.connection ?? "Unknown",
    update: {
      state: report.update.state,
      currentVersion: report.update.currentVersion,
      ...(report.update.latestVersion ? { latestVersion: report.update.latestVersion } : {}),
      installation: report.update.installation.method,
      message: report.update.message,
    },
    ...(lastUpgrade !== undefined ? { lastUpgrade } : {}),
    summary,
    checks,
  };
}

export function createDeviceAdminHub(deps: DeviceAdminDeps): DeviceAdminHub {
  const version = deps.version ?? VERSION;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  // Concurrent upgrade calls (a relay retry, two clients) share one run; after a swap this process is about to be replaced,
  // so a repeat answers the same result instead of installing the same release again from the old version's point of view.
  let inflight: Promise<DeviceUpgradeResult> | undefined;
  let swapped: DeviceUpgradeResult | undefined;

  const runUpgrade = async (): Promise<DeviceUpgradeResult> => {
    const deadline = now() + (deps.busyWaitMs ?? DEFAULT_BUSY_WAIT_MS);
    for (;;) {
      const run = await deps.upgrade();
      if (run.outcome !== "busy" || now() >= deadline) return upgradeResult(run, version);
      await sleep(Math.min(BUSY_POLL_MS, Math.max(0, deadline - now())));
    }
  };

  return {
    async handle(args, meta, signal) {
      const action = args.action;
      if (action !== "upgrade" && action !== "doctor") throw new Error("action must be one of upgrade, doctor.");
      for (const key of Object.keys(args)) {
        if (key !== "action" && key !== "device") throw new Error(`device_admin takes only action; ${key} is not accepted.`);
      }
      if (args.device !== undefined && (typeof args.device !== "string" || (deps.deviceId !== undefined && args.device !== deps.deviceId))) {
        throw new Error("This device_admin call was routed to a different device.");
      }
      requireDeviceAdminProof(meta, action, deps.deviceId);
      signal.throwIfAborted();
      if (action === "doctor") {
        const report = await deps.doctor();
        let lastUpgrade: unknown;
        try { lastUpgrade = deps.lastUpgrade?.(); } catch { lastUpgrade = undefined; }
        return doctorResult(report, lastUpgrade);
      }
      if (swapped) return swapped;
      inflight ??= runUpgrade().then((result) => {
        if (result.state === "updated" || result.state === "pending_restart") swapped = result;
        return result;
      }).finally(() => { inflight = undefined; });
      // The upgrade outlives a cancelled call: it is already installing, and abandoning the wait must not abandon the swap.
      return inflight;
    },
  };
}
