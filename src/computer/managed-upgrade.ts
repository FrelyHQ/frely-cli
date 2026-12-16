import { createHash } from "node:crypto";
import { access, lstat, open, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { managedOcuBinaryPath, pinnedOcuVersion } from "./ocu.js";
import { installOcuRuntime } from "./runtime.js";
import { computerDir } from "./state.js";

type ReleaseAssets = Readonly<Record<string, string>>;
type Releases = Readonly<Record<string, ReleaseAssets>>;

// Legacy version directories did not have install receipts. Recognize only binaries from the
// checksum-pinned Frely release, never a PATH binary, symlink, or user-selected executable.
const managedReleases: Releases = {
  "1.1.7": {
    "darwin-arm64": "1ec3b8e2879000f21a0082dab83ee5cb5d12ecbc638ccde8f0434cada9016d81",
    "darwin-x64": "1ec3b8e2879000f21a0082dab83ee5cb5d12ecbc638ccde8f0434cada9016d81",
  },
  "0.3.6": {
    "darwin-arm64": "abe51795827df19404de662beb69f5bc6262a1d1fdf35bab99f9978476678a58",
    "darwin-x64": "abe51795827df19404de662beb69f5bc6262a1d1fdf35bab99f9978476678a58",
    "linux-x64": "1e8d4cff6e6d96a5174d83934dc5b6eb11c4ccb9de794ad55c3e25dd070f5b6c",
    "linux-arm64": "3f1fe9878c7f3341e4595e088f331e9da109c492733de8a01e8cce1c3b302794",
    "win32-x64": "4c70eb1ed8c3fb77e4b8f7c8a89e4ed1ddaa475ff5a8f7c987493bc8b71b82b9",
    "win32-arm64": "5534a0f21f50d2fcccb91b29fc8540b45fa1e2a4a1c81b8e30e204b0dc1c9fc5",
  },
};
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

async function previousRuntime(settings: ReturnType<typeof managedSettings>): Promise<string | null> {
  if (!safeTag.test(settings.pinned)) return null;
  const versions = Object.keys(settings.releases).filter((version) => safeTag.test(version) && versionOrder(version, settings.pinned) < 0).sort((a,b) => versionOrder(b,a));
  for (const version of versions) {
    const sha = settings.releases[version]?.[`${settings.platform}-${settings.arch}`];
    if (!sha) continue;
    const binary = managedOcuBinaryPath(version, settings.platform, settings.root);
    if (!await regularUnder(settings.root, binary)) continue;
    const size = await lstat(binary).then((info) => info.size, () => 0);
    if (!size || size > 32 * 1024 * 1024) continue;
    const bytes = await readFile(binary).catch(() => null);
    if (bytes && createHash("sha256").update(bytes).digest("hex") === sha) return binary;
  }
  return null;
}

export async function upgradeManagedOcu(options: ManagedUpgradeOptions = {}): Promise<OcuUpgradeOutcome> {
  const settings = managedSettings(options);
  if (settings.override || options.signal?.aborted || !safeTag.test(settings.pinned)) return "skipped";
  const target = managedOcuBinaryPath(settings.pinned, settings.platform, settings.root);
  if (await regularUnder(settings.root, target)) return "current";
  if (!await previousRuntime(settings)) return "skipped";
  if (options.oncePerCli) {
    if (!safeTag.test(options.oncePerCli)) return "skipped";
    const attempt = await open(join(settings.root, `.ocu-${settings.pinned}-frely-${options.oncePerCli}.attempt`), "wx", 0o600).catch(() => null);
    if (!attempt) return "skipped";
    await attempt.close();
  }
  try {
    const install = options.install ?? ((binary, signal) => installOcuRuntime({ binaryPath: binary, platform: settings.platform, arch: settings.arch, ...(signal ? { signal } : {}) }));
    await install(target, options.signal);
    if (!await regularUnder(settings.root, target)) return "kept_previous";
    return "updated";
  } catch {
    return "kept_previous";
  }
}

export async function reachableOcuBinary(options: ManagedUpgradeOptions = {}): Promise<string | null> {
  const settings = managedSettings(options);
  if (settings.override) return await access(settings.override).then(() => settings.override!, () => null);
  const target = managedOcuBinaryPath(settings.pinned, settings.platform, settings.root);
  if (await regularUnder(settings.root, target)) return target;
  return previousRuntime(settings);
}

/** On demand retains Frely's existing install-on-first-use behavior; upgrade failure may use a verified older release. */
export async function ensureReachableOcuRuntime(): Promise<string> {
  if (process.env.FRELY_COMPUTER_BIN) throw new Error("The configured computer-use override is not reachable.");
  return await reachableOcuBinary() ?? await installOcuRuntime();
}
