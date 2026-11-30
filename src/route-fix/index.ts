import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HELPER_SCRIPT, HELPER_VERSION } from "./helper-script.js";

const execFile = promisify(execFileCallback);

/**
 * `frely link route-fix`: keeps the two Tailscale routes (100.64.0.0/11, 100.96.0.0/11) alive on a Mac that runs Shadowrocket next to
 * Tailscale. The route change needs root, so a fixed helper runs as a root LaunchDaemon, installed once by the owner (an administrator
 * approval on this Mac). This file is the user side: install and remove, status, and the owner's pause / resume / run now / uninstall from
 * the web Tasks page through a tiny control file the helper reads (see helper-script.ts).
 */
export const ROUTE_FIX_NAME = "tailscale-route-fix";
export const ROUTE_FIX_DESCRIPTION = "Keeps the Tailscale routes working next to Shadowrocket (macOS root helper).";
export const ROUTE_FIX_INSTALL_COMMAND = "frely link route-fix install";
const LABEL = "cloud.frely.route-fix";
export const NETWORKS = ["100.64.0.0/11", "100.96.0.0/11"] as const;
const LIVE_MS = 150_000;

export interface RoutePaths {
  readonly control: string;
  readonly plist: string;
  readonly helper: string;
  readonly status: string;
  readonly events: string;
}

export function routePaths(): RoutePaths {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return {
    control: join(config, "frely", "route-fix-control"),
    plist: `/Library/LaunchDaemons/${LABEL}.plist`,
    helper: `/Library/PrivilegedHelperTools/${LABEL}`,
    status: "/var/db/frely/route-fix-status.json",
    events: "/var/db/frely/route-fix-events.log",
  };
}

export const helperDigest = (): string => createHash("sha256").update(HELPER_SCRIPT).digest("hex");

const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function routeFixPlist(controlFile: string, ownerUid: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n`
    + `<key>Label</key><string>${LABEL}</string>\n<key>ProgramArguments</key><array><string>/bin/bash</string><string>/Library/PrivilegedHelperTools/${LABEL}</string></array>\n`
    + `<key>EnvironmentVariables</key><dict><key>FRELY_CONTROL_FILE</key><string>${xml(controlFile)}</string><key>FRELY_OWNER_UID</key><string>${ownerUid}</string></dict>\n`
    + `<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>ThrottleInterval</key><integer>10</integer>\n<key>StandardOutPath</key><string>/dev/null</string>\n<key>StandardErrorPath</key><string>/dev/null</string>\n</dict></plist>\n`;
}

/** The commands the administrator approval runs as root. The file contents travel inside the command (base64), so nothing a user process can swap is copied. */
export function installScript(plist: string, paths: RoutePaths = routePaths()): string {
  const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
  return [
    "set -e", "umask 022",
    "mkdir -p /Library/PrivilegedHelperTools /Library/LaunchDaemons /var/db/frely",
    `echo '${b64(HELPER_SCRIPT)}' | base64 -D > '${paths.helper}'`,
    `chown root:wheel '${paths.helper}'`, `chmod 755 '${paths.helper}'`,
    `echo '${b64(plist)}' | base64 -D > '${paths.plist}'`,
    `chown root:wheel '${paths.plist}'`, `chmod 644 '${paths.plist}'`,
    "chown root:wheel /var/db/frely", "chmod 755 /var/db/frely",
    `launchctl bootout system/${LABEL} 2>/dev/null || true`,
    `launchctl bootstrap system '${paths.plist}'`,
    `launchctl kickstart -k system/${LABEL}`,
  ].join("\n");
}

export function removeScript(paths: RoutePaths = routePaths()): string {
  return [
    `launchctl bootout system/${LABEL} 2>/dev/null || true`,
    ...NETWORKS.map((net) => `route -n delete -net ${net} >/dev/null 2>&1 || true`),
    `rm -f '${paths.plist}' '${paths.helper}' '${paths.status}'`,
  ].join("\n");
}

export type Elevate = (script: string) => Promise<void>;

/** One administrator approval on this Mac (the system password or Touch ID dialog). Needs a logged-in desktop session. */
export const elevateWithOsascript: Elevate = async (script) => {
  try {
    await execFile("osascript", ["-e", "on run argv", "-e", 'do shell script (item 1 of argv) with administrator privileges with prompt "Frely needs your approval to keep the Tailscale routes working."', "-e", "end run", "--", script], { timeout: 180_000 });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/User canceled|-128/u.test(text)) throw new Error("The administrator approval was cancelled. Nothing was changed.");
    throw new Error(`The administrator approval did not complete (${text.split("\n")[0]}). Run this command on the Mac itself, in a logged-in desktop session.`);
  }
};

export interface RouteFixDeps { readonly platform?: NodeJS.Platform; readonly paths?: RoutePaths; readonly elevate?: Elevate; readonly uid?: number; readonly now?: () => number }

const requireMac = (deps: RouteFixDeps): void => {
  if ((deps.platform ?? process.platform) !== "darwin") throw new Error("frely link route-fix works on macOS only.");
};

async function writeControl(paths: RoutePaths, values: { enabled: boolean; runNow?: string }): Promise<void> {
  await mkdir(join(paths.control, ".."), { recursive: true, mode: 0o700 });
  const lines = [`enabled=${values.enabled ? 1 : 0}`, ...(values.runNow ? [`run-now=${values.runNow}`] : [])];
  await writeFile(paths.control, `${lines.join("\n")}\n`, { mode: 0o600 });
  await chmod(paths.control, 0o600);
}

interface Control { enabled: boolean; runNow?: string }
async function readControl(paths: RoutePaths): Promise<Control | undefined> {
  const raw = await readFile(paths.control, "utf8").catch(() => null);
  if (raw === null) return undefined;
  const control: Control = { enabled: true };
  for (const line of raw.split("\n")) {
    const [key, value] = line.split("=");
    if (key === "enabled") control.enabled = value !== "0";
    if (key === "run-now" && value && /^\d+$/u.test(value)) control.runNow = value;
  }
  return control;
}

export async function installRouteFix(deps: RouteFixDeps = {}): Promise<string> {
  requireMac(deps);
  const paths = deps.paths ?? routePaths();
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error("Run frely link route-fix install as your own user, not as root: the administrator approval is asked for inside.");
  await writeControl(paths, { enabled: true });
  await (deps.elevate ?? elevateWithOsascript)(installScript(routeFixPlist(paths.control, uid), paths));
  return "Installed. The helper keeps the Tailscale routes in place from now on, including after a restart. frely link route-fix status shows it; the web Tasks page can pause or remove it.";
}

export async function removeRouteFix(deps: RouteFixDeps = {}): Promise<string> {
  requireMac(deps);
  const paths = deps.paths ?? routePaths();
  if (await installed(paths)) await (deps.elevate ?? elevateWithOsascript)(removeScript(paths));
  await rm(paths.control, { force: true });
  return "Removed. The helper, its LaunchDaemon and the two routes are gone.";
}

async function installed(paths: RoutePaths): Promise<boolean> {
  const [plist, helper] = await Promise.all([stat(paths.plist).catch(() => null), stat(paths.helper).catch(() => null)]);
  return plist !== null && helper !== null;
}

export interface RouteFixEvent { readonly at: string; readonly result: string; readonly message: string }
export interface RouteFixInfo {
  readonly installed: boolean;
  readonly enabled: boolean;
  /** The helper has written a status in the last few minutes. */
  readonly running: boolean;
  readonly outdated: boolean;
  readonly interface?: string;
  readonly routesOk?: boolean;
  readonly lastRunAt?: string;
  readonly lastFixAt?: string;
  readonly error?: string;
  readonly events: readonly RouteFixEvent[];
}

/** `undefined` when this Mac never had the helper (nothing to show). After a web uninstall the control file remains, so the page can say "not installed". */
export async function readRouteFix(deps: RouteFixDeps = {}): Promise<RouteFixInfo | undefined> {
  if ((deps.platform ?? process.platform) !== "darwin") return undefined;
  const paths = deps.paths ?? routePaths();
  const [control, isInstalled] = await Promise.all([readControl(paths), installed(paths)]);
  if (control === undefined && !isInstalled) return undefined;
  const status = await readFile(paths.status, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, () => null);
  const events = await readFile(paths.events, "utf8").then((text) => text.split("\n").filter(Boolean).map((line): RouteFixEvent => { const [at = "", result = "", message = ""] = line.split("\t"); return { at, result, message }; }), () => [] as RouteFixEvent[]);
  const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;
  const lastRunAt = text(status?.lastRunAt);
  const now = (deps.now ?? Date.now)();
  const installedHelper = isInstalled ? await readFile(paths.helper, "utf8").catch(() => null) : null;
  const error = text(status?.error);
  const interfaceName = text(status?.interface);
  return {
    installed: isInstalled, enabled: control?.enabled ?? true,
    running: isInstalled && lastRunAt !== undefined && now - Date.parse(lastRunAt) < LIVE_MS,
    outdated: installedHelper !== null && createHash("sha256").update(installedHelper).digest("hex") !== helperDigest(),
    ...(interfaceName ? { interface: interfaceName } : {}),
    ...(typeof status?.routesOk === "boolean" ? { routesOk: status.routesOk } : {}),
    ...(lastRunAt ? { lastRunAt } : {}),
    ...(events.filter((event) => event.result === "fixed").at(-1)?.at ? { lastFixAt: events.filter((event) => event.result === "fixed").at(-1)!.at } : {}),
    ...(error ? { error } : {}),
    events: events.slice(-5).reverse(),
  };
}

export function formatRouteFix(info: RouteFixInfo | undefined): string {
  if (info === undefined || !info.installed) return `Not installed. Install it with: ${ROUTE_FIX_INSTALL_COMMAND}\n`;
  return [
    `Installed${info.enabled ? "" : " (paused)"}${info.running ? "" : "; the helper has not reported in the last few minutes"}.`,
    `Tailscale interface: ${info.interface ?? "not found"}; routes in place: ${info.routesOk === undefined ? "unknown" : info.routesOk ? "yes" : "no"}.`,
    ...(info.lastRunAt ? [`Last check: ${info.lastRunAt}${info.lastFixAt ? `; last repair: ${info.lastFixAt}` : ""}.`] : []),
    ...(info.error ? [`Problem: ${info.error}.`] : []),
    ...(info.outdated ? [`The installed helper differs from this frely's helper (version ${HELPER_VERSION}). It is not updated automatically; run ${ROUTE_FIX_INSTALL_COMMAND} again to approve the new copy.`] : []),
  ].join("\n") + "\n";
}

export type RouteFixAction = "run" | "pause" | "resume" | "uninstall";

/** The owner's actions from the web. None needs root: the helper reads the control file and acts on itself. */
export async function controlRouteFix(action: RouteFixAction, deps: RouteFixDeps = {}): Promise<{ status: string }> {
  requireMac(deps);
  const paths = deps.paths ?? routePaths();
  if (!await installed(paths)) throw new Error(`The route helper is not installed on this computer. Install it on the Mac with: ${ROUTE_FIX_INSTALL_COMMAND}`);
  const control = await readControl(paths) ?? { enabled: true };
  if (action === "uninstall") {
    await mkdir(join(paths.control, ".."), { recursive: true, mode: 0o700 });
    await writeFile(paths.control, `enabled=${control.enabled ? 1 : 0}\nuninstall=1\n`, { mode: 0o600 });
    return { status: "uninstalling" };
  }
  if (action === "run") { await writeControl(paths, { enabled: control.enabled, runNow: String((deps.now ?? Date.now)()) }); return { status: "started" }; }
  await writeControl(paths, { enabled: action === "resume", ...(control.runNow ? { runNow: control.runNow } : {}) });
  return { status: "updated" };
}

export async function runRouteFixCommand(args: readonly string[], out: (text: string) => void, deps: RouteFixDeps = {}): Promise<number> {
  const [action] = args;
  if (action === "install") { out(`${await installRouteFix(deps)}\n`); return 0; }
  if (action === "remove") { out(`${await removeRouteFix(deps)}\n`); return 0; }
  if (action === "status") {
    requireMac(deps);
    const info = await readRouteFix(deps);
    out(args.includes("--json") ? `${JSON.stringify(info ?? { installed: false })}\n` : formatRouteFix(info));
    return 0;
  }
  out("Usage: frely link route-fix install|status [--json]|remove\n");
  return action === undefined ? 0 : 1;
}
