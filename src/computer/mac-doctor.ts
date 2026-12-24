import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { describeOcuRuntime, type RuntimeDescription } from "./external.js";
import { reachableOcuBinary } from "./managed-upgrade.js";
import { ocuBinaryPath, runOcuDoctor } from "./ocu.js";
import { fetchLockedUseStatus, formatLockedUse, lockedUseBlocker, type LockedUseStatus } from "./locked-use.js";

const panes = {
  accessibility: ["Accessibility", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
  screenRecording: ["Screen & System Audio Recording", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"],
} as const;

type Permission = keyof typeof panes;
type DoctorStatus = { accessibilityTrusted: boolean; screenCaptureGranted: boolean; allGranted: boolean };

interface DoctorIo {
  isTerminal: boolean;
  write(text: string): void;
  question(prompt: string): Promise<string>;
}
interface DoctorDeps {
  runtime(): Promise<string>;
  describe?(): Promise<RuntimeDescription>;
  status(binary: string): Promise<string>;
  openPane(url: string): Promise<unknown>;
  /** Reveals the exact app in Finder so it can be dragged into the permission panes. */
  revealApp?(appPath: string): Promise<unknown>;
  lockedUse?(binary: string): Promise<LockedUseStatus | null>;
}
const defaults: DoctorDeps = {
  runtime: async () => await reachableOcuBinary() ?? ocuBinaryPath(),
  describe: describeOcuRuntime,
  status: runOcuDoctor,
  openPane: url => promisify(execFile)("/usr/bin/open", [url], { timeout: 10_000 }),
  revealApp: appPath => promisify(execFile)("/usr/bin/open", ["-R", appPath], { timeout: 10_000 }),
  lockedUse: fetchLockedUseStatus,
};

const settingsCommand = (url: string) => `open "${url}"`;
const sourceLabel = (source: RuntimeDescription["source"]) =>
  source === "external" ? "user-installed, opted in" : source === "override" ? "FRELY_COMPUTER_BIN override"
  : source === "managed-applications" ? "Frely-managed, ~/Applications" : "Frely-managed";
const recoveryLine = (runtime?: RuntimeDescription) =>
  runtime?.optedOut ? `Open Computer Use was removed from ${runtime.appPath ?? "~/Applications"}. Frely will not reinstall it silently; run \`${runtime.recovery ?? "frely link computer on"}\` to install it again.`
  : runtime?.conflict ? `${runtime.appPath ?? "~/Applications/Open Computer Use.app"} was not installed by Frely and is left untouched. Opt into it with \`frely link computer runtime use external\`, or remove it and run \`frely link computer on\`.`
  : "";

function parseStatus(raw: string): DoctorStatus | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || !value) return null;
    const row = value as Partial<DoctorStatus>;
    if (typeof row.accessibilityTrusted !== "boolean" || typeof row.screenCaptureGranted !== "boolean" ||
        row.allGranted !== (row.accessibilityTrusted && row.screenCaptureGranted)) return null;
    return { accessibilityTrusted: row.accessibilityTrusted, screenCaptureGranted: row.screenCaptureGranted, allGranted: row.allGranted };
  } catch { return null; }
}
function formatStatus(result: DoctorStatus) {
  return [
    "Open Computer Use permissions (as seen by this process):",
    `  Accessibility: ${result.accessibilityTrusted ? "granted" : "not detected"}`,
    `  Screen & System Audio Recording: ${result.screenCaptureGranted ? "granted" : "not detected"}`,
  ].join("\n") + "\n";
}

function expectedApp(binary: string) {
  const app = dirname(dirname(dirname(binary)));
  return app.endsWith(".app") ? app : binary;
}

/** Only the explicit local TTY command may open the two native settings panes; it never grants permissions. */
export async function runMacComputerDoctor(args: string[], io: DoctorIo, deps: DoctorDeps = defaults): Promise<void> {
  const json = args.includes("--json");
  const guide = args.includes("--guide");
  const openIndex = args.findIndex(arg => arg === "--open-settings" || arg.startsWith("--open-settings="));
  const openSettings = openIndex >= 0;
  const openValue = openIndex < 0 ? undefined
    : args[openIndex]!.startsWith("--open-settings=") ? args[openIndex]!.slice("--open-settings=".length)
    : ["accessibility", "screen-recording", "all"].includes(args[openIndex + 1] ?? "") ? args[openIndex + 1] : undefined;
  if (openValue !== undefined && !["accessibility", "screen-recording", "all"].includes(openValue)) {
    throw new Error("--open-settings takes accessibility, screen-recording or all; without a value it opens the missing panes.");
  }
  if (guide && (json || !io.isTerminal)) throw new Error("--guide needs an interactive terminal and cannot be combined with --json.");
  const binary = await deps.runtime();
  const runtime = await deps.describe?.().catch(() => undefined);
  const probe = async () => {
    try { return (await deps.status(binary)).trim(); }
    catch (error) { return error instanceof Error ? error.message : "Permission check failed."; }
  };
  const raw = await probe();
  const status = parseStatus(raw);
  const missing: Permission[] = (Object.keys(panes) as Permission[]).filter(
    key => !status || !(key === "accessibility" ? status.accessibilityTrusted : status.screenCaptureGranted));
  if (openSettings) {
    // Explicit request: jump straight to the named pane(s), or the missing ones without a value.
    // Terminal or not; never grants anything.
    const targets: Permission[] = openValue === "all" ? ["accessibility", "screenRecording"]
      : openValue === "accessibility" ? ["accessibility"]
      : openValue === "screen-recording" ? ["screenRecording"] : missing;
    for (const key of targets) await deps.openPane(panes[key][1]).catch(() => undefined);
    // Also highlight the exact app in Finder: the permission panes accept dragging it in.
    const appPath = runtime?.appPath ?? expectedApp(binary);
    if (appPath.endsWith(".app")) await deps.revealApp?.(appPath).catch(() => undefined);
  }
  const lockedUse = await deps.lockedUse?.(binary).catch(() => null) ?? null;
  if (json || !io.isTerminal) {
    // Compact structured payload; --open-settings is the only UI side effect, and only when asked.
    const extra = {
      ...(runtime ? { runtime: { source: runtime.source, version: runtime.version, binary: runtime.binary, ...(runtime.appPath ? { appPath: runtime.appPath } : {}), installed: runtime.installed,
        ...(runtime.optedOut ? { optedOut: true, recovery: runtime.recovery } : {}),
        ...(runtime.conflict ? { conflict: true, recovery: runtime.recovery } : {}) } } : {}),
      ...(missing.length ? { settingsCommands: Object.fromEntries(missing.map(key => [key, settingsCommand(panes[key][1])])) } : {}),
      lockedUse, ...(lockedUseBlocker(lockedUse) ? { lockedUseBlocker: lockedUseBlocker(lockedUse) } : {}),
    };
    if (status) {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { /* status parsed, raw is JSON */ }
      io.write(`${JSON.stringify({ ...payload, ...extra })}\n`);
    } else {
      io.write(`${JSON.stringify({ platform: "macos", error: "permission_check_failed", detail: raw, ...extra })}\n`);
    }
    return;
  }
  if (status) io.write(formatStatus(status));
  else io.write(`Open Computer Use permission status unavailable: ${raw || "no response"}\n`);
  io.write(runtime
    ? `  Runtime: open-computer-use ${runtime.version} (${sourceLabel(runtime.source)})\n  Path: ${runtime.appPath ?? runtime.binary}\n`
    : `  Runtime: ${expectedApp(binary)}\n`);
  const recovery = recoveryLine(runtime);
  if (recovery) io.write(`  ${recovery}\n`);
  if (missing.length && !guide) {
    for (const key of missing) io.write(`  Open ${panes[key][0]} settings: ${settingsCommand(panes[key][1])}  (or rerun with --open-settings ${key === "accessibility" ? "accessibility" : "screen-recording"})\n`);
  }
  io.write(formatLockedUse(lockedUse));
  if ((!status && !guide) || (status?.allGranted && !guide)) return;

  const steps: Permission[] = (Object.keys(panes) as Permission[]).filter(
    key => guide || !(key === "accessibility" ? status?.accessibilityTrusted : status?.screenCaptureGranted),
  );
  io.write("\nPermission guide: enable the exact Open Computer Use app above. Only you can grant access in System Settings.\n");
  for (const key of steps) {
    const [label, url] = panes[key];
    io.write(`\n${label}: enable Open Computer Use under Privacy & Security. If it is missing, add the runtime shown above.\n`);
    try { if (!openSettings) await deps.openPane(url); }
    catch { io.write("Could not open System Settings automatically; open this section manually.\n"); }
    if ((await io.question("Press Enter to continue after checking the setting, or type q to quit: ")).trim().toLowerCase() === "q") return;
  }
  const updated = parseStatus(await probe());
  if (!updated) { io.write("Could not recheck permissions. Run frely doctor computer again from your desktop terminal.\n"); return; }
  io.write("\n" + formatStatus(updated));
  if (!updated.allGranted) {
    io.write("If both switches are already enabled, confirm the entry is for the runtime path shown above, follow any macOS restart prompt, then recheck from your logged-in desktop terminal. A background check can report a different result.\n");
  }
}
