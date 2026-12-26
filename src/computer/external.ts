import { execFile as execFileCallback } from "node:child_process";
import { access, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { inspectManagedApp } from "./applications.js";
import {
  legacyOcuManagedAppSpec, OCU_APP_NAME, OCU_INSTALL_GUIDANCE, OCU_MAC_BUNDLE_ID,
  OCU_MAC_TEAM_ID, OCU_MIN_VERSION, OcuNotInstalledError,
} from "./ocu.js";
import { computerDir, readRuntimeChoiceSync, runtimeChoicePath, type OcuRuntimeChoice } from "./state.js";

const execFile = promisify(execFileCallback);
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

export interface ExternalCandidate { binary: string; appPath?: string; origin: string }
export interface VerifiedExternal { binary: string; appPath?: string; version: string; bundleId?: string; teamId?: string }

export interface ExternalDeps {
  platform?: NodeJS.Platform;
  home?: string;
  /** Receipt/bin-root overrides so detection can tell a legacy Frely ~/Applications app from a user copy (tests). */
  receiptPath?: string;
  binRoot?: string;
  /** When given, only these PATH entries are searched (tests); otherwise PATH plus brew/npm locations. */
  pathEnv?: string;
  /** FRELY_COMPUTER_BIN override; null forces none (tests). */
  override?: string | null;
  /** System /Applications bundle; null skips it (tests on a machine with OCU installed). */
  systemAppPath?: string | null;
  /** Pinned external choice; null forces discovery (tests). */
  choice?: OcuRuntimeChoice | null;
  /** Runs a verification helper (codesign/plutil/binary --version); returns stdout+stderr. */
  run?: (command: string, args: string[]) => Promise<string>;
}

const versionParts = (v: string): number[] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/u.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
export function versionAtLeast(version: string, floor: string): boolean {
  const a = versionParts(version), b = versionParts(floor);
  if (!a || !b) return false;
  return a[0]! > b[0]! || (a[0] === b[0] && (a[1]! > b[1]! || (a[1] === b[1] && a[2]! >= b[2]!)));
}
/** Compatible means same major as the verified floor and not older than it. */
export function versionCompatible(version: string, floor: string): boolean {
  const a = versionParts(version), b = versionParts(floor);
  return Boolean(a && b && a[0] === b[0] && versionAtLeast(version, floor));
}

function appBinary(appPath: string): string {
  return join(appPath, "Contents", "MacOS", "OpenComputerUse");
}

const FRELY_SHIM_MARKER = "# frely-managed-shim: open-computer-use";

/**
 * Finds user-installed open-computer-use copies: /Applications and
 * ~/Applications bundles, PATH entries (which cover Homebrew and npm-global
 * bins) and the usual npm/brew locations. Detection only reports; nothing
 * is trusted until verification passes. A legacy Frely-managed copy (the
 * ~/Applications bundle an older CLI installed, its cache, and its
 * ~/.local/bin shims) is never reported as external: the owner installs
 * OCU themselves and Frely only discovers that copy.
 */
export async function detectExternalOcu(deps: ExternalDeps = {}): Promise<ExternalCandidate[]> {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const legacyRoot = await realpath(deps.binRoot ?? join(computerDir(), "bin")).catch(() => resolve(deps.binRoot ?? join(computerDir(), "bin")));
  const found = new Map<string, ExternalCandidate>();
  const consider = async (binary: string, origin: string, appPath?: string) => {
    const real = await realpath(binary).catch(() => null);
    if (!real || found.has(real)) return;
    const under = (root: string, path: string) => { const rel = relative(root, path); return Boolean(rel) && !rel.startsWith("..") && !rel.startsWith(sep); };
    if (under(legacyRoot, real)) return;
    if (!await exists(real)) return;
    // A shim an older Frely wrote into ~/.local/bin points at the legacy
    // managed app; it is not a user install. A real user binary there is.
    const head = await readFile(binary, "utf8").then((text) => text.slice(0, 512), () => "");
    if (head.includes(FRELY_SHIM_MARKER)) return;
    found.set(real, { binary: real, origin, ...(appPath ? { appPath } : {}) });
  };
  if (platform === "darwin") {
    const systemApp = deps.systemAppPath === undefined ? "/Applications/Open Computer Use.app" : deps.systemAppPath;
    if (systemApp) await consider(appBinary(systemApp), "applications", systemApp);
    // ~/Applications may hold the legacy Frely-managed app; only a bundle
    // Frely did not install (no receipt, not the pinned build, not a cache
    // symlink) is a user copy.
    const userApp = join(home, "Applications", OCU_APP_NAME);
    const legacy = await inspectManagedApp(legacyOcuManagedAppSpec({
      ...(deps.receiptPath ? { receiptPath: deps.receiptPath } : {}),
      ...(deps.binRoot ? { binRoot: deps.binRoot } : {}),
    }), { home }).catch(() => null);
    if (!legacy || legacy.kind === "conflict") await consider(appBinary(userApp), "applications", userApp);
  }
  const names = platform === "win32" ? ["open-computer-use.exe", "ocu.exe"] : ["open-computer-use", "ocu"];
  const dirs = deps.pathEnv !== undefined
    ? deps.pathEnv.split(deps.pathEnv.includes(";") ? ";" : ":")
    : [...(process.env.PATH ?? "").split(platform === "win32" ? ";" : ":"),
      "/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin"), join(home, ".npm-global", "bin")];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) await consider(join(dir, name), "path");
  }
  return [...found.values()];
}

async function defaultRun(command: string, args: string[]): Promise<string> {
  const { stdout, stderr } = await execFile(command, args, { timeout: 15_000 }).catch(
    (error: { stdout?: string; stderr?: string; message?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? error.message ?? "" }));
  return `${stdout}\n${stderr}`;
}

/**
 * Verifies a user-installed copy before Frely will run it for desktop control: on macOS it must be
 * the genuine signed bundle (bundle id + Developer ID team) with a compatible version, because TCC
 * permissions and the tool contract hang off that identity. Throws with the reason and the official
 * install guidance on any mismatch; there is no managed runtime to fall back to.
 */
export async function verifyExternalOcu(candidate: ExternalCandidate, deps: ExternalDeps = {}): Promise<VerifiedExternal> {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRun;
  if (platform === "darwin") {
    const appPath = candidate.appPath ?? (candidate.binary.includes(".app/Contents/MacOS/")
      ? candidate.binary.slice(0, candidate.binary.indexOf(".app/") + 4) : undefined);
    if (!appPath) throw new Error(`${candidate.binary} is not inside an Open Computer Use.app bundle; macOS permissions belong to the app, so Frely will not reuse a bare binary. ${OCU_INSTALL_GUIDANCE}`);
    const signing = await run("/usr/bin/codesign", ["-dv", "--verbose=4", appPath]);
    const bundleId = /^Identifier=(.+)$/mu.exec(signing)?.[1]?.trim();
    const teamId = /^TeamIdentifier=(.+)$/mu.exec(signing)?.[1]?.trim();
    if (bundleId !== OCU_MAC_BUNDLE_ID) throw new Error(`${appPath} has bundle id ${bundleId ?? "unknown"}, not ${OCU_MAC_BUNDLE_ID}; refusing to reuse it. ${OCU_INSTALL_GUIDANCE}`);
    if (teamId !== OCU_MAC_TEAM_ID) throw new Error(`${appPath} is signed by team ${teamId ?? "unknown"}, not the upstream team ${OCU_MAC_TEAM_ID}; refusing to reuse it. ${OCU_INSTALL_GUIDANCE}`);
    const version = (await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", join(appPath, "Contents", "Info.plist")])).trim().split("\n")[0]!.trim();
    if (!versionCompatible(version, OCU_MIN_VERSION)) throw new Error(`${appPath} is open-computer-use ${version || "unknown"}; Frely needs a compatible ${OCU_MIN_VERSION} (same major, not older). Update it from its official channel.`);
    return { binary: candidate.binary, appPath, version, bundleId, teamId };
  }
  const out = await run(candidate.binary, ["--version"]);
  const version = /(\d+\.\d+\.\d+)/u.exec(out)?.[1] ?? "";
  if (!versionCompatible(version, OCU_MIN_VERSION)) throw new Error(`${candidate.binary} reports version ${version || "unknown"}; Frely needs a compatible ${OCU_MIN_VERSION} (same major, not older). Update it from its official channel.`);
  return { binary: candidate.binary, version };
}

export async function saveRuntimeChoice(choice: OcuRuntimeChoice, path: string = runtimeChoicePath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(choice, null, 2)}\n`, { mode: 0o600 });
}
export async function clearRuntimeChoice(path: string = runtimeChoicePath()): Promise<void> {
  await rm(path, { force: true });
}

export interface RuntimeDescription {
  /** external: a user-installed copy (pinned or discovered+verified); override: FRELY_COMPUTER_BIN; none: not installed. */
  source: "external" | "override" | "none";
  version: string;
  binary?: string;
  appPath?: string;
  installed: boolean;
  /** True when the owner pinned this copy with `runtime use external`. */
  pinned?: boolean;
  /** Why no usable copy was found, when installed is false. */
  detail?: string;
  /** Official install guidance, when installed is false. */
  guidance?: string;
}

/**
 * What doctor/status/routing show: the external OCU Frely will run, its
 * version and exact path. A pinned copy is re-verified on every read, so a
 * replaced binary is never run on the strength of an old opt-in; without a
 * pin the first discovered copy that verifies wins. No copy at all is an
 * explicit not-installed state with install guidance, never a download.
 */
export async function describeOcuRuntime(deps: ExternalDeps = {}): Promise<RuntimeDescription> {
  const override = deps.override === undefined ? process.env.FRELY_COMPUTER_BIN : deps.override ?? undefined;
  if (override) return { source: "override", version: "unknown", binary: override, installed: await exists(override) };
  const choice = deps.choice === undefined ? readRuntimeChoiceSync() : deps.choice;
  if (choice) {
    try {
      const verified = await verifyExternalOcu(
        { binary: choice.binary, ...(choice.appPath ? { appPath: choice.appPath } : {}), origin: "pinned" }, deps);
      return { source: "external", version: verified.version, binary: verified.binary,
        ...(verified.appPath ? { appPath: verified.appPath } : {}), installed: true, pinned: true };
    } catch (error) {
      return { source: "none", version: choice.version ?? "unknown", binary: choice.binary,
        ...(choice.appPath ? { appPath: choice.appPath } : {}), installed: false, pinned: true,
        detail: error instanceof Error ? error.message : "the pinned copy no longer verifies",
        guidance: OCU_INSTALL_GUIDANCE };
    }
  }
  const candidates = await detectExternalOcu(deps).catch(() => [] as ExternalCandidate[]);
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const verified = await verifyExternalOcu(candidate, deps);
      return { source: "external", version: verified.version, binary: verified.binary,
        ...(verified.appPath ? { appPath: verified.appPath } : {}), installed: true };
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { source: "none", version: "unknown", installed: false,
    ...(failures.length ? { detail: failures.join(" ") } : {}), guidance: OCU_INSTALL_GUIDANCE };
}

/** The verified external binary Frely may run, or null when OCU is not (usably) installed. */
export async function resolveExternalOcuBinary(deps: ExternalDeps = {}): Promise<string | null> {
  const runtime = await describeOcuRuntime(deps);
  return runtime.installed && runtime.binary ? runtime.binary : null;
}

/** Backend resolver: the verified external binary, or install guidance. Never installs anything. */
export async function ensureExternalOcuBinary(deps: ExternalDeps = {}): Promise<string> {
  const runtime = await describeOcuRuntime(deps);
  if (runtime.installed && runtime.binary) return runtime.binary;
  throw new OcuNotInstalledError(runtime.detail);
}

/** Uninstall/cleanup: removes only shims an older Frely wrote (marker), never a user's own ocu command. */
export async function removeOcuShims(deps: { home?: string } = {}): Promise<string[]> {
  const dir = join(deps.home ?? homedir(), ".local", "bin");
  const removed: string[] = [];
  for (const name of ["ocu", "open-computer-use"]) {
    const path = join(dir, name);
    const current = await readFile(path, "utf8").catch(() => null);
    if (current === null || !current.includes(FRELY_SHIM_MARKER)) continue;
    await rm(path, { force: true });
    if (!await lstat(path).catch(() => null)) removed.push(path);
  }
  return removed;
}
