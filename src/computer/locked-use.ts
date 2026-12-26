import { execFile as execFileCallback, spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveExternalOcuBinary } from "./external.js";
import { OCU_INSTALL_GUIDANCE } from "./ocu.js";

const execFile = promisify(execFileCallback);

/** Locked Use is the upstream macOS feature that lets computer use run while the screen is locked:
 * a root broker plus an authorization plugin auto-unlock under a Guardian shield for an approved
 * client lease. Frely only surfaces and triggers it; installation/removal stay upstream flows that
 * require macOS administrator authentication in the user's own terminal. */
export interface LockedUseStatus {
  stage: string;
  enabled: boolean;
  available: boolean;
  sessionState: string;
  clientApproved: boolean;
  brokerInstalled: boolean;
  pluginInstalled: boolean;
  blockers: string[];
  lease?: unknown;
  /** Evidence from the newest upstream Locked Use session log; upstream status alone is a
   * static component check and reported available=true while every lease attempt was failing
   * (2026-12-24: fresh manual lock, guardian found no lock-UI candidate, broker entered
   * awaitingManualUnlock and never retried). */
  leaseProbe?: LockedUseLeaseProbe;
}

export interface LockedUseLeaseProbe {
  /** When the newest lease attempt ended (session-log mtime), ISO. */
  lastAttemptEndedAt: string;
  /** unlocked: the session reached unlocked under the shield. never-unlocked: the attempt
   * ended with the session locked the whole time. incomplete: log has no terminal event. */
  outcome: "unlocked" | "never-unlocked" | "incomplete";
  ageSeconds: number;
  stopReason?: string;
}

export function parseLockedUseStatus(raw: string): LockedUseStatus | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || !value) return null;
    const row = value as Record<string, unknown>;
    if (typeof row.stage !== "string" || typeof row.enabled !== "boolean" || typeof row.available !== "boolean") return null;
    const session = (typeof row.session === "object" && row.session ? row.session : {}) as Record<string, unknown>;
    return {
      stage: row.stage,
      enabled: row.enabled,
      available: row.available,
      sessionState: typeof session.state === "string" ? session.state : "unknown",
      clientApproved: row.clientApproved === true,
      brokerInstalled: row.brokerInstalled === true,
      pluginInstalled: row.pluginInstalled === true,
      blockers: Array.isArray(row.blockers) ? row.blockers.filter((b): b is string => typeof b === "string") : [],
      ...(row.lease !== undefined ? { lease: row.lease } : row.activeLease !== undefined ? { lease: row.activeLease } : {}),
    };
  } catch { return null; }
}


/** Parses one upstream Locked Use session log (JSONL guardian events). */
export function parseLockedUseSessionLog(content: string, endedAtMs: number, nowMs = Date.now()): LockedUseLeaseProbe {
  let unlocked = false;
  let terminal = false;
  let stopReason: string | undefined;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (row.event === "guardianState" && row.session === "unlocked") unlocked = true;
    if (row.event === "stopping" && typeof row.reason === "string") { terminal = true; stopReason = row.reason; }
    if (row.event === "lockConfirmed" || row.event === "guardianReleaseAcknowledged") terminal = true;
  }
  return {
    lastAttemptEndedAt: new Date(endedAtMs).toISOString(),
    outcome: unlocked ? "unlocked" : terminal ? "never-unlocked" : "incomplete",
    ageSeconds: Math.max(0, Math.round((nowMs - endedAtMs) / 1000)),
    ...(stopReason ? { stopReason } : {}),
  };
}

export function lockedUseLogDir(home = homedir()): string {
  return join(home, "Library", "Logs", "OpenComputerUse", "LockedUse");
}

/** Newest lease-attempt evidence, or null when upstream has never logged an attempt. */
export async function probeLockedUseLease(dir = lockedUseLogDir(), nowMs = Date.now()): Promise<LockedUseLeaseProbe | null> {
  const names = await readdir(dir).catch(() => [] as string[]);
  let newest: { path: string; mtimeMs: number } | null = null;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info && (!newest || info.mtimeMs > newest.mtimeMs)) newest = { path, mtimeMs: info.mtimeMs };
  }
  if (!newest) return null;
  const content = await readFile(newest.path, "utf8").catch(() => "");
  return content ? parseLockedUseSessionLog(content, newest.mtimeMs, nowMs) : null;
}

/** CGSSessionScreenLockedTime (epoch seconds) from `ioreg -n Root -d1`, as epoch ms. */
export function parseScreenLockedSince(raw: string): number | null {
  if (!/CGSSessionScreenIsLocked"=Yes/u.test(raw)) return null;
  const match = /CGSSessionScreenLockedTime"=(\d+)/u.exec(raw);
  return match ? Number(match[1]) * 1000 : null;
}

/** Tri-state lock probe for driver routing: true/false when ioreg answers, null when unknown. */
export function parseScreenLocked(raw: string): boolean | null {
  if (/CGSSessionScreenIsLocked"=Yes/u.test(raw)) return true;
  if (/CGSSessionScreenIsLocked"=No/u.test(raw)) return false;
  return null;
}

export async function screenLocked(): Promise<boolean | null> {
  if (process.platform !== "darwin") return null;
  const { stdout } = await execFile("/usr/sbin/ioreg", ["-n", "Root", "-d1"], { timeout: 10_000 })
    .catch(() => ({ stdout: "" }));
  return parseScreenLocked(stdout);
}

export async function screenLockedSince(): Promise<number | null> {
  if (process.platform !== "darwin") return null;
  const { stdout } = await execFile("/usr/sbin/ioreg", ["-n", "Root", "-d1"], { timeout: 10_000 })
    .catch(() => ({ stdout: "" }));
  return parseScreenLockedSince(stdout);
}

/** True when the newest failed attempt belongs to the current lock episode: after the screen
 * locked (1-minute slack for clock/log granularity), or, without a lock timestamp, recent. */
export function leaseFailureIsCurrent(probe: LockedUseLeaseProbe | null | undefined, lockedSinceMs: number | null): boolean {
  if (!probe || probe.outcome !== "never-unlocked") return false;
  if (lockedSinceMs !== null) return Date.parse(probe.lastAttemptEndedAt) >= lockedSinceMs - 60_000;
  return probe.ageSeconds < 2 * 60 * 60;
}

export const LOCKED_USE_LEASE_FAILED_BLOCKER =
  "The last Locked Use lease attempt never unlocked the screen (the guardian could not trigger the lock-screen authentication UI); " +
  "the broker then waits for a manual unlock and does not retry, so GUI control will keep failing until the Mac is unlocked once by hand.";

/** Folds lease evidence into the upstream static status so doctor stops reporting a false
 * available=true while the broker is parked in awaitingManualUnlock. */
export function applyLeaseProbe(status: LockedUseStatus, probe: LockedUseLeaseProbe | null, lockedSinceMs: number | null): LockedUseStatus {
  if (!probe) return status;
  const failed = status.sessionState === "locked" && leaseFailureIsCurrent(probe, lockedSinceMs);
  return {
    ...status,
    leaseProbe: probe,
    ...(failed ? { available: false, blockers: [...status.blockers, LOCKED_USE_LEASE_FAILED_BLOCKER] } : {}),
  };
}

export function lockedUseUnavailableText(text: string): boolean {
  return /Locked Use is unavailable/iu.test(text);
}

/** Explicit replacement for the upstream generic error, with the lease evidence when known. */
export function lockedUseUnavailableMessage(probe?: LockedUseLeaseProbe | null, currentEpisode = true): string {
  const evidence = probe && probe.outcome === "never-unlocked"
    ? ` The last lease attempt ended at ${probe.lastAttemptEndedAt} (${probe.ageSeconds}s ago) without ever unlocking the screen; ` +
      (currentEpisode
        ? "the Locked Use broker then waits for a manual unlock (awaitingManualUnlock) and does not retry, so retrying this call will not help."
        : "that attempt predates the current lock, so the upstream process never started a fresh lease for this lock episode (its parked state survived the manual unlock).")
    : "";
  return "Locked Use is unavailable: the screen is locked and the Locked Use lease did not unlock it." + evidence +
    " Unlock the Mac once by hand, then GUI control works again (and Locked Use can lease on the next lock). " +
    "Check `frely doctor computer locked-use status --json` for the lease probe; list_apps still works while locked.";
}

/**
 * Recovery trigger for the fresh-manual-lock failure: when the display is already awake on the
 * lock clock screen, the guardian's accessibility probe finds no authentication candidate and
 * the lease times out into awaitingManualUnlock. When the display had slept, upstream's own
 * display wake presents the authentication UI and the lease succeeds (observed 2026-12-24
 * 18:22 vs 22:54/23:56). So, on the first computer call of a lock episode, put the display to
 * sleep briefly and let upstream's preflight wake it into the authentication UI. No-op when
 * unlocked, when a lease already failed this episode (broker parked; sleep would not help),
 * or off macOS. Best effort: failures never block the call.
 */
export interface LockedUsePrepareDeps {
  lockedSince(): Promise<number | null>;
  probe(): Promise<LockedUseLeaseProbe | null>;
  sleepDisplay(): Promise<unknown>;
  wait(ms: number): Promise<void>;
}
const prepareDefaults: LockedUsePrepareDeps = {
  lockedSince: screenLockedSince,
  probe: () => probeLockedUseLease(),
  sleepDisplay: () => execFile("/usr/bin/pmset", ["displaysleepnow"], { timeout: 10_000 }),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
export async function prepareLockedUseLease(deps: LockedUsePrepareDeps = prepareDefaults): Promise<boolean> {
  if (process.platform !== "darwin" && deps === prepareDefaults) return false;
  const lockedSinceMs = await deps.lockedSince().catch(() => null);
  if (lockedSinceMs === null) return false;
  const probe = await deps.probe().catch(() => null);
  if (leaseFailureIsCurrent(probe, lockedSinceMs)) return false;
  if (probe && Date.parse(probe.lastAttemptEndedAt) >= lockedSinceMs - 60_000) return false;
  await deps.sleepDisplay().catch(() => undefined);
  await deps.wait(1_200);
  return true;
}

export async function fetchLockedUseStatus(binary: string): Promise<LockedUseStatus | null> {
  if (process.platform !== "darwin") return null;
  const { stdout } = await execFile(binary, ["locked-use", "status", "--json"], { timeout: 30_000 })
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  const status = parseLockedUseStatus(stdout);
  if (!status) return null;
  const [probe, lockedSinceMs] = await Promise.all([
    probeLockedUseLease().catch(() => null),
    status.sessionState === "locked" ? screenLockedSince().catch(() => null) : Promise.resolve(null),
  ]);
  return applyLeaseProbe(status, probe, lockedSinceMs);
}

/** Routing readiness from the (lease-probe-folded) status. Unknown when
 * the status could not be read; false only on positive evidence. */
export function lockedUseReadiness(status: LockedUseStatus | null): { ready?: boolean; detail?: string } {
  if (!status) return {};
  if (status.enabled && status.available && status.clientApproved && status.brokerInstalled && status.pluginInstalled && status.blockers.length === 0) {
    return { ready: true };
  }
  const parts: string[] = [];
  if (!status.enabled) parts.push("Locked Use not enabled");
  else if (!status.available) parts.push("Locked Use enabled but not available");
  if (!status.brokerInstalled) parts.push("broker not installed");
  if (!status.pluginInstalled) parts.push("authorization plugin not installed");
  if (!status.clientApproved) parts.push("client not approved");
  parts.push(...status.blockers);
  return { ready: false, detail: parts.join("; ") || `stage=${status.stage}` };
}

export function lockedUseBlocker(status: LockedUseStatus | null): string | null {
  if (!status) return null;
  if (status.sessionState === "locked" && status.leaseProbe?.outcome === "never-unlocked" && !status.available) {
    return `Blocker: ${LOCKED_USE_LEASE_FAILED_BLOCKER} Last attempt ended ${status.leaseProbe.lastAttemptEndedAt} (${status.leaseProbe.ageSeconds}s ago).`;
  }
  if (status.sessionState === "locked" && !status.available) {
    return "Blocker: the screen is locked and Locked Use is not available, so GUI control will fail. Unlock the Mac, or run `frely doctor computer locked-use enable` in a desktop terminal.";
  }
  return null;
}

export function formatLockedUse(status: LockedUseStatus | null): string {
  if (!status) return "  Locked Use: status unavailable (external Open Computer Use not installed, or the check failed)\n";
  const lines = [
    `  Locked Use: ${status.available ? "available" : status.enabled ? "enabled but not available" : "not enabled"} (stage=${status.stage}, session=${status.sessionState})`,
    `    Components: broker ${status.brokerInstalled ? "installed" : "not installed"}, authorization plugin ${status.pluginInstalled ? "installed" : "not installed"}, client ${status.clientApproved ? "approved" : "not approved"}`,
  ];
  if (status.lease !== undefined) lines.push(`    Lease: ${JSON.stringify(status.lease)}`);
  if (status.leaseProbe) lines.push(`    Lease probe: last attempt ended ${status.leaseProbe.lastAttemptEndedAt} (${status.leaseProbe.ageSeconds}s ago), outcome=${status.leaseProbe.outcome}${status.leaseProbe.stopReason ? `, stopReason=${status.leaseProbe.stopReason}` : ""}`);
  for (const blocker of status.blockers) lines.push(`    ${blocker}`);
  const blocker = lockedUseBlocker(status);
  if (blocker) lines.push(`  ${blocker}`);
  if (!status.enabled) lines.push("    Enable with `frely doctor computer locked-use enable` (macOS administrator authentication, in your desktop terminal).");
  return lines.join("\n") + "\n";
}

export interface LockedUseDeps {
  binary(): Promise<string | null>;
  status(binary: string): Promise<LockedUseStatus | null>;
  /** Runs the upstream enable/disable in the user's terminal; resolves with its exit code. */
  runInteractive(binary: string, action: "enable" | "disable"): Promise<number>;
  isTerminal: boolean;
  platform: NodeJS.Platform;
}

const defaults: LockedUseDeps = {
  binary: () => resolveExternalOcuBinary(),
  status: fetchLockedUseStatus,
  runInteractive: (binary, action) => new Promise((resolve, reject) => {
    const child = spawn(binary, ["locked-use", action], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", code => resolve(code ?? 1));
  }),
  isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  platform: process.platform,
};

/** `frely doctor computer locked-use enable|disable|status [--json]` (also under `frely link computer`). */
export async function runLockedUseCommand(args: string[], deps: LockedUseDeps = defaults): Promise<string> {
  const action = args[0] ?? "status";
  if (action !== "enable" && action !== "disable" && action !== "status") {
    throw new Error("Usage: frely doctor computer locked-use enable|disable|status [--json]");
  }
  if (deps.platform !== "darwin") {
    return "Locked Use is a macOS feature of open-computer-use; it is not available on this platform.\n";
  }
  const binary = await deps.binary();
  if (!binary) {
    const text = `Locked Use needs an externally installed Open Computer Use. ${OCU_INSTALL_GUIDANCE}`;
    if (action === "status" && args.includes("--json")) return `${JSON.stringify({ lockedUse: null, blocker: text })}\n`;
    if (action === "status") return `${text}\n`;
    throw new Error(text);
  }
  if (action === "status") {
    const status = await deps.status(binary);
    if (args.includes("--json")) return `${JSON.stringify({ lockedUse: status, blocker: lockedUseBlocker(status) })}\n`;
    return formatLockedUse(status).replace(/^ {2}/u, "");
  }
  if (!deps.isTerminal) {
    throw new Error(`locked-use ${action} installs or removes macOS system components and needs administrator authentication. Run \`frely doctor computer locked-use ${action}\` in your desktop terminal; it cannot run headless or through a remote client.`);
  }
  const code = await deps.runInteractive(binary, action);
  const status = await deps.status(binary).catch(() => null);
  const summary = formatLockedUse(status);
  if (code !== 0) throw new Error(`locked-use ${action} exited with code ${code}.\n${summary}`);
  return `Locked Use ${action} finished.\n${summary}`;
}
