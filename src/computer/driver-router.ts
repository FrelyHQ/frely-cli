/**
 * External computer-use driver routing: pure decision logic, no I/O.
 *
 * Cua Driver and OCU (open-computer-use) are both externally installed;
 * Frely discovers, onboards and routes between them under one unified
 * computer tool surface:
 *  - unlocked: prefer Cua (faster, smaller snapshots, background input);
 *  - locked: OCU Locked Use (Cua has none; it refuses with screen_locked);
 *  - one driver only: degrade to it (locked + Cua only -> screen_locked);
 *  - none usable: structured error with executable guidance, never a
 *    silent install and never a masked refusal reason.
 *
 * Task stickiness: a bound driver that is still usable stays bound unless
 * the lock state transitions (lock -> OCU, unlock -> back to Cua), so the
 * boundary does not flap. Switching mid-task invalidates every element
 * token/index from the old driver: decisions say so explicitly
 * (requiresResnapshot / invalidatesReferences) and the caller must take a
 * fresh snapshot and resume from a task checkpoint.
 *
 * Unknown lock state is conservative: try Cua (it refuses locked screens
 * explicitly, never silently misacts); if it reports screen_locked the
 * caller re-routes with lockState "locked". A task already bound to OCU
 * stays on OCU while unknown, since OCU runs locked or not.
 */

export type DriverId = "cua" | "ocu";
export type LockState = "locked" | "unlocked" | "unknown";

export interface DriverPermissions {
  accessibility?: boolean;
  screenRecording?: boolean;
}

export interface DriverStatus {
  driver: DriverId;
  installed: boolean;
  /** Semver string when known; undefined when detection could not read it. */
  version?: string;
  /** Owner-approved enablement (device.local_mcp enable). */
  enabled: boolean;
  /** undefined = unknown (not a blocker; runtime refusal surfaces it). */
  daemonRunning?: boolean;
  permissions: DriverPermissions;
  binary?: string;
  /** OCU only: Locked Use lease readiness. ready undefined = unknown
   * (dispatch anyway; the toolset's lease guidance covers failure);
   * ready false = known not ready (not enabled/available, blockers, or
   * the current lock episode's lease already failed into
   * awaitingManualUnlock), so a locked call would be doomed. */
  lockedUse?: { ready?: boolean; detail?: string };
}

/**
 * Version floors (provisional, tighten to the lowest verified release).
 * Cua >= 0.80.0: the 0.20.0 save-sheet blind spot and step latency were
 * fixed around 0.81; 0.86.0 retest verified save sheet + ~0.18s steps.
 * OCU >= 1.1.7: the verified external release (incl. Locked Use); below
 * it is unverified and external verification refuses it.
 */
export const MIN_DRIVER_VERSIONS: Readonly<Record<DriverId, string>> = Object.freeze({
  cua: "0.80.0",
  ocu: "1.1.7",
});

const DRIVER_NAMES: Record<DriverId, string> = { cua: "Cua Driver", ocu: "Open Computer Use" };

export type RouterErrorCode =
  | "screen_locked"
  | "no_driver_installed"
  | "driver_below_min_version"
  | "permission_missing"
  | "driver_not_enabled"
  | "daemon_not_running"
  | "locked_use_not_ready";

export interface DriverIssue {
  driver: DriverId;
  code: RouterErrorCode | "not_installed";
  message: string;
  guidance: string;
}

export interface RouterError {
  code: RouterErrorCode;
  message: string;
  guidance: string;
  driver?: DriverId;
  issues: DriverIssue[];
}

export interface RouteDecision {
  ok: boolean;
  lockState: LockState;
  driver?: DriverId;
  error?: RouterError;
  boundDriver?: DriverId;
  switched: boolean;
  requiresResnapshot: boolean;
  invalidatesReferences: boolean;
  reason: string;
  warnings: string[];
}

export interface DriverAssessment {
  status: DriverStatus;
  usable: boolean;
  issues: DriverIssue[];
  warnings: string[];
}

function versionParts(v: string | undefined): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/u.exec((v ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function versionAtLeast(version: string | undefined, floor: string): boolean {
  const a = versionParts(version);
  const b = versionParts(floor);
  if (!a || !b) return false;
  return a[0]! > b[0]! || (a[0] === b[0] && (a[1]! > b[1]! || (a[1] === b[1] && a[2]! >= b[2]!)));
}

function installGuidance(driver: DriverId): string {
  return driver === "cua"
    ? "Install Cua Driver from its official channel (expected at ~/.local/bin/cua-driver or /Applications/CuaDriver.app), then re-detect; Frely never installs it silently. It still needs owner-approved enablement and its own Accessibility grant."
    : "Install Open Computer Use yourself from its official channel (`npm i -g open-computer-use`, or on macOS `brew tap ifuryst/open-computer-use && brew install open-computer-use`; expected at /Applications/Open Computer Use.app, ~/Applications/Open Computer Use.app or on PATH), then run `frely link computer runtime use external` and re-detect; Frely never downloads or installs it. It still needs owner-approved enablement, its own Accessibility and Screen Recording grants, and Locked Use pre-authorization confirmed before the screen locks.";
}

/**
 * Blocking issues: not installed, unknown/below-floor version, not
 * owner-enabled, daemon known-down, required permission known-missing.
 * Unknown daemon/permission state only warns. Cua can run AX-only, so
 * Screen Recording is required for it only when the task needs screenshots;
 * OCU always attaches screenshots, so it always requires it.
 */
export function evaluateDriver(status: DriverStatus, options: { requiresScreenshot?: boolean } = {}): DriverAssessment {
  const driver = status.driver;
  const name = DRIVER_NAMES[driver];
  const issues: DriverIssue[] = [];
  const warnings: string[] = [];
  if (!status.installed) {
    issues.push({ driver, code: "not_installed", message: `${name} is not installed.`, guidance: installGuidance(driver) });
    return { status, usable: false, issues, warnings };
  }
  const floor = MIN_DRIVER_VERSIONS[driver];
  if (!versionParts(status.version)) {
    issues.push({
      driver, code: "driver_below_min_version",
      message: `${name} version is unknown; cannot verify the ${floor} floor.`,
      guidance: `Upgrade or reinstall ${name} at ${floor} or newer, then re-detect; verify signing identity and existing grants after upgrading.`,
    });
  } else if (!versionAtLeast(status.version, floor)) {
    issues.push({
      driver, code: "driver_below_min_version",
      message: `${name} ${status.version} is below the ${floor} floor; known blind spots (e.g. the save sheet) may be unfixed.`,
      guidance: `Upgrade ${name} to ${floor} or newer, then re-detect; verify signing identity and existing grants after upgrading.`,
    });
  }
  if (!status.enabled) {
    issues.push({
      driver, code: "driver_not_enabled",
      message: `${name} is installed but not enabled (no owner approval).`,
      guidance: "Request enablement through the device.local_mcp enable flow: the agent registers/requests, the owner approves, then re-detect. Enabling only makes this driver usable on this device; it does not widen file or command access.",
    });
  }
  if (status.daemonRunning === false) {
    issues.push({
      driver, code: "daemon_not_running",
      message: `${name} daemon is not running.`,
      guidance: `Start or restart ${name} (app or daemon), then re-detect.`,
    });
  } else if (status.daemonRunning === undefined) {
    warnings.push(`${name} daemon state unknown; treating as usable, runtime failure will degrade.`);
  }
  const required: (keyof DriverPermissions)[] = driver === "ocu" || options.requiresScreenshot
    ? ["accessibility", "screenRecording"]
    : ["accessibility"];
  const labels: Record<keyof DriverPermissions, string> = {
    accessibility: "Accessibility",
    screenRecording: "Screen Recording",
  };
  for (const permission of required) {
    const value = status.permissions[permission];
    if (value === false) {
      issues.push({
        driver, code: "permission_missing",
        message: `${name} lacks the ${labels[permission]} permission.`,
        guidance: `Grant ${labels[permission]} to ${name} alone in System Settings > Privacy & Security (each driver is its own TCC identity; granting one does not grant the other), restart its daemon/app if it asks, then re-detect.`,
      });
    } else if (value === undefined) {
      warnings.push(`${name} ${labels[permission]} permission state unknown; treating as usable.`);
    }
  }
  if (driver === "cua" && !options.requiresScreenshot && status.permissions.screenRecording === false) {
    warnings.push("Cua lacks Screen Recording: AX-tree only, no screenshots; grant it for screenshot tasks.");
  }
  return { status, usable: issues.length === 0, issues, warnings };
}

export interface RouteInput {
  lockState: LockState;
  cua: DriverStatus;
  ocu: DriverStatus;
  /** Driver the current task is bound to; omit for a new task. */
  boundDriver?: DriverId;
  /** Lock state at the previous decision, to spot lock->unlock transitions. */
  previousLockState?: LockState;
  requiresScreenshot?: boolean;
}

export function routeDriver(input: RouteInput): RouteDecision {
  const { lockState: lock, boundDriver: bound } = input;
  const cua = evaluateDriver(input.cua, input);
  const ocu = evaluateDriver(input.ocu, input);
  const byId: Record<DriverId, DriverAssessment> = { cua, ocu };
  const issues = [...cua.issues, ...ocu.issues];
  const warnings: string[] = [];
  if (lock === "unknown") {
    warnings.push("Lock state unknown: trying Cua first; if it reports screen_locked, re-route as locked to switch to OCU.");
  }
  const select = (driver: DriverId, reason: string): RouteDecision => {
    const switched = bound !== undefined && bound !== driver;
    return {
      ok: true, lockState: lock, driver, ...(bound ? { boundDriver: bound } : {}),
      switched, requiresResnapshot: switched, invalidatesReferences: switched,
      reason, warnings: [...warnings, ...byId[driver].warnings],
    };
  };
  const fail = (error: RouterError): RouteDecision => ({
    ok: false, lockState: lock, error, ...(bound ? { boundDriver: bound } : {}),
    switched: false, requiresResnapshot: false, invalidatesReferences: false,
    reason: `error:${error.code}`, warnings,
  });
  const fromIssue = (issue: DriverIssue, extra = ""): RouterError => ({
    code: issue.code as RouterErrorCode,
    message: issue.message,
    guidance: extra ? `${issue.guidance} ${extra}` : issue.guidance,
    driver: issue.driver, issues,
  });
  const noDriver = (): RouterError => ({
    code: "no_driver_installed",
    message: "Neither Cua Driver nor Open Computer Use is installed; no computer-use driver is available.",
    guidance: lock === "locked"
      ? `The screen is locked: install OCU and confirm Locked Use pre-authorization for locked continuation, or unlock and install Cua. ${installGuidance("ocu")}`
      : `Prefer Cua while unlocked; add OCU for locked continuation. ${installGuidance("cua")} ${installGuidance("ocu")}`,
    issues,
  });

  if (lock === "locked") {
    if (ocu.usable && input.ocu.lockedUse?.ready === false) {
      // Known-doomed lease: fail fast with the root cause instead of
      // dispatching a call the broker will refuse without retrying.
      const detail = input.ocu.lockedUse.detail ? ` ${input.ocu.lockedUse.detail}` : "";
      return fail({
        code: "locked_use_not_ready",
        message: `The screen is locked and OCU Locked Use is not ready, so locked continuation cannot lease.${detail}`,
        guidance: "Unlock the Mac once by hand, then GUI control works again (routing returns to Cua) and Locked Use can lease on the next lock. Before locking again, confirm Locked Use is enabled and pre-authorized (`frely doctor computer locked-use status --json` shows available=true with no blockers); retrying this call while locked will not help.",
        driver: "ocu", issues,
      });
    }
    if (ocu.usable) {
      if (input.ocu.lockedUse?.ready === undefined) {
        warnings.push("OCU Locked Use lease readiness unknown; dispatching, lease failure guidance will surface if it cannot lease.");
      }
      return select("ocu", bound === "ocu" ? "sticky" : bound === "cua" ? "switched_lock_change" : "preferred");
    }
    if (input.ocu.installed) {
      // Report OCU's concrete root cause, not a generic locked error.
      return fail(fromIssue(ocu.issues[0]!, cua.usable
        ? "Alternatively unlock the screen and use Cua."
        : "Cua is unusable after unlocking too; see its issues."));
    }
    if (input.cua.installed) {
      return fail({
        code: "screen_locked",
        message: "The screen is locked and Cua has no Locked Use; OCU is not available.",
        guidance: "Unlock the screen and retry (routing returns to Cua with a fresh snapshot), or install and enable OCU, grant its Accessibility and Screen Recording permissions, and confirm Locked Use pre-authorization before locking. While a task runs, Cua's keep-awake assertion prevents idle display sleep; a real lock switches to OCU.",
        issues,
      });
    }
    return fail(noDriver());
  }

  // Pre-lock readiness: warn while still unlocked so the owner can fix
  // Locked Use before locking strands the task (design: confirm
  // pre-authorization before the screen locks, not after).
  if (lock === "unlocked" && input.ocu.installed && input.ocu.lockedUse?.ready === false) {
    warnings.push(`OCU Locked Use is not ready${input.ocu.lockedUse.detail ? ` (${input.ocu.lockedUse.detail})` : ""}; if the screen locks now, locked continuation will fail until a manual unlock. Confirm enablement/pre-authorization before locking.`);
  }

  // Unlocked or unknown: stickiness first, then Cua preference, OCU fallback.
  const justUnlocked = input.previousLockState === "locked" && lock === "unlocked";
  if (bound && byId[bound].usable) {
    if (justUnlocked && bound === "ocu" && cua.usable) return select("cua", "switched_unlocked");
    return select(bound, "sticky");
  }
  for (const candidate of ["cua", "ocu"] as const) {
    if (byId[candidate].usable) {
      return select(candidate, bound ? "switched_bound_unavailable" : candidate === "cua" ? "preferred" : "fallback");
    }
  }
  if (!input.cua.installed && !input.ocu.installed) return fail(noDriver());
  const primary = input.cua.installed ? cua : ocu;
  return fail(fromIssue(primary.issues[0]!));
}

/** Re-route after Cua actually reported screen_locked (unknown-state probe). */
export function rerouteAfterScreenLocked(input: Omit<RouteInput, "lockState" | "previousLockState">): RouteDecision {
  return routeDriver({
    ...input,
    lockState: "locked",
    previousLockState: "unknown",
    boundDriver: input.boundDriver ?? "cua",
  });
}
