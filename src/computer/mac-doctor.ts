import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { reachableOcuBinary } from "./managed-upgrade.js";
import { ocuBinaryPath, runOcuDoctor } from "./ocu.js";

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
  status(binary: string): Promise<string>;
  openPane(url: string): Promise<unknown>;
}
const defaults: DoctorDeps = {
  runtime: async () => await reachableOcuBinary() ?? ocuBinaryPath(),
  status: runOcuDoctor,
  openPane: url => promisify(execFile)("/usr/bin/open", [url], { timeout: 10_000 }),
};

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
  if (guide && (json || !io.isTerminal)) throw new Error("--guide needs an interactive terminal and cannot be combined with --json.");
  const binary = await deps.runtime();
  const probe = async () => {
    try { return (await deps.status(binary)).trim(); }
    catch (error) { return error instanceof Error ? error.message : "Permission check failed."; }
  };
  const raw = await probe();
  const status = parseStatus(raw);
  if (json || !io.isTerminal) {
    // Existing pipelines keep the same compact structured payload, without write or UI side effects.
    io.write(status ? `${raw}\n` : `${JSON.stringify({ platform: "macos", error: "permission_check_failed", detail: raw })}\n`);
    return;
  }
  if (status) io.write(formatStatus(status));
  else io.write(`Open Computer Use permission status unavailable: ${raw || "no response"}\n`);
  io.write(`  Runtime: ${expectedApp(binary)}\n`);
  if ((!status && !guide) || (status?.allGranted && !guide)) return;

  const steps: Permission[] = (Object.keys(panes) as Permission[]).filter(
    key => guide || !(key === "accessibility" ? status?.accessibilityTrusted : status?.screenCaptureGranted),
  );
  io.write("\nPermission guide: enable the exact Open Computer Use app above. Only you can grant access in System Settings.\n");
  for (const key of steps) {
    const [label, url] = panes[key];
    io.write(`\n${label}: enable Open Computer Use under Privacy & Security. If it is missing, add the runtime shown above.\n`);
    try { await deps.openPane(url); }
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
