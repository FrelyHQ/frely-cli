import { describeOcuRuntime, resolveExternalOcuBinary } from "./external.js";
import { OCU_INSTALL_GUIDANCE, runOcuDoctor } from "./ocu.js";

/**
 * Computer use runs on externally installed drivers (Cua unlocked, OCU for
 * Locked Use). Frely installs neither: `frely link computer on` only lifts
 * the local veto, reports whether a verified external OCU was discovered,
 * and walks its permission check. A missing OCU is guidance, not a failure
 * — Cua alone still serves the unlocked path.
 */
export interface AddonDeps {
  platform?: NodeJS.Platform;
  /** Verified external OCU binary, or null when not installed. */
  ocuBinary?: () => Promise<string | null>;
  ocuDoctor?: (binary: string) => Promise<string>;
}

const message = (error: unknown): string => error instanceof Error ? error.message.split("\n")[0]! : "failed";

export interface ComputerAddonCheck {
  ocu: "present" | "missing";
  /** Official install guidance when OCU is missing. */
  guidance?: string;
}

/** Discovery only: reports the external OCU state, installs nothing. */
export async function checkComputerAddon(deps: AddonDeps = {}): Promise<ComputerAddonCheck> {
  const binary = await (deps.ocuBinary ?? (() => resolveExternalOcuBinary()))().catch(() => null);
  return binary ? { ocu: "present" } : { ocu: "missing", guidance: OCU_INSTALL_GUIDANCE };
}

export interface PermissionWalk { text: string }

/** Runs the external OCU permission check (macOS and Windows) so its prompts are walked once. */
export async function walkComputerPermissions(deps: AddonDeps = {}): Promise<PermissionWalk> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") return { text: "" };
  const binary = await (deps.ocuBinary ?? (() => resolveExternalOcuBinary()))().catch(() => null);
  if (!binary) return { text: `Open Computer Use is not installed, so its permission check was skipped. ${OCU_INSTALL_GUIDANCE}` };
  const doctor = deps.ocuDoctor ?? runOcuDoctor;
  const guide = await doctor(binary).catch((error: unknown) => `Permission check could not run: ${message(error)}. Run \`frely doctor computer\` later.`);
  return { text: guide ? `Computer-use permission check:\n${guide}` : "" };
}

export interface AddonState { ocuInstalled: boolean; ocuVersion: string }

export async function computerAddonState(deps: AddonDeps = {}): Promise<AddonState> {
  if (deps.ocuBinary) {
    const binary = await deps.ocuBinary().catch(() => null);
    return { ocuInstalled: Boolean(binary), ocuVersion: "unknown" };
  }
  const runtime = await describeOcuRuntime().catch(() => null);
  return { ocuInstalled: runtime?.installed ?? false, ocuVersion: runtime?.version ?? "unknown" };
}

/** One line for status output: whether the external OCU driver is installed. */
export function addonSummary(state: AddonState): string {
  return `Open Computer Use (external): ${state.ocuInstalled ? `installed (${state.ocuVersion})` : "not installed"}`;
}
