import { access } from "node:fs/promises";
import { subcommandUsage } from "../agent-help.js";
import { loadManualEntries, removeManualEntry } from "../runtime/local-mcp.js";
import { COMPUTER_MCP_NAME, computerLocallyVetoed, setComputerLocalVeto } from "./builtin.js";
import { addonSummary, addonWarning, desktopAddonState, installDesktopAddon, walkDesktopPermissions } from "../desktop/addon.js";
import { OCU_VERSION, ocuBinaryPath, runOcuDoctor } from "./ocu.js";
import { reachableOcuBinary } from "./managed-upgrade.js";

/** An entry named `computer` that an earlier `frely link computer on` registered by hand; the built-in entry replaces it. */
async function removeLegacyEntry(): Promise<boolean> {
  if (!(await loadManualEntries().catch(() => [])).some((entry) => entry.name === COMPUTER_MCP_NAME)) return false;
  await removeManualEntry(COMPUTER_MCP_NAME);
  return true;
}

/**
 * `frely link computer on|off|status`. Computer use is a built-in local MCP named `computer`: every device offers it, and the
 * switch on the Frely connections page (which asks for a passkey or authenticator code) is what turns it on for remote clients.
 * The runtime is installed on first use. `off` is a local veto the web cannot override; `on` lifts it.
 */
export async function runComputerCommand(args: string[]): Promise<string> {
  const action = args[0];
  if (action === undefined) return subcommandUsage("computer");
  if (action === "on") {
    // Lifting the veto is all that is needed; downloading the pinned runtimes (checksums verified) now only saves the wait on first use.
    // The computer-use runtime and Frely Desktop Helper (macOS) install together, and their permission prompts are walked once, in order.
    const addon = await installDesktopAddon();
    const warning = addonWarning(addon, "ocu");
    await setComputerLocalVeto(false);
    await removeLegacyEntry();
    const walk = await walkDesktopPermissions();
    return [
      "Computer use is allowed on this device. It stays off until you turn it on for this device on the Frely connections page.",
      "While it is on, a connected client can see this screen and operate apps as you, except terminals, password managers, OS security prompts, system settings and Frely itself.",
      addon.ocu === "installed" ? `Installed the computer-use runtime (open-computer-use ${OCU_VERSION}, checksum verified).` : "",
      addon.helper === "installed" ? "Installed Frely Desktop Helper too (desktop takeover stays blocked until you run `frely link desktop on`)." : "",
      warning,
      walk.text,
      process.platform === "darwin" ? "macOS: grant Accessibility and Screen Recording to \"Open Computer Use\" in System Settings if asked." : "",
      "Block it on this device at any time with `frely link computer off`; the web page cannot override that.",
    ].filter(Boolean).join("\n") + "\n";
  }
  if (action === "doctor") {
    const output = await runOcuDoctor(await reachableOcuBinary() ?? undefined);
    return `${output || "Permission check finished."}\n`;
  }
  if (action === "off") {
    const vetoed = await computerLocallyVetoed();
    await setComputerLocalVeto(true);
    await removeLegacyEntry();
    return vetoed ? "Computer use was already blocked on this device.\n" : "Computer use is blocked on this device. The Frely connections page cannot turn it on until you run `frely link computer on`.\n";
  }
  if (action === "status") {
    const enabled = !(await computerLocallyVetoed());
    const binary = ocuBinaryPath();
    const installed = await access(binary).then(() => true, () => false);
    const addon = await desktopAddonState();
    const fallback = !installed && await reachableOcuBinary();
    const value = { enabled, runtimeVersion: OCU_VERSION, runtimeInstalled: installed || Boolean(fallback), ...(fallback ? { runtimeFallback: true } : {}), addon };
    if (args.includes("--json")) return `${JSON.stringify(value)}\n`;
    return `Computer use: ${enabled ? "allowed here (turn it on for this device on the Frely connections page)" : "blocked on this device (run `frely link computer on` to allow it)"}\nRuntime: open-computer-use ${OCU_VERSION}, ${installed ? "installed" : fallback ? "previous verified runtime remains available" : `not installed yet (${binary}); it installs on first use`}\n`;
  }
  throw new Error(`Unknown computer command.\n${subcommandUsage("computer")}`);
}
