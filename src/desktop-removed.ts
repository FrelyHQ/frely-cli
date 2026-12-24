import { lstat, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { inspectManagedApp, removeManagedApp, type ManagedAppSpec } from "./computer/applications.js";

/**
 * Desktop takeover was removed (2026-12-24): only browser takeover and OCU computer use remain.
 * This module is the whole of what is left — an explicit answer for `frely link desktop`, and
 * cleanup of the Frely Desktop Helper earlier versions installed. It installs nothing.
 */
export const DESKTOP_HELPER_APP_NAME = "Frely Desktop Helper.app";
export const DESKTOP_TAKEOVER_REMOVED =
  "Desktop takeover has been removed from Frely. Browser takeover and computer use (including Locked Use) are still available; " +
  "use `frely link computer on` for computer use on this device.";

export function desktopHelperRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "frely", "desktop-helper");
}

/** The spec earlier versions published the helper under; only used to prove ownership before removal. */
export function desktopHelperManagedAppSpec(root: string): ManagedAppSpec {
  return {
    label: "Frely Desktop Helper",
    appName: DESKTOP_HELPER_APP_NAME,
    binaryRelative: join("Contents", "MacOS", "frely-desktop-helper"),
    // Any receipt version differs from this, so an owned bundle inspects as stale and is removable.
    version: "removed",
    cacheAppPath: join(root, DESKTOP_HELPER_APP_NAME),
    receiptPath: join(root, "applications.json"),
    recoveryCommand: "frely link desktop status",
  };
}

export interface DesktopHelperCleanupDeps {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Cache root override (tests); defaults to ~/.local/share/frely/desktop-helper. */
  root?: string;
}
export interface DesktopHelperCleanup { removed: string[]; keptUserApp: boolean }

/**
 * Removes what earlier versions installed: the ~/Applications bundle only when Frely's receipt (or a
 * symlink into Frely's cache) proves Frely installed it, plus the cache/signing folder under
 * ~/.local/share/frely/desktop-helper. A bundle the owner put there themselves is left untouched,
 * as is Open Computer Use. Idempotent; safe to run on every upgrade and service start.
 */
export async function cleanupDesktopHelper(deps: DesktopHelperCleanupDeps = {}): Promise<DesktopHelperCleanup> {
  if ((deps.platform ?? process.platform) !== "darwin") return { removed: [], keptUserApp: false };
  const home = deps.home ?? homedir();
  const root = deps.root ?? desktopHelperRoot(deps.env ?? process.env, home);
  const spec = desktopHelperManagedAppSpec(root);
  const state = await inspectManagedApp(spec, { home }).catch(() => null);
  const keptUserApp = state?.kind === "conflict";
  const removed = await removeManagedApp(spec, { home }).catch(() => [] as string[]);
  // The cache, signing keychain and opt-out marker are Frely's own folder; remove it whole.
  // A symlink at that path is unlinked, never followed.
  const entry = await lstat(root).catch(() => null);
  if (entry) {
    await rm(root, { recursive: !entry.isSymbolicLink(), force: true }).catch(() => undefined);
    if (!await lstat(root).catch(() => null)) removed.push(root);
  }
  return { removed, keptUserApp };
}

const TCC_NOTE =
  "macOS permission entries (TCC) for Frely Desktop Helper cannot be deleted by Frely; if it still lists under " +
  "System Settings > Privacy & Security > Accessibility / Screen Recording, remove it there.";

/**
 * `frely link desktop [on|off|status]`: desktop takeover is gone, so every form answers that
 * explicitly (never a silent no-op or an unknown-command error) and cleans up an installed helper.
 */
export async function runDesktopCommand(args: string[], deps: DesktopHelperCleanupDeps = {}): Promise<string> {
  const cleanup = await cleanupDesktopHelper(deps).catch(() => ({ removed: [] as string[], keptUserApp: false }));
  if (args.includes("--json")) {
    return `${JSON.stringify({
      desktopTakeover: "removed", supported: false, browserTakeover: "available", computerUse: "available",
      cleaned: cleanup.removed, ...(cleanup.keptUserApp ? { keptUserApp: true } : {}),
    })}\n`;
  }
  return [
    DESKTOP_TAKEOVER_REMOVED,
    cleanup.removed.length > 0
      ? `Removed the Frely Desktop Helper earlier versions installed (${cleanup.removed.join(", ")}).`
      : "",
    cleanup.keptUserApp
      ? `~/Applications/${DESKTOP_HELPER_APP_NAME} was not installed by Frely, so it was left untouched; delete it yourself if you no longer want it.`
      : "",
    TCC_NOTE,
  ].filter(Boolean).join("\n") + "\n";
}
