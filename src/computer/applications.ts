import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Managed macOS apps live as real bundles in ~/Applications (no administrator needed), so the owner
 * can see, grant permissions to, and delete the exact app Frely runs. The checksum-pinned cache copy
 * stays the verified source and rollback; this module only publishes it into ~/Applications.
 *
 * Ownership is a receipt Frely writes next to its own state when it installs the app. That receipt is
 * what tells three look-alike states apart:
 * - our app is present: updates replace it atomically (stage, verify, swap; the old bundle is kept
 *   until the new one is in place);
 * - our app was deleted by the owner (receipt remains, bundle gone): an opt-out. Nothing reinstalls
 *   it silently; doctor/status name the explicit recovery command instead;
 * - a bundle Frely did not install sits at the path (no receipt): never overwritten. The owner can
 *   opt into it as an external runtime where that exists, or remove it and retry.
 * A symlink into Frely's own cache (the pre-P1 manual arrangement) is ours and is replaced by the
 * real bundle on the next sync.
 */
export interface ManagedAppSpec {
  /** Display name used in messages, e.g. "Open Computer Use". */
  label: string;
  /** Bundle directory name, e.g. "Open Computer Use.app". */
  appName: string;
  /** Executable inside the bundle, relative to it. */
  binaryRelative: string;
  /** Pinned version this build of Frely publishes. */
  version: string;
  /** Verified cache bundle to publish from. */
  cacheAppPath: string;
  /** Frely-owned receipt file recording that Frely installed the ~/Applications bundle. */
  receiptPath: string;
  /** Explicit command that reinstalls after the owner deleted the app. */
  recoveryCommand: string;
  /** Extra check on the staged bundle before the swap (signature, pinned hash). Throws to abort. */
  verifyStaged?: (appPath: string) => Promise<void>;
  /** True when a receipt-less bundle is provably the pinned build and may be adopted as ours. */
  adoptable?: (appPath: string) => Promise<boolean>;
  /** True when the installed bundle still matches the pinned build; false forces a fresh swap. */
  verifyInstalled?: (appPath: string) => Promise<boolean>;
}

export interface ManagedAppDeps {
  home?: string;
  /** Explicit owner command (link ... on / runtime use managed): may reinstall after an opt-out. */
  explicit?: boolean | undefined;
}

export type ManagedAppKind = "installed" | "stale" | "missing" | "opted-out" | "symlink-ours" | "conflict";
export interface ManagedAppState {
  kind: ManagedAppKind;
  appPath: string;
  binary: string;
  receiptVersion?: string;
  /** Frely installed (or symlinked) this bundle; only owned bundles are replaced or removed. */
  owned: boolean;
}

export class ManagedAppOptedOutError extends Error {
  constructor(spec: ManagedAppSpec, appPath: string) {
    super(`${spec.label} was removed from ${appPath}. Frely will not reinstall it silently; run \`${spec.recoveryCommand}\` to install it again.`);
    this.name = "ManagedAppOptedOutError";
  }
}
export class ManagedAppConflictError extends Error {
  constructor(spec: ManagedAppSpec, appPath: string) {
    super(`${appPath} already exists and was not installed by Frely, so Frely will not overwrite it. Remove it and run \`${spec.recoveryCommand}\`, or keep using your own copy.`);
    this.name = "ManagedAppConflictError";
  }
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
async function writeReceipt(spec: ManagedAppSpec): Promise<void> {
  await mkdir(dirname(spec.receiptPath), { recursive: true, mode: 0o700 });
  const receipt: Receipt = { appName: spec.appName, version: spec.version, source: "managed-applications", installedAt: new Date().toISOString() };
  await writeFile(spec.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
}

const isFile = (path: string): Promise<boolean> => lstat(path).then((entry) => entry.isFile(), () => false);

/** True when the bundle at appPath is a symlink resolving into Frely's cache copy (or its parent). */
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
    return { ...base, kind: await spec.adoptable?.(appPath).catch(() => false) ? "stale" : "conflict" };
  }
  if (receipt.version !== spec.version || !await isFile(binary)) return { ...base, kind: "stale" };
  if (spec.verifyInstalled && !await spec.verifyInstalled(appPath).catch(() => false)) return { ...base, kind: "stale" };
  return { ...base, kind: "installed" };
}

export interface ManagedAppInstallResult { appPath: string; binary: string; action: "installed" | "updated" | "present" }

/**
 * Publishes the verified cache bundle into ~/Applications. Idempotent when current; replaces our
 * symlink/stale bundle atomically; refuses an opt-out unless explicit, and never overwrites a
 * bundle Frely did not install.
 */
export async function installManagedApp(spec: ManagedAppSpec, deps: ManagedAppDeps = {}): Promise<ManagedAppInstallResult> {
  const state = await inspectManagedApp(spec, deps);
  if (state.kind === "installed") return { appPath: state.appPath, binary: state.binary, action: "present" };
  if (state.kind === "opted-out" && !deps.explicit) throw new ManagedAppOptedOutError(spec, state.appPath);
  if (state.kind === "conflict") throw new ManagedAppConflictError(spec, state.appPath);
  if (!await isFile(join(spec.cacheAppPath, spec.binaryRelative))) {
    throw new Error(`The verified ${spec.label} cache copy is missing (${spec.cacheAppPath}); run \`${spec.recoveryCommand}\` to download it again.`);
  }
  const dir = applicationsDir(deps.home);
  await mkdir(dir, { recursive: true });
  const nonce = randomBytes(6).toString("hex");
  const stage = join(dir, `.frely-${spec.appName.replace(/[^A-Za-z0-9]+/gu, "-")}-stage-${nonce}`);
  const stagedApp = join(stage, spec.appName);
  const backup = join(dir, `.frely-${spec.appName.replace(/[^A-Za-z0-9]+/gu, "-")}-old-${nonce}`);
  try {
    await mkdir(stage, { recursive: true });
    await cp(spec.cacheAppPath, stagedApp, { recursive: true, verbatimSymlinks: true });
    if (!await isFile(join(stagedApp, spec.binaryRelative))) throw new Error(`The staged ${spec.label} bundle is incomplete; the installed copy was left in place.`);
    await spec.verifyStaged?.(stagedApp);
    // Swap: move the current bundle aside first so a failed rename can put it back untouched.
    const hadCurrent = Boolean(await lstat(state.appPath).catch(() => null));
    if (hadCurrent) await rename(state.appPath, backup);
    try {
      await rename(stagedApp, state.appPath);
    } catch (error) {
      if (hadCurrent) await rename(backup, state.appPath).catch(() => undefined);
      throw error;
    }
    if (hadCurrent) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
  await writeReceipt(spec);
  return { appPath: state.appPath, binary: state.binary, action: state.kind === "missing" || state.kind === "opted-out" ? "installed" : "updated" };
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
