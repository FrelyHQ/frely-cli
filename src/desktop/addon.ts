import { spawn } from "node:child_process";
import { access, lstat } from "node:fs/promises";
import { join } from "node:path";
import { describeOcuRuntime } from "../computer/external.js";
import { OCU_VERSION, ocuBinaryPath, runOcuDoctor } from "../computer/ocu.js";
import { readRuntimeChoiceSync } from "../computer/state.js";
import { installOcuRuntime } from "../computer/runtime.js";
import { DesktopHelper, desktopHelperPath, type DesktopReady } from "../device/desktop-helper.js";
import { DESKTOP_HELPER_VERSION, installDesktopHelper } from "./install.js";

/**
 * The desktop add-on is two runtimes that always travel together: the computer-use runtime (open-computer-use, every platform)
 * and Frely Desktop Helper (macOS only). Either `frely link computer on` or `frely link desktop on` installs both and walks the
 * permission prompts once, in order. Each feature keeps its own local veto, web switch and approval rules; nothing here turns one on.
 */
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export type RuntimeInstall = "installed" | "present" | "unsupported" | "failed";
export interface AddonInstallResult { ocu: RuntimeInstall; helper: RuntimeInstall; errors: { ocu?: string; helper?: string } }

export interface AddonDeps {
  platform?: NodeJS.Platform;
  ocuPresent?: () => Promise<boolean>;
  installOcu?: () => Promise<unknown>;
  helperPresent?: () => Promise<boolean>;
  installHelper?: () => Promise<{ path: string; installed: boolean }>;
  /** Starts the helper briefly and asks macOS (without prompting) which permissions it has. */
  readHelperPermissions?: () => Promise<DesktopReady | undefined>;
  /** Opens the helper's own macOS permission prompts (only the helper itself can ask for its permissions). */
  requestHelperPermissions?: () => void;
  ocuDoctor?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the helper's permissions before moving on to the next prompt, and how often to look. */
  waitMs?: number;
  pollMs?: number;
}

/** True only for the real ~/Applications bundle; a pre-P1 symlink does not count as installed. */
export async function helperInstalled(): Promise<boolean> {
  const app = desktopHelperPath();
  const entry = await lstat(app).catch(() => null);
  return Boolean(entry?.isDirectory() && !entry.isSymbolicLink()) &&
    exists(join(app, "Contents", "MacOS", "frely-desktop-helper"));
}

/** Starts the helper briefly to ask macOS whether it may record the screen and post input. */
export async function readHelperPermissions(): Promise<DesktopReady | undefined> {
  try {
    const { helper, ready } = await DesktopHelper.open({}, {}, AbortSignal.timeout(15_000));
    helper.close("status_only");
    return ready;
  } catch { return undefined; }
}

export function requestHelperPermissions(path: string = desktopHelperPath()): void {
  spawn("open", ["-n", path, "--args", "--request-permissions"], { stdio: "ignore", detached: true }).unref();
}

const message = (error: unknown): string => error instanceof Error ? error.message.split("\n")[0]! : "failed";

/** Installs both runtimes. One failing does not stop the other; the result says which one failed and why. */
export async function installDesktopAddon(deps: AddonDeps = {}): Promise<AddonInstallResult> {
  const platform = deps.platform ?? process.platform;
  const result: AddonInstallResult = { ocu: "present", helper: platform === "darwin" ? "present" : "unsupported", errors: {} };
  // Explicit `link ... on`: always run the managed install so a cache symlink migrates to the real
  // ~/Applications bundle and a deleted bundle (opt-out) is reinstalled only by this command.
  // An external/override runtime is the owner's choice and is never replaced.
  const managed = !process.env.FRELY_COMPUTER_BIN && readRuntimeChoiceSync().source !== "external";
  const ocuPresent = deps.ocuPresent ?? (async () => managed && platform === "darwin"
    ? (await describeOcuRuntime()).installed
    : exists(ocuBinaryPath()));
  const wasPresent = await ocuPresent();
  if (!wasPresent || (managed && !deps.installOcu)) {
    try {
      await (deps.installOcu ?? (() => installOcuRuntime({ explicit: true })))();
      result.ocu = wasPresent ? "present" : "installed";
    } catch (error) { result.ocu = "failed"; result.errors.ocu = message(error); }
  }
  if (platform === "darwin") {
    try {
      const installed = await (deps.installHelper ?? (() => installDesktopHelper({ explicit: true })))();
      result.helper = installed.installed ? "installed" : "present";
    } catch (error) { result.helper = "failed"; result.errors.helper = message(error); }
  }
  return result;
}

const allOn = (ready: DesktopReady | undefined): boolean => ready?.screenCapture === true && ready.accessibility === true;

export interface PermissionWalk { text: string; helper?: DesktopReady; helperReady: boolean }

/**
 * Walks the permission prompts once, in order, so two prompts never compete: the helper first (macOS), then the computer-use runtime
 * (macOS and Windows). If the helper's permissions are not all on within `waitMs`, the runtime's check is left for `frely doctor computer`.
 */
export async function walkDesktopPermissions(deps: AddonDeps = {}): Promise<PermissionWalk> {
  const platform = deps.platform ?? process.platform;
  const sleep = deps.sleep ?? sleepMs;
  const lines: string[] = [];
  let helper: DesktopReady | undefined;
  let helperReady = true;
  if (platform === "darwin" && await (deps.helperPresent ?? helperInstalled)()) {
    const read = deps.readHelperPermissions ?? readHelperPermissions;
    helper = await read();
    if (!allOn(helper)) {
      (deps.requestHelperPermissions ?? requestHelperPermissions)();
      const deadline = Date.now() + (deps.waitMs ?? 120_000);
      while (!allOn(helper) && Date.now() < deadline) {
        await sleep(deps.pollMs ?? 4_000);
        helper = await read();
      }
      helperReady = allOn(helper);
      const count = Number(helper?.screenCapture === true) + Number(helper?.accessibility === true);
      lines.push(helperReady
        ? "Frely Desktop Helper: Screen Recording and Accessibility are on (2 of 2)."
        : `Frely Desktop Helper: ${count} of 2 permissions on. Turn on the rest in the macOS prompt (Accessibility first), then run \`frely doctor\`; the computer-use permission check waits until then.`);
    } else lines.push("Frely Desktop Helper: Screen Recording and Accessibility are already on (2 of 2).");
  }
  if (helperReady && (platform === "darwin" || platform === "win32")) {
    const doctor = deps.ocuDoctor ?? (() => runOcuDoctor());
    const guide = await doctor().catch((error: unknown) => `Permission check could not run: ${message(error)}. Run \`frely doctor computer\` later.`);
    if (guide) lines.push(`Computer-use permission check:\n${guide}`);
  }
  return { text: lines.join("\n"), ...(helper ? { helper } : {}), helperReady };
}

export interface AddonState { ocuInstalled: boolean; ocuVersion: string; helperInstalled: boolean; helperVersion: string; helperSupported: boolean }

export async function desktopAddonState(deps: Pick<AddonDeps, "platform" | "ocuPresent" | "helperPresent"> = {}): Promise<AddonState> {
  const supported = (deps.platform ?? process.platform) === "darwin";
  return {
    ocuInstalled: await (deps.ocuPresent ?? (async () => (deps.platform ?? process.platform) === "darwin" &&
      !process.env.FRELY_COMPUTER_BIN && readRuntimeChoiceSync().source !== "external"
      ? (await describeOcuRuntime()).installed
      : exists(ocuBinaryPath())))(),
    ocuVersion: OCU_VERSION,
    helperInstalled: supported && await (deps.helperPresent ?? helperInstalled)(),
    helperVersion: DESKTOP_HELPER_VERSION,
    helperSupported: supported,
  };
}

/** One line for status output: whether each runtime of the add-on is installed. */
export function addonSummary(state: AddonState): string {
  const ocu = `computer-use runtime ${state.ocuInstalled ? `installed (${state.ocuVersion})` : "not installed"}`;
  const helper = !state.helperSupported ? "Desktop Helper not available on this system" : `Desktop Helper ${state.helperInstalled ? `installed (${state.helperVersion})` : "not installed"}`;
  return `Desktop add-on: ${ocu}; ${helper}`;
}

/** Appended to `on` output: names a runtime that could not be installed. Only the runtime the command itself needs is fatal. */
export function addonWarning(result: AddonInstallResult, needs: "ocu" | "helper"): string {
  const other = needs === "ocu" ? "helper" : "ocu";
  const name = { ocu: "computer-use runtime", helper: "Frely Desktop Helper" } as const;
  if (result.errors[needs]) throw new Error(`Could not install the ${name[needs]}: ${result.errors[needs]}`);
  return result.errors[other] ? `The ${name[other]} could not be installed (${result.errors[other]}); run the other \`frely link\` command again to retry.` : "";
}
