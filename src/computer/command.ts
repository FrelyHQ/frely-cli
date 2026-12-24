import { subcommandUsage } from "../agent-help.js";
import { loadManualEntries, removeManualEntry } from "../runtime/local-mcp.js";
import { COMPUTER_MCP_NAME, computerLocallyVetoed, setComputerLocalVeto } from "./builtin.js";
import { addonWarning, desktopAddonState, installDesktopAddon, walkDesktopPermissions } from "../desktop/addon.js";
import {
  clearRuntimeChoice, describeOcuRuntime, detectExternalOcu, installOcuShims, saveRuntimeChoice,
  shimSummary, verifyExternalOcu, type ExternalCandidate,
} from "./external.js";
import { OCU_VERSION, runOcuDoctor } from "./ocu.js";
import { installOcuRuntime } from "./runtime.js";
import { pruneManagedOcuVersions, reachableOcuBinary } from "./managed-upgrade.js";
import { fetchLockedUseStatus, formatLockedUse, lockedUseBlocker, runLockedUseCommand } from "./locked-use.js";

/** An entry named `computer` that an earlier `frely link computer on` registered by hand; the built-in entry replaces it. */
async function removeLegacyEntry(): Promise<boolean> {
  if (!(await loadManualEntries().catch(() => [])).some((entry) => entry.name === COMPUTER_MCP_NAME)) return false;
  await removeManualEntry(COMPUTER_MCP_NAME);
  return true;
}

const sourceLabel = (source: string) =>
  source === "external" ? "user-installed, opted in" : source === "override" ? "FRELY_COMPUTER_BIN override"
  : source === "managed-applications" ? "Frely-managed, ~/Applications" : "Frely-managed";
const recoveryLine = (runtime: { optedOut?: boolean; conflict?: boolean; recovery?: string; appPath?: string }) =>
  runtime.optedOut ? `Open Computer Use was removed from ${runtime.appPath ?? "~/Applications"}. Frely will not reinstall it silently; run \`${runtime.recovery ?? "frely link computer on"}\` to install it again.`
  : runtime.conflict ? `${runtime.appPath ?? "~/Applications/Open Computer Use.app"} was not installed by Frely and is left untouched. Opt into it with \`frely link computer runtime use external\`, or remove it and run \`frely link computer on\`.`
  : "";

/** `frely link computer runtime [use external [--path <binary>] | use managed]` */
async function runRuntimeCommand(args: string[]): Promise<string> {
  const json = args.includes("--json");
  if (args[0] === "use" && args[1] === "managed") {
    await clearRuntimeChoice();
    // Explicit switch back: installs/publishes the managed app now (also the opt-out recovery path).
    if (!process.env.FRELY_COMPUTER_BIN) await installOcuRuntime({ explicit: true }).catch((error: unknown) => {
      throw error instanceof Error ? error : new Error("Could not install the Frely-managed runtime.");
    });
    const runtime = await describeOcuRuntime();
    const shims = runtime.installed ? shimSummary(await installOcuShims(runtime.binary)) : "";
    return [`Computer use now uses the Frely-managed runtime (open-computer-use ${OCU_VERSION}).`,
      `Path: ${runtime.appPath ?? runtime.binary}${runtime.installed ? "" : " (installs on first use)"}`,
      process.platform === "darwin" ? "Grant Accessibility and Screen Recording to this exact app; permissions granted to another copy do not carry over." : "",
      shims].filter(Boolean).join("\n") + "\n";
  }
  if (args[0] === "use" && args[1] === "external") {
    const pathIndex = args.indexOf("--path");
    let candidate: ExternalCandidate | undefined;
    if (pathIndex >= 0 && args[pathIndex + 1]) {
      candidate = { binary: args[pathIndex + 1]!, origin: "path" };
    } else {
      const candidates = await detectExternalOcu();
      if (candidates.length === 0) throw new Error("No user-installed open-computer-use found in /Applications or on PATH (Homebrew/npm). Install it first, or keep the Frely-managed runtime.");
      if (candidates.length > 1) throw new Error(`Several user-installed copies found; pick one explicitly:\n${candidates.map(c => `  frely link computer runtime use external --path ${JSON.stringify(c.binary)}`).join("\n")}`);
      candidate = candidates[0];
    }
    // Explicit opt-in plus signature/version verification; detection alone never selects a copy.
    const verified = await verifyExternalOcu(candidate!);
    await saveRuntimeChoice({ source: "external", binary: verified.binary, ...(verified.appPath ? { appPath: verified.appPath } : {}),
      version: verified.version, ...(verified.bundleId ? { bundleId: verified.bundleId } : {}),
      ...(verified.teamId ? { teamId: verified.teamId } : {}), optedAt: new Date().toISOString() });
    const shims = shimSummary(await installOcuShims(verified.binary));
    return [`Computer use now uses your installed open-computer-use ${verified.version} (signature and version verified).`,
      `Path: ${verified.appPath ?? verified.binary}`,
      process.platform === "darwin" ? "Grant Accessibility and Screen Recording to this exact app; permissions granted to the managed copy do not carry over." : "",
      "Switch back any time with `frely link computer runtime use managed`.",
      shims].filter(Boolean).join("\n") + "\n";
  }
  if (args.length === 0 || (args.length === 1 && json)) {
    const runtime = await describeOcuRuntime();
    const candidates = await detectExternalOcu().catch(() => []);
    if (json) return `${JSON.stringify({ runtime, externalCandidates: candidates })}\n`;
    return [`Runtime: open-computer-use ${runtime.version} (${sourceLabel(runtime.source)}), ${runtime.installed ? "installed" : "not installed yet"}`,
      `Path: ${runtime.appPath ?? runtime.binary}`,
      recoveryLine(runtime),
      candidates.length ? `User-installed copies detected (not used until you opt in):\n${candidates.map(c => `  ${c.appPath ?? c.binary}`).join("\n")}\nOpt in with \`frely link computer runtime use external\`; switch back with \`frely link computer runtime use managed\`.` : "No user-installed open-computer-use detected.",
    ].filter(Boolean).join("\n") + "\n";
  }
  throw new Error(`Unknown runtime command.\n${subcommandUsage("computer")}`);
}

/**
 * `frely link computer on|off|status|runtime`. Computer use is a built-in local MCP named `computer`: every device offers it, and the
 * switch on the Frely connections page (which asks for a passkey or authenticator code) is what turns it on for remote clients.
 * The runtime is installed on first use. `off` is a local veto the web cannot override; `on` lifts it.
 */
export async function runComputerCommand(args: string[]): Promise<string> {
  const action = args[0];
  if (action === undefined) return subcommandUsage("computer");
  if (action === "runtime") return runRuntimeCommand(args.slice(1));
  if (action === "locked-use") return runLockedUseCommand(args.slice(1));
  if (action === "on") {
    // Lifting the veto is all that is needed; downloading the pinned runtimes (checksums verified) now only saves the wait on first use.
    // The computer-use runtime and Frely Desktop Helper (macOS) install together, and their permission prompts are walked once, in order.
    const addon = await installDesktopAddon();
    const warning = addonWarning(addon, "ocu");
    await setComputerLocalVeto(false);
    await removeLegacyEntry();
    await pruneManagedOcuVersions().catch(() => []);
    const runtime = await describeOcuRuntime();
    const shims = runtime.installed ? shimSummary(await installOcuShims(runtime.binary)) : "";
    const walk = await walkDesktopPermissions();
    return [
      "Computer use is allowed on this device. It stays off until you turn it on for this device on the Frely connections page.",
      "While it is on, a connected client can see this screen and operate apps as you, except terminals, password managers, OS security prompts, system settings and Frely itself.",
      addon.ocu === "installed" ? `Installed the computer-use runtime (open-computer-use ${OCU_VERSION}, checksum verified${process.platform === "darwin" ? ", in ~/Applications" : ""}).` : "",
      `Runtime: open-computer-use ${runtime.version} (${sourceLabel(runtime.source)}), ${runtime.appPath ?? runtime.binary}`,
      addon.helper === "installed" ? "Installed Frely Desktop Helper too, in ~/Applications (desktop takeover stays blocked until you run `frely link desktop on`)." : "",
      warning,
      shims,
      walk.text,
      process.platform === "darwin" ? "macOS: grant Accessibility and Screen Recording to \"Open Computer Use\" in System Settings if asked (`frely doctor computer --open-settings` jumps to the right panes)." : "",
      "Block it on this device at any time with `frely link computer off`; the web page cannot override that.",
    ].filter(Boolean).join("\n") + "\n";
  }
  if (action === "doctor") {
    const runtime = await describeOcuRuntime();
    const recovery = recoveryLine(runtime);
    const output = runtime.optedOut ? recovery : await runOcuDoctor(await reachableOcuBinary() ?? undefined);
    const notes = [
      `Runtime: open-computer-use ${runtime.version} (${sourceLabel(runtime.source)}), ${runtime.appPath ?? runtime.binary}`,
      ...(runtime.optedOut ? [] : recovery ? [recovery] : []),
      ...(args.includes("--open-settings") && process.platform !== "darwin"
        ? ["--open-settings jumps to macOS System Settings panes; on this platform grant the permissions the check above names in your OS settings."]
        : []),
    ];
    return `${output || "Permission check finished."}\n${notes.join("\n")}\n`;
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
    const addon = await desktopAddonState();
    const fallback = !runtime.installed && !runtime.optedOut && runtime.source.startsWith("managed") ? await reachableOcuBinary() : null;
    const lockedUse = process.platform === "darwin"
      ? await fetchLockedUseStatus(fallback ?? runtime.binary).catch(() => null) : null;
    const value = { enabled, runtimeVersion: runtime.version, runtimeSource: runtime.source, runtimePath: runtime.appPath ?? runtime.binary,
      runtimeInstalled: runtime.installed || Boolean(fallback), ...(fallback ? { runtimeFallback: true } : {}),
      ...(runtime.optedOut ? { runtimeOptedOut: true, runtimeRecovery: runtime.recovery } : {}),
      ...(runtime.conflict ? { runtimeConflict: true, runtimeRecovery: runtime.recovery } : {}), addon,
      ...(process.platform === "darwin" ? { lockedUse, ...(lockedUseBlocker(lockedUse) ? { lockedUseBlocker: lockedUseBlocker(lockedUse) } : {}) } : {}) };
    if (args.includes("--json")) return `${JSON.stringify(value)}\n`;
    return `Computer use: ${enabled ? "allowed here (turn it on for this device on the Frely connections page)" : "blocked on this device (run `frely link computer on` to allow it)"}\nRuntime: open-computer-use ${runtime.version} (${sourceLabel(runtime.source)}), ${runtime.installed ? "installed" : fallback ? "previous verified runtime remains available" : `not installed yet; it installs on first use`}\nPath: ${runtime.appPath ?? runtime.binary}\n${process.platform === "darwin" ? formatLockedUse(lockedUse) : ""}`;
  }
  throw new Error(`Unknown computer command.\n${subcommandUsage("computer")}`);
}
