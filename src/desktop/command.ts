import { spawn } from "node:child_process";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DesktopHelper, desktopHelperPath, type DesktopReady } from "../device/desktop-helper.js";
import { DESKTOP_HELPER_VERSION, desktopHelperRoot, installDesktopHelper } from "./install.js";

const USAGE = "Usage: frely link desktop on|off|status [--json]\n";
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** `frely link desktop off` writes this; the web page cannot start a desktop takeover until `on` removes it. */
export function desktopOptOutPath(): string { return join(desktopHelperRoot(), "off"); }
export async function desktopLocallyVetoed(): Promise<boolean> { return exists(desktopOptOutPath()); }

export interface DesktopState { supported: boolean; installed: boolean; enabled: boolean; screenCapture?: boolean; accessibility?: boolean }

/** Starts the helper briefly to ask macOS whether it may record the screen and post input (only the helper itself can ask). */
async function permissions(): Promise<DesktopReady | undefined> {
  try {
    const { helper, ready } = await DesktopHelper.open({}, {}, AbortSignal.timeout(15_000));
    helper.close("status_only");
    return ready;
  } catch { return undefined; }
}

export async function desktopState(checkPermissions = true): Promise<DesktopState> {
  if (process.platform !== "darwin") return { supported: false, installed: false, enabled: false };
  const installed = await exists(join(desktopHelperPath(), "Contents", "MacOS", "frely-desktop-helper"));
  const enabled = installed && !(await desktopLocallyVetoed());
  if (!installed || !checkPermissions) return { supported: true, installed, enabled };
  const ready = await permissions();
  return { supported: true, installed, enabled, ...(ready ? { screenCapture: ready.screenCapture, accessibility: ready.accessibility } : {}) };
}

const yesNo = (value: boolean | undefined) => value === undefined ? "unknown" : value ? "on" : "off";

/** One line for doctor: each permission's state and how many of the two are on. */
export function desktopPermissionSummary(state: Pick<DesktopState, "screenCapture" | "accessibility">): string {
  const detail = `Screen Recording ${yesNo(state.screenCapture)}, Accessibility ${yesNo(state.accessibility)}`;
  if (state.screenCapture === undefined || state.accessibility === undefined) return `Permissions unknown (${detail}; run frely link desktop status)`;
  const on = Number(state.screenCapture) + Number(state.accessibility);
  return on === 2 ? `Ready (${detail})` : `Needs permission: ${on} of 2 on (${detail}; run frely link desktop on)`;
}

/**
 * `frely link desktop on|off|status`: lets the owner drive one screen of this Mac from the Frely web page.
 * `on` installs Frely Desktop Helper and opens the two macOS permission prompts; every takeover still needs the owner's passkey.
 * `off` is a local veto the web page cannot override.
 */
export async function runDesktopCommand(args: string[]): Promise<string> {
  const action = args[0];
  const json = args.includes("--json");
  if (action === undefined) return USAGE;
  if (action !== "on" && action !== "off" && action !== "status") throw new Error(`Unknown desktop command.\n${USAGE}`);
  if (process.platform !== "darwin") {
    if (json) return `${JSON.stringify({ supported: false })}\n`;
    return "Desktop takeover is available on macOS only for now. Browser takeover and computer use are not affected.\n";
  }
  if (action === "off") {
    const already = await desktopLocallyVetoed();
    await mkdir(desktopHelperRoot(), { recursive: true, mode: 0o700 });
    await writeFile(desktopOptOutPath(), "desktop takeover is turned off on this device (frely link desktop off)\n", { mode: 0o600 });
    return already ? "Desktop takeover was already blocked on this Mac.\n" : "Desktop takeover is blocked on this Mac. The Frely web page cannot start one until you run `frely link desktop on`.\n";
  }
  if (action === "status") {
    const state = await desktopState();
    if (json) return `${JSON.stringify({ ...state, helperVersion: DESKTOP_HELPER_VERSION })}\n`;
    if (!state.installed) return "Desktop takeover: off (Frely Desktop Helper is not installed). Run `frely link desktop on` to set it up.\n";
    return [
      `Desktop takeover: ${state.enabled ? "allowed here (each takeover asks for your passkey on the Frely web page)" : "blocked on this Mac (run `frely link desktop on` to allow it)"}`,
      `Helper: Frely Desktop Helper ${DESKTOP_HELPER_VERSION}, installed`,
      `Screen Recording: ${yesNo(state.screenCapture)}`,
      `Accessibility: ${yesNo(state.accessibility)}`,
    ].join("\n") + "\n";
  }
  const { path, installed } = await installDesktopHelper();
  await rm(desktopOptOutPath(), { force: true });
  const ready = await permissions();
  const missing = !ready || !ready.screenCapture || !ready.accessibility;
  if (missing) {
    // macOS shows its own prompts; only the helper itself can ask for its permissions.
    spawn("open", ["-n", path, "--args", "--request-permissions"], { stdio: "ignore", detached: true }).unref();
  }
  return [
    installed ? `Installed Frely Desktop Helper ${DESKTOP_HELPER_VERSION} (checksum verified, signed on this Mac).` : `Frely Desktop Helper ${DESKTOP_HELPER_VERSION} is installed.`,
    "Desktop takeover is allowed on this Mac. Each takeover starts from the Frely web page and asks for your passkey; it shows a red Frely item in the menu bar with a Stop.",
    missing
      ? `Permissions: ${Number(ready?.screenCapture === true) + Number(ready?.accessibility === true)} of 2 on (Screen Recording ${yesNo(ready?.screenCapture)}, Accessibility ${yesNo(ready?.accessibility)}). macOS asks for the missing ones one at a time, Accessibility first: turn on Frely Desktop Helper in each prompt's System Settings page. Run \`frely doctor\` to follow the progress.`
      : "Screen Recording and Accessibility are already on (2 of 2).",
    "Block it on this Mac at any time with `frely link desktop off`; the web page cannot override that.",
  ].join("\n") + "\n";
}
