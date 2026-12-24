import { access } from "node:fs/promises";
import { describeOcuRuntime } from "./external.js";
import { OCU_VERSION, ocuBinaryPath, runOcuDoctor } from "./ocu.js";
import { readRuntimeChoiceSync } from "./state.js";
import { installOcuRuntime } from "./runtime.js";

/**
 * The computer-use add-on is one runtime: open-computer-use. `frely link computer on` installs it
 * (a real app in ~/Applications on macOS) and walks its permission check. Desktop takeover and
 * Frely Desktop Helper were removed; nothing here installs or reports them.
 */
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

export type RuntimeInstall = "installed" | "present" | "unsupported" | "failed";
export interface AddonInstallResult { ocu: RuntimeInstall; errors: { ocu?: string } }

export interface AddonDeps {
  platform?: NodeJS.Platform;
  ocuPresent?: () => Promise<boolean>;
  installOcu?: () => Promise<unknown>;
  ocuDoctor?: () => Promise<string>;
}

const message = (error: unknown): string => error instanceof Error ? error.message.split("\n")[0]! : "failed";

const ocuPresentDefault = (platform: NodeJS.Platform) => async (): Promise<boolean> =>
  platform === "darwin" && !process.env.FRELY_COMPUTER_BIN && readRuntimeChoiceSync().source !== "external"
    ? (await describeOcuRuntime()).installed
    : exists(ocuBinaryPath());

/** Installs the computer-use runtime. An external/override runtime is the owner's choice and is never replaced. */
export async function installComputerAddon(deps: AddonDeps = {}): Promise<AddonInstallResult> {
  const platform = deps.platform ?? process.platform;
  const result: AddonInstallResult = { ocu: "present", errors: {} };
  // Explicit `link computer on`: always run the managed install so a cache symlink migrates to the
  // real ~/Applications bundle and a deleted bundle (opt-out) is reinstalled only by this command.
  const managed = !process.env.FRELY_COMPUTER_BIN && readRuntimeChoiceSync().source !== "external";
  const wasPresent = await (deps.ocuPresent ?? ocuPresentDefault(platform))();
  if (!wasPresent || (managed && !deps.installOcu)) {
    try {
      await (deps.installOcu ?? (() => installOcuRuntime({ explicit: true })))();
      result.ocu = wasPresent ? "present" : "installed";
    } catch (error) { result.ocu = "failed"; result.errors.ocu = message(error); }
  }
  return result;
}

export interface PermissionWalk { text: string }

/** Runs the computer-use permission check (macOS and Windows) so its prompts are walked once. */
export async function walkComputerPermissions(deps: AddonDeps = {}): Promise<PermissionWalk> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") return { text: "" };
  const doctor = deps.ocuDoctor ?? (() => runOcuDoctor());
  const guide = await doctor().catch((error: unknown) => `Permission check could not run: ${message(error)}. Run \`frely doctor computer\` later.`);
  return { text: guide ? `Computer-use permission check:\n${guide}` : "" };
}

export interface AddonState { ocuInstalled: boolean; ocuVersion: string }

export async function computerAddonState(deps: Pick<AddonDeps, "platform" | "ocuPresent"> = {}): Promise<AddonState> {
  const platform = deps.platform ?? process.platform;
  return {
    ocuInstalled: await (deps.ocuPresent ?? ocuPresentDefault(platform))(),
    ocuVersion: OCU_VERSION,
  };
}

/** One line for status output: whether the computer-use runtime is installed. */
export function addonSummary(state: AddonState): string {
  return `Computer-use runtime: ${state.ocuInstalled ? `installed (${state.ocuVersion})` : "not installed"}`;
}

/** Appended to `on` output: a runtime that could not be installed is fatal to the command that needs it. */
export function addonWarning(result: AddonInstallResult): string {
  if (result.errors.ocu) throw new Error(`Could not install the computer-use runtime: ${result.errors.ocu}`);
  return "";
}
