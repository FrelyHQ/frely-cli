import { lstat, readFile, readlink, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Recognition and removal of macOS bundles earlier Frely versions installed
 * into ~/Applications (the managed Open Computer Use runtime and the removed
 * Frely Desktop Helper). Frely installs no app bundles any more: computer-use
 * drivers are externally installed and only discovered. What remains is
 * telling three look-alike states apart so discovery never mistakes a
 * legacy Frely bundle for a user install, and uninstall removes exactly
 * what Frely put there:
 * - our bundle is present (receipt, cache symlink, or provably the pinned
 *   build an older CLI published);
 * - our bundle was deleted by the owner (receipt remains, bundle gone);
 * - a bundle Frely did not install sits at the path (no receipt): never
 *   overwritten, never removed, and eligible as an external copy.
 */
export interface ManagedAppSpec {
  /** Display name used in messages, e.g. "Open Computer Use". */
  label: string;
  /** Bundle directory name, e.g. "Open Computer Use.app". */
  appName: string;
  /** Executable inside the bundle, relative to it. */
  binaryRelative: string;
  /** Version earlier Frely versions published; a different receipt version inspects as stale. */
  version: string;
  /** Legacy cache bundle a ~/Applications symlink may point into. */
  cacheAppPath: string;
  /** Frely-owned receipt file recording that Frely installed the ~/Applications bundle. */
  receiptPath: string;
  /** Command named in messages for the external replacement flow. */
  recoveryCommand: string;
  /** True when a receipt-less bundle is provably the pinned build Frely published. */
  adoptable?: (appPath: string) => Promise<boolean>;
  /** True when the installed bundle still matches the pinned build. */
  verifyInstalled?: (appPath: string) => Promise<boolean>;
}

export interface ManagedAppDeps {
  home?: string;
}

export type ManagedAppKind = "installed" | "stale" | "missing" | "opted-out" | "symlink-ours" | "conflict";
export interface ManagedAppState {
  kind: ManagedAppKind;
  appPath: string;
  binary: string;
  receiptVersion?: string;
  /** Frely installed (or symlinked) this bundle; only owned bundles are removed. */
  owned: boolean;
}

export function applicationsDir(home: string = homedir()): string {
  return join(home, "Applications");
}
export function managedAppPath(spec: Pick<ManagedAppSpec, "appName">, home: string = homedir()): string {
  return join(applicationsDir(home), spec.appName);
}

interface Receipt { appName: string; version: string; source: "managed-applications"; installedAt: string }
async function readReceipt(spec: ManagedAppSpec): Promise<Receipt | null> {
  try {
    const value: unknown = JSON.parse(await readFile(spec.receiptPath, "utf8"));
    if (typeof value !== "object" || !value) return null;
    const row = value as Partial<Receipt>;
    if (row.appName !== spec.appName || typeof row.version !== "string") return null;
    return row as Receipt;
  } catch { return null; }
}

const isFile = (path: string): Promise<boolean> => lstat(path).then((entry) => entry.isFile(), () => false);

/** True when the bundle at appPath is a symlink resolving into Frely's legacy cache copy (or its parent). */
async function symlinkIntoCache(spec: ManagedAppSpec, appPath: string): Promise<boolean> {
  const entry = await lstat(appPath).catch(() => null);
  if (!entry?.isSymbolicLink()) return false;
  const target = resolve(dirname(appPath), await readlink(appPath).catch(() => ""));
  const cache = resolve(spec.cacheAppPath);
  const realTarget = await realpath(target).catch(() => target);
  const realCache = await realpath(cache).catch(() => cache);
  // The cache bundle itself, or a versioned sibling of it under the same cache root.
  return realTarget === realCache || dirname(dirname(realTarget)) === dirname(dirname(realCache)) && realTarget.endsWith(spec.appName);
}

export async function inspectManagedApp(spec: ManagedAppSpec, deps: ManagedAppDeps = {}): Promise<ManagedAppState> {
  const appPath = managedAppPath(spec, deps.home);
  const binary = join(appPath, spec.binaryRelative);
  const receipt = await readReceipt(spec);
  const entry = await lstat(appPath).catch(() => null);
  const base = { appPath, binary, owned: Boolean(receipt), ...(receipt ? { receiptVersion: receipt.version } : {}) };
  if (!entry) return { ...base, kind: receipt ? "opted-out" : "missing" };
  if (entry.isSymbolicLink()) {
    const ours = await symlinkIntoCache(spec, appPath);
    return { ...base, owned: ours || base.owned, kind: ours ? "symlink-ours" : "conflict" };
  }
  if (!entry.isDirectory()) return { ...base, kind: "conflict" };
  if (!receipt) {
    const adoptable = await spec.adoptable?.(appPath).catch(() => false);
    return { ...base, owned: Boolean(adoptable), kind: adoptable ? "stale" : "conflict" };
  }
  if (receipt.version !== spec.version || !await isFile(binary)) return { ...base, kind: "stale" };
  if (spec.verifyInstalled && !await spec.verifyInstalled(appPath).catch(() => false)) return { ...base, kind: "stale" };
  return { ...base, kind: "installed" };
}

/**
 * Uninstall helper: removes the ~/Applications bundle only when it is provably Frely's (receipt,
 * cache symlink, or adoptable pinned build), plus the receipt. Returns what was removed.
 */
export async function removeManagedApp(spec: ManagedAppSpec, deps: ManagedAppDeps = {}): Promise<string[]> {
  const state = await inspectManagedApp(spec, deps);
  const removed: string[] = [];
  if (state.owned && (state.kind === "installed" || state.kind === "stale" || state.kind === "symlink-ours")) {
    await rm(state.appPath, { recursive: true, force: true });
    if (!await lstat(state.appPath).catch(() => null)) removed.push(state.appPath);
  }
  if (await lstat(spec.receiptPath).catch(() => null)) {
    await rm(spec.receiptPath, { force: true });
    removed.push(spec.receiptPath);
  }
  return removed;
}
