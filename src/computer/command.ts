import { subcommandUsage } from "../agent-help.js";
import { loadManualEntries, removeManualEntry } from "../runtime/local-mcp.js";
import { COMPUTER_MCP_NAME, computerLocallyVetoed, setComputerLocalVeto } from "./builtin.js";
import { checkComputerAddon, computerAddonState, walkComputerPermissions } from "./addon.js";
import {
  clearRuntimeChoice, describeOcuRuntime, detectExternalOcu, resolveExternalOcuBinary,
  saveRuntimeChoice, verifyExternalOcu, type ExternalCandidate, type RuntimeDescription,
} from "./external.js";
import { OCU_INSTALL_GUIDANCE, runOcuDoctor } from "./ocu.js";
import { fetchLockedUseStatus, formatLockedUse, lockedUseBlocker, runLockedUseCommand } from "./locked-use.js";

/** An entry named `computer` that an earlier `frely link computer on` registered by hand; the built-in entry replaces it. */
async function removeLegacyEntry(): Promise<boolean> {
  if (!(await loadManualEntries().catch(() => [])).some((entry) => entry.name === COMPUTER_MCP_NAME)) return false;
  await removeManualEntry(COMPUTER_MCP_NAME);
  return true;
}

const sourceLabel = (source: RuntimeDescription["source"]) =>
  source === "external" ? "user-installed" : source === "override" ? "FRELY_COMPUTER_BIN override" : "not installed";
const runtimeLine = (runtime: RuntimeDescription) =>
  runtime.installed
    ? `Runtime: open-computer-use ${runtime.version} (${sourceLabel(runtime.source)}${runtime.pinned ? ", pinned" : ", discovered"}), ${runtime.appPath ?? runtime.binary}`
    : `Runtime: open-computer-use not installed. ${runtime.detail ? `${runtime.detail} ` : ""}${runtime.guidance ?? OCU_INSTALL_GUIDANCE}`;

/** `frely link computer runtime [--json] | runtime use external [--path <binary>] | runtime use managed` */
async function runRuntimeCommand(args: string[]): Promise<string> {
  const json = args.includes("--json");
  if (args[0] === "use" && args[1] === "managed") {
    // The managed runtime is gone: Frely no longer downloads, installs or
    // updates OCU, and there is no managed fallback to switch back to.
    await clearRuntimeChoice().catch(() => undefined);
    throw new Error(`The Frely-managed computer-use runtime has been removed; Open Computer Use is externally installed only. ${OCU_INSTALL_GUIDANCE}`);
  }
  if (args[0] === "use" && args[1] === "external") {
    const pathIndex = args.indexOf("--path");
    let candidate: ExternalCandidate | undefined;
    if (pathIndex >= 0 && args[pathIndex + 1]) {
      candidate = { binary: args[pathIndex + 1]!, origin: "path" };
    } else {
      const candidates = await detectExternalOcu();
      if (candidates.length === 0) throw new Error(`No user-installed open-computer-use found in /Applications, ~/Applications or on PATH (Homebrew/npm). ${OCU_INSTALL_GUIDANCE}`);
      if (candidates.length > 1) throw new Error(`Several user-installed copies found; pick one explicitly:\n${candidates.map(c => `  frely link computer runtime use external --path ${JSON.stringify(c.binary)}`).join("\n")}`);
      candidate = candidates[0];
    }
    // Explicit pin plus signature/version verification; the pin is
    // re-verified on every use, so a replaced binary is never run silently.
    const verified = await verifyExternalOcu(candidate!);
    await saveRuntimeChoice({ source: "external", binary: verified.binary, ...(verified.appPath ? { appPath: verified.appPath } : {}),
      version: verified.version, ...(verified.bundleId ? { bundleId: verified.bundleId } : {}),
      ...(verified.teamId ? { teamId: verified.teamId } : {}), optedAt: new Date().toISOString() });
    return [`Computer use now uses your installed open-computer-use ${verified.version} (signature and version verified).`,
      `Path: ${verified.appPath ?? verified.binary}`,
      process.platform === "darwin" ? "Grant Accessibility and Screen Recording to this exact app; permissions granted to another copy do not carry over. Confirm Locked Use pre-authorization before the screen locks." : "",
    ].filter(Boolean).join("\n") + "\n";
  }
  if (args.length === 0 || (args.length === 1 && json)) {
    const runtime = await describeOcuRuntime();
    const candidates = await detectExternalOcu().catch(() => []);
    if (json) return `${JSON.stringify({ runtime, externalCandidates: candidates })}\n`;
    return [runtimeLine(runtime),
      candidates.length
        ? `User-installed copies detected:\n${candidates.map(c => `  ${c.appPath ?? c.binary}`).join("\n")}\nPin one with \`frely link computer runtime use external\`; an unpinned verified copy is discovered automatically.`
        : "No user-installed open-computer-use detected.",
    ].join("\n") + "\n";
  }
  throw new Error(`Unknown runtime command.\n${subcommandUsage("computer")}`);
}

/**
 * `frely link computer on|off|status|runtime`. Computer use is a built-in local MCP named `computer`: every device offers it, and the
 * switch on the Frely connections page (which asks for a passkey or authenticator code) is what turns it on for remote clients.
 * The drivers (Cua, OCU) are externally installed; Frely discovers and routes between them and installs neither.
 * `off` is a local veto the web cannot override; `on` lifts it.
 */
export async function runComputerCommand(args: string[]): Promise<string> {
  const action = args[0];
  if (action === undefined) return subcommandUsage("computer");
  if (action === "runtime") return runRuntimeCommand(args.slice(1));
  if (action === "locked-use") return runLockedUseCommand(args.slice(1));
  if (action === "on") {
    // Lifting the veto is all Frely does: no runtime is downloaded or
    // installed. A missing external OCU is reported with install guidance
    // and does not block the Cua-only unlocked path.
    const addon = await checkComputerAddon();
    await setComputerLocalVeto(false);
    await removeLegacyEntry();
    const runtime = await describeOcuRuntime();
    const walk = await walkComputerPermissions();
    return [
      "Computer use is allowed on this device. It stays off until you turn it on for this device on the Frely connections page.",
      "While it is on, a connected client can see this screen and operate apps as you, except terminals, password managers, OS security prompts, system settings and Frely itself.",
      "Drivers are externally installed and routed by lock state: Cua Driver while unlocked, Open Computer Use (Locked Use) while locked. Frely installs neither.",
      runtimeLine(runtime),
      addon.ocu === "missing" ? "Without Open Computer Use, locked-screen continuation is unavailable until it is installed." : "",
      walk.text,
      process.platform === "darwin" ? "macOS: grant Accessibility and Screen Recording to each driver app in System Settings if asked (`frely doctor computer --open-settings` jumps to the right panes)." : "",
      "Block it on this device at any time with `frely link computer off`; the web page cannot override that.",
    ].filter(Boolean).join("\n") + "\n";
  }
  if (action === "doctor") {
    const runtime = await describeOcuRuntime();
    const binary = await resolveExternalOcuBinary();
    const output = binary ? await runOcuDoctor(binary) : runtimeLine(runtime);
    const notes = [
      ...(binary ? [runtimeLine(runtime)] : []),
      ...(args.includes("--open-settings") && process.platform !== "darwin"
        ? ["--open-settings jumps to macOS System Settings panes; on this platform grant the permissions the check above names in your OS settings."]
        : []),
    ];
    return `${output || "Permission check finished."}\n${notes.join("\n")}${notes.length ? "\n" : ""}`;
  }
  if (action === "off") {
    const vetoed = await computerLocallyVetoed();
    await setComputerLocalVeto(true);
    await removeLegacyEntry();
    return vetoed ? "Computer use was already blocked on this device.\n" : "Computer use is blocked on this device. The Frely connections page cannot turn it on until you run `frely link computer on`.\n";
  }
  if (action === "status") {
    const enabled = !(await computerLocallyVetoed());
    const runtime = await describeOcuRuntime();
    const addon = await computerAddonState();
    const lockedUse = process.platform === "darwin" && runtime.binary && runtime.installed
      ? await fetchLockedUseStatus(runtime.binary).catch(() => null) : null;
    const value = { enabled, runtimeVersion: runtime.version, runtimeSource: runtime.source,
      ...(runtime.appPath ?? runtime.binary ? { runtimePath: runtime.appPath ?? runtime.binary } : {}),
      runtimeInstalled: runtime.installed, ...(runtime.pinned ? { runtimePinned: true } : {}),
      ...(runtime.installed ? {} : { runtimeGuidance: runtime.guidance ?? OCU_INSTALL_GUIDANCE }),
      addon,
      ...(process.platform === "darwin" ? { lockedUse, ...(lockedUseBlocker(lockedUse) ? { lockedUseBlocker: lockedUseBlocker(lockedUse) } : {}) } : {}) };
    if (args.includes("--json")) return `${JSON.stringify(value)}\n`;
    return `Computer use: ${enabled ? "allowed here (turn it on for this device on the Frely connections page)" : "blocked on this device (run `frely link computer on` to allow it)"}\n${runtimeLine(runtime)}\n${process.platform === "darwin" ? formatLockedUse(lockedUse) : ""}`;
  }
  throw new Error(`Unknown computer command.\n${subcommandUsage("computer")}`);
}
