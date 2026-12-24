import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { desktopHelperPath, type DesktopReady } from "../device/desktop-helper.js";
import { addonSummary, addonWarning, desktopAddonState, helperInstalled, installDesktopAddon, readHelperPermissions, walkDesktopPermissions } from "./addon.js";
import { inspectManagedApp } from "../computer/applications.js";
import { DESKTOP_HELPER_VERSION, desktopHelperManagedAppSpec, desktopHelperRoot } from "./install.js";

const USAGE = "Usage: frely link desktop on|off|status [--json]\n";
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** `frely link desktop off` writes this; the web page cannot start a desktop takeover until `on` removes it. */
export function desktopOptOutPath(): string { return join(desktopHelperRoot(), "off"); }
export async function desktopLocallyVetoed(): Promise<boolean> { return exists(desktopOptOutPath()); }

export interface DesktopState {
  supported: boolean; installed: boolean; enabled: boolean; screenCapture?: boolean; accessibility?: boolean;
  helperPath?: string; helperSource?: "managed-applications" | "missing" | "opted-out" | "conflict"; helperRecovery?: string;
}

export async function desktopState(checkPermissions = true): Promise<DesktopState> {
  if (process.platform !== "darwin") return { supported: false, installed: false, enabled: false };
  const installed = await helperInstalled();
  const enabled = installed && !(await desktopLocallyVetoed());
  const managed = process.env.FRELY_DESKTOP_HELPER_APP ? null
    : await inspectManagedApp(desktopHelperManagedAppSpec(desktopHelperRoot())).catch(() => null);
  const extra = {
    helperPath: desktopHelperPath(),
    ...(managed ? { helperSource: managed.kind === "installed" ? "managed-applications" as const
      : managed.kind === "opted-out" ? "opted-out" as const
      : managed.kind === "conflict" ? "conflict" as const : "missing" as const } : {}),
    ...(managed?.kind === "opted-out" || managed?.kind === "conflict" ? { helperRecovery: "frely link desktop on" } : {}),
  };
  if (!installed || !checkPermissions) return { supported: true, installed, enabled, ...extra };
  const ready = await readHelperPermissions();
  return { supported: true, installed, enabled, ...extra, ...(ready ? { screenCapture: ready.screenCapture, accessibility: ready.accessibility } : {}) };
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
    const addon = await desktopAddonState();
    if (json) return `${JSON.stringify({ ...state, helperVersion: DESKTOP_HELPER_VERSION, addon })}\n`;
    if (!state.installed) return `Desktop takeover: off (Frely Desktop Helper is not installed${state.helperSource === "opted-out" ? "; it was removed from ~/Applications and Frely will not reinstall it silently" : ""}). Run \`frely link desktop on\` to set it up.\n${addonSummary(addon)}\n`;
    return [
      `Desktop takeover: ${state.enabled ? "allowed here (each takeover asks for your passkey on the Frely web page)" : "blocked on this Mac (run `frely link desktop on` to allow it)"}`,
      `Helper: Frely Desktop Helper ${DESKTOP_HELPER_VERSION}, installed at ${state.helperPath ?? desktopHelperPath()}`,
      `Screen Recording: ${yesNo(state.screenCapture)}`,
      `Accessibility: ${yesNo(state.accessibility)}`,
      addonSummary(addon),
    ].join("\n") + "\n";
  }
  const addon = await installDesktopAddon();
  const warning = addonWarning(addon, "helper");
  await rm(desktopOptOutPath(), { force: true });
  const walk = await walkDesktopPermissions();
  return [
    addon.helper === "installed" ? `Installed Frely Desktop Helper ${DESKTOP_HELPER_VERSION} in ~/Applications (checksum verified, signed on this Mac).` : `Frely Desktop Helper ${DESKTOP_HELPER_VERSION} is installed in ~/Applications.`,
    addon.ocu === "installed" ? "Installed the computer-use runtime too (it stays off until you turn it on for this device on the Frely connections page)." : "",
    warning,
    "Desktop takeover is allowed on this Mac. Each takeover starts from the Frely web page and asks for your passkey; it shows a red Frely item in the menu bar with a Stop.",
    walk.text,
    "Block it on this Mac at any time with `frely link desktop off`; the web page cannot override that.",
  ].filter(Boolean).join("\n") + "\n";
}
