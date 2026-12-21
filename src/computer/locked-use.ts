import { execFile as execFileCallback, spawn } from "node:child_process";
import { promisify } from "node:util";
import { reachableOcuBinary } from "./managed-upgrade.js";
import { ocuBinaryPath } from "./ocu.js";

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

export async function fetchLockedUseStatus(binary: string): Promise<LockedUseStatus | null> {
  if (process.platform !== "darwin") return null;
  const { stdout } = await execFile(binary, ["locked-use", "status", "--json"], { timeout: 30_000 })
    .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  return parseLockedUseStatus(stdout);
}

export function lockedUseBlocker(status: LockedUseStatus | null): string | null {
  if (!status) return null;
  if (status.sessionState === "locked" && !status.available) {
    return "Blocker: the screen is locked and Locked Use is not available, so GUI control will fail. Unlock the Mac, or run `frely doctor computer locked-use enable` in a desktop terminal.";
  }
  return null;
}

export function formatLockedUse(status: LockedUseStatus | null): string {
  if (!status) return "  Locked Use: status unavailable (runtime not installed yet, or the check failed)\n";
  const lines = [
    `  Locked Use: ${status.available ? "available" : status.enabled ? "enabled but not available" : "not enabled"} (stage=${status.stage}, session=${status.sessionState})`,
    `    Components: broker ${status.brokerInstalled ? "installed" : "not installed"}, authorization plugin ${status.pluginInstalled ? "installed" : "not installed"}, client ${status.clientApproved ? "approved" : "not approved"}`,
  ];
  if (status.lease !== undefined) lines.push(`    Lease: ${JSON.stringify(status.lease)}`);
  for (const blocker of status.blockers) lines.push(`    ${blocker}`);
  const blocker = lockedUseBlocker(status);
  if (blocker) lines.push(`  ${blocker}`);
  if (!status.enabled) lines.push("    Enable with `frely doctor computer locked-use enable` (macOS administrator authentication, in your desktop terminal).");
  return lines.join("\n") + "\n";
}

export interface LockedUseDeps {
  binary(): Promise<string>;
  status(binary: string): Promise<LockedUseStatus | null>;
  /** Runs the upstream enable/disable in the user's terminal; resolves with its exit code. */
  runInteractive(binary: string, action: "enable" | "disable"): Promise<number>;
  isTerminal: boolean;
  platform: NodeJS.Platform;
}

const defaults: LockedUseDeps = {
  binary: async () => await reachableOcuBinary() ?? ocuBinaryPath(),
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
