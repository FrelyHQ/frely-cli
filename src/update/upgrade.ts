import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../version.js";
import { diagnostic, type DiagnosticLog } from "../runtime/diagnostics.js";
import { inspectInstallation, manualUpdateCommand, type Installation } from "./installation.js";
import type { MaintenanceGate } from "./maintenance.js";
import { compareVersions, latestRelease } from "./release.js";
import { isFileInUse, stagePendingUpdate } from "./windows-pending.js";
import { pruneOverlay } from "../app-overlay.js";
import { installedVersion, lockInstallation, prepareStandalone, prepareApplication, removeStaleWindowsExecutables, syncInstalledOcu, type PreparedUpdate } from "./update.js";

export type UpgradeOutcome = "current" | "busy" | "updated" | "pending_restart" | "manual" | "unsupported" | "failed";
export interface UpgradeStatus { state: "idle" | "running" | UpgradeOutcome; target?: string; command?: string; at: string }

let status: UpgradeStatus = { state: "idle", at: new Date(0).toISOString() };
/** What the web console shows next to the version number; reported with the device capabilities. */
export const upgradeStatus = (): UpgradeStatus => status;

const defaults = { stagePendingUpdate, inspectInstallation, latestRelease, installedVersion, prepareAppUpdate: prepareApplication, prepareStandalone, lockInstallation, removeStaleWindowsExecutables, syncInstalledOcu };
export type UpgradeDependencies = typeof defaults;

/** Older versions had an automatic updater with a local switch; both are gone. Only deletes the leftover files. */
export async function removeLegacyAutoUpdate(directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely")): Promise<void> {
  for (const name of ["auto-update", "auto-update-remote"]) await rm(join(directory, name), { force: true }).catch(() => {});
}

/**
 * One upgrade, started by the owner from the web console. It only installs the newest stable release of a standalone
 * installation, only after its offline release signature verifies, and only while the service is idle. There is no
 * schedule: nothing here runs unless the owner asked.
 */
export class Upgrader {
  private running = false;
  constructor(private readonly options: { gate: MaintenanceGate; restart: () => void; log?: DiagnosticLog; deps?: UpgradeDependencies; version?: string;
    signing?: { keys?: readonly string[]; required?: boolean }; windowsRestart?: (installation: Installation) => void }) {}

  async runOnce(): Promise<UpgradeOutcome> {
    if (this.running) return "busy";
    this.running = true;
    const d = this.options.deps ?? defaults, version = this.options.version ?? VERSION, { gate, log } = this.options;
    const set = (state: UpgradeStatus["state"], extra: Partial<UpgradeStatus> = {}) => { status = { state, at: new Date().toISOString(), ...extra }; return state as UpgradeOutcome; };
    try {
      set("running");
      const installation = await d.inspectInstallation();
      const release = await d.latestRelease(installation);
      if (compareVersions(release.version, version) <= 0) return set("current", { target: release.version });
      // Package managers cannot check Frely's own release signature, so a remote request never drives them.
      if (installation.method !== "standalone") return set(["npm", "bun"].includes(installation.method) ? "manual" : "unsupported", { target: release.version, command: manualUpdateCommand(installation, release.version) });
      if (!gate.idle) return set("busy", { target: release.version });
      const unlock = await d.lockInstallation(installation);
      let prepared: PreparedUpdate | undefined;
      try {
        const signing = { required: true, ...(this.options.signing ?? {}) };
        // Only the application bundle when the installed runtime can run it; otherwise the whole executable.
        const appOnly = await d.prepareAppUpdate(installation, release, signing).catch(() => undefined);
        prepared = appOnly ?? await d.prepareStandalone(installation, release, undefined, undefined, undefined, signing);
        let paused = false;
        try { gate.pause(); paused = true; } catch { return set("busy", { target: release.version }); }
        if (!gate.idle) return set("busy", { target: release.version });
        try {
          await prepared.apply();
          if (await d.installedVersion(installation) !== release.version) throw new Error("Installed executable did not report the target version.");
          if (!appOnly) await pruneOverlay(installation.entry).catch(() => {});
        } catch (error) {
          // Windows: the running executable is held. Keep the verified one; the next service start (a sign-in or a restart) finishes the swap.
          if (installation.platform === "win32" && prepared.verifiedFile && isFileInUse(error)) {
            await d.stagePendingUpdate(installation, release.version, prepared.verifiedFile);
            return set("pending_restart", { target: release.version });
          }
          await prepared.restore().catch(() => {});
          throw error;
        }
        finally { if (paused) gate.resume(); }
        // A companion failure never rolls back or fails a verified CLI update.
        const runtime = await d.syncInstalledOcu(installation).catch(() => "skipped" as const);
        diagnostic(log, "relay.upgrade_installed", {});
        if (runtime === "updated" || runtime === "kept_previous") diagnostic(log, `relay.computer_runtime_${runtime}`, {});
        set("updated", { target: release.version });
        // macOS and Linux: the installation watcher restarts the idle service. Windows has no watcher, so restart here.
        if (installation.platform === "win32") (this.options.windowsRestart ?? restartWindowsService)(installation), this.options.restart();
        return "updated";
      } finally {
        await prepared?.cleanup().catch(() => {});
        await unlock().catch(() => {});
        await d.removeStaleWindowsExecutables(installation).catch(() => {});
      }
    } catch (error) {
      diagnostic(log, "relay.upgrade_failed", {}, error);
      return set("failed", status.target ? { target: status.target } : {});
    } finally { this.running = false; }
  }
}

/** The scheduled task ignores a start while the old process still runs, so a detached helper waits for it to exit first. */
export function restartWindowsService(installation: Installation): void {
  const command = `Start-Sleep -Seconds 6; & '${installation.entry.replace(/'/gu, "''")}' mcp service start`;
  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", command], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

/**
 * Start the service's own upgrade for a client that ran `frely self update` through MCP. That call holds the maintenance gate until it returns, so the
 * upgrade is retried while the gate is busy. Only a standalone installation qualifies (package managers are never driven remotely); otherwise it
 * returns false and the command runs as before.
 */
export async function startSelfUpgrade(upgrader: Upgrader, options: { attempts?: number; delayMs?: number; inspect?: () => Promise<Installation> } = {}): Promise<boolean> {
  const installation = await (options.inspect ?? inspectInstallation)().catch(() => null);
  if (installation?.method !== "standalone") return false;
  const attempts = options.attempts ?? 30, delayMs = options.delayMs ?? 1000;
  void (async () => {
    for (let i = 0; i < attempts; i++) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (await upgrader.runOnce().catch(() => "failed") !== "busy") return;
    }
  })();
  return true;
}
