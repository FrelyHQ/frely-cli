import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, open, readFile, readdir, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { managedOcuBinaryPath, OCU_BINARY_SHA256, pinnedOcuVersion } from "./ocu.js";
import { installOcuRuntime } from "./runtime.js";
import { computerDir, readRuntimeChoiceSync, type OcuRuntimeChoice } from "./state.js";

const execFile = promisify(execFileCallback);

type ReleaseAssets = Readonly<Record<string, string>>;
type Releases = Readonly<Record<string, ReleaseAssets>>;

// Legacy version directories did not have install receipts. Recognize only binaries from the
// checksum-pinned Frely release; a user-installed copy is used only after explicit opt-in
// (`frely link computer runtime use external`) and signature/version verification.
const managedReleases: Releases = OCU_BINARY_SHA256;
const safeTag = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;
const versionOrder = (a: string, b: string): number => {
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  return (left[0]! - right[0]!) || (left[1]! - right[1]!) || (left[2]! - right[2]!);
};

interface ManagedUpgradeOptions {
  binRoot?: string;
  pinned?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  override?: string | null;
  releases?: Releases;
  install?: (binary: string, signal?: AbortSignal) => Promise<string>;
  /** Automatic after service restart, once per CLI/OCU pair; explicit updates can retry. */
  oncePerCli?: string;
  signal?: AbortSignal;
  choice?: OcuRuntimeChoice;
  /** Reports whether a process is currently running from a version directory (prune guard). */
  isRunning?: (dir: string) => Promise<boolean>;
}
export type OcuUpgradeOutcome = "skipped" | "current" | "updated" | "kept_previous";

function managedSettings(options: ManagedUpgradeOptions) {
  return {
    root: resolve(options.binRoot ?? join(computerDir(), "bin")),
    pinned: options.pinned ?? pinnedOcuVersion(options.platform),
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    override: options.override === undefined ? process.env.FRELY_COMPUTER_BIN : options.override,
    releases: options.releases ?? managedReleases,
  };
}

/** Reject symlinked candidate version/app components as well as the file itself. */
async function regularUnder(root: string, path: string): Promise<boolean> {
  const parts = relative(root, path);
  if (!parts || parts.startsWith("..") || !(await lstat(root).catch(() => null))?.isDirectory()) return false;
  let cursor = root;
  const names = parts.split(sep);
  for (let i = 0; i < names.length; i++) {
    cursor = join(cursor, names[i]!);
    const found = await lstat(cursor).catch(() => null);
    if (i === names.length - 1) return Boolean(found?.isFile() && found.size > 0);
    if (!found?.isDirectory()) return false;
  }
  return false;
}

/** True when the binary matches the pinned sha256 for its release (unknown releases pass existence only). */
async function hashMatches(settings: ReturnType<typeof managedSettings>, version: string, binary: string): Promise<boolean> {
  const sha = settings.releases[version]?.[`${settings.platform}-${settings.arch}`];
  if (!sha) return true;
  const size = await lstat(binary).then((info) => info.size, () => 0);
  if (!size || size > 32 * 1024 * 1024) return false;
  const bytes = await readFile(binary).catch(() => null);
  return Boolean(bytes && createHash("sha256").update(bytes).digest("hex") === sha);
}

async function previousRuntime(settings: ReturnType<typeof managedSettings>): Promise<string | null> {
  if (!safeTag.test(settings.pinned)) return null;
  const versions = Object.keys(settings.releases).filter((version) => safeTag.test(version) && versionOrder(version, settings.pinned) < 0).sort((a,b) => versionOrder(b,a));
  for (const version of versions) {
    if (!settings.releases[version]?.[`${settings.platform}-${settings.arch}`]) continue;
    const binary = managedOcuBinaryPath(version, settings.platform, settings.root);
    if (!await regularUnder(settings.root, binary)) continue;
    if (await hashMatches(settings, version, binary)) return binary;
  }
  return null;
}

/** The pinned managed binary, only when present and hash-verified; a tampered copy is never run. */
async function verifiedPinned(settings: ReturnType<typeof managedSettings>): Promise<string | null> {
  const target = managedOcuBinaryPath(settings.pinned, settings.platform, settings.root);
  if (!await regularUnder(settings.root, target)) return null;
  return await hashMatches(settings, settings.pinned, target) ? target : null;
}

export async function upgradeManagedOcu(options: ManagedUpgradeOptions = {}): Promise<OcuUpgradeOutcome> {
  const settings = managedSettings(options);
  if (settings.override || options.signal?.aborted || !safeTag.test(settings.pinned)) return "skipped";
  if (await verifiedPinned(settings)) { await pruneManagedOcuVersions(options).catch(() => []); return "current"; }
  if (!await previousRuntime(settings)) return "skipped";
  if (options.oncePerCli) {
    if (!safeTag.test(options.oncePerCli)) return "skipped";
    const attempt = await open(join(settings.root, `.ocu-${settings.pinned}-frely-${options.oncePerCli}.attempt`), "wx", 0o600).catch(() => null);
    if (!attempt) return "skipped";
    await attempt.close();
  }
  try {
    const install = options.install ?? ((binary, signal) => installOcuRuntime({ binaryPath: binary, platform: settings.platform, arch: settings.arch, ...(signal ? { signal } : {}) }));
    await install(managedOcuBinaryPath(settings.pinned, settings.platform, settings.root), options.signal);
    if (!await verifiedPinned(settings)) return "kept_previous";
    await pruneManagedOcuVersions(options).catch(() => []);
    return "updated";
  } catch {
    return "kept_previous";
  }
}

async function defaultIsRunning(dir: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  // Bracket the first character so pgrep's own command line does not match itself.
  const pattern = dir.replace(/^(.)/u, "[$1]");
  return execFile("/usr/bin/pgrep", ["-f", pattern], { timeout: 5_000 }).then(() => true, () => false);
}

/**
 * Removes superseded managed version directories so stale copies cannot confuse macOS permission
 * entries. The pinned version stays; the newest verified older version stays only while the pinned
 * one is missing (rollback). A directory with a running process is never removed.
 */
export async function pruneManagedOcuVersions(options: ManagedUpgradeOptions = {}): Promise<string[]> {
  const settings = managedSettings(options);
  const entries = await readdir(settings.root).catch(() => [] as string[]);
  const versions = entries.filter((name) => safeTag.test(name)).sort((a, b) => versionOrder(b, a));
  const keep = new Set<string>([settings.pinned]);
  if (!await verifiedPinned(settings)) {
    const previous = await previousRuntime(settings);
    const match = previous ? relative(settings.root, previous).split(sep)[0] : undefined;
    if (match) keep.add(match);
  }
  const removed: string[] = [];
  for (const version of versions) {
    if (keep.has(version)) continue;
    const dir = join(settings.root, version);
    if (await (options.isRunning ?? defaultIsRunning)(dir)) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (!await lstat(dir).catch(() => null)) removed.push(version);
  }
  return removed;
}

export async function reachableOcuBinary(options: ManagedUpgradeOptions = {}): Promise<string | null> {
  const settings = managedSettings(options);
  if (settings.override) return await access(settings.override).then(() => settings.override!, () => null);
  const choice = options.choice ?? readRuntimeChoiceSync();
  if (choice.source === "external" && choice.binary) {
    return await access(choice.binary).then(() => choice.binary!, () => null);
  }
  return await verifiedPinned(settings) ?? previousRuntime(settings);
}

/** On demand retains Frely's existing install-on-first-use behavior; upgrade failure may use a verified older release. */
export async function ensureReachableOcuRuntime(): Promise<string> {
  if (process.env.FRELY_COMPUTER_BIN) throw new Error("The configured computer-use override is not reachable.");
  const choice = readRuntimeChoiceSync();
  if (choice.source === "external" && choice.binary) {
    const reachable = await reachableOcuBinary();
    if (reachable) return reachable;
    throw new Error(`The user-installed open-computer-use you opted into (${choice.binary}) is missing. Reinstall it, or switch back with \`frely link computer runtime use managed\`.`);
  }
  return await reachableOcuBinary() ?? await installOcuRuntime();
}
