import { execFile as execFileCallback } from "node:child_process";
import { access, chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { inspectManagedApp } from "./applications.js";
import { applicationsOcuAppPath, applicationsOcuBinaryPath, managedOcuBinaryPath, OCU_APP_NAME, OCU_MAC_BUNDLE_ID, OCU_MAC_TEAM_ID, OCU_VERSION, ocuManagedAppSpec, pinnedOcuVersion } from "./ocu.js";
import { computerDir, readRuntimeChoiceSync, runtimeChoicePath, type OcuRuntimeChoice } from "./state.js";

const execFile = promisify(execFileCallback);
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

export interface ExternalCandidate { binary: string; appPath?: string; origin: string }
export interface VerifiedExternal { binary: string; appPath?: string; version: string; bundleId?: string; teamId?: string }

export interface ExternalDeps {
  platform?: NodeJS.Platform;
  home?: string;
  /** Receipt/bin-root overrides so detection can tell Frely's ~/Applications app from a user copy (tests). */
  receiptPath?: string;
  binRoot?: string;
  pathEnv?: string;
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
/** Compatible means same major as the pinned release and not older than it. */
export function versionCompatible(version: string, pinned: string): boolean {
  const a = versionParts(version), b = versionParts(pinned);
  return Boolean(a && b && a[0] === b[0] && versionAtLeast(version, pinned));
}

function appBinary(appPath: string): string {
  return join(appPath, "Contents", "MacOS", "OpenComputerUse");
}

/**
 * Finds user-installed open-computer-use copies: /Applications bundles, PATH entries (which cover
 * Homebrew and npm-global bins), and the usual npm/brew locations. Detection only reports; nothing
 * is trusted or selected until the owner opts in and verification passes. Frely's own managed copy
 * and its ~/.local/bin shims are never reported as external.
 */
export async function detectExternalOcu(deps: ExternalDeps = {}): Promise<ExternalCandidate[]> {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const managedRoot = resolve(join(computerDir(), "bin"));
  const shimDir = resolve(join(home, ".local", "bin"));
  const found = new Map<string, ExternalCandidate>();
  const consider = async (binary: string, origin: string, appPath?: string) => {
    const real = await realpath(binary).catch(() => null);
    if (!real || found.has(real)) return;
    const under = (root: string, path: string) => { const rel = relative(root, path); return Boolean(rel) && !rel.startsWith("..") && !rel.startsWith(sep); };
    if (under(managedRoot, real) || under(shimDir, resolve(binary))) return;
    if (!await exists(real)) return;
    found.set(real, { binary: real, origin, ...(appPath ? { appPath } : {}) });
  };
  if (platform === "darwin") {
    await consider(appBinary("/Applications/Open Computer Use.app"), "applications", "/Applications/Open Computer Use.app");
    // ~/Applications holds Frely's own managed app after P1; only a bundle Frely did not install
    // (conflict: no receipt, not the pinned build, not a cache symlink) is a user copy to opt into.
    const userApp = join(home, "Applications", OCU_APP_NAME);
    const managed = await inspectManagedApp(ocuManagedAppSpec({
      ...(deps.receiptPath ? { receiptPath: deps.receiptPath } : {}),
      ...(deps.binRoot ? { binRoot: deps.binRoot } : {}),
    }), { home }).catch(() => null);
    if (!managed || managed.kind === "conflict") await consider(appBinary(userApp), "applications", userApp);
  }
  const names = platform === "win32" ? ["open-computer-use.exe", "ocu.exe"] : ["open-computer-use", "ocu"];
  const pathEnv = deps.pathEnv ?? process.env.PATH ?? "";
  const dirs = [...pathEnv.split(pathEnv.includes(";") ? ";" : ":"),
    "/opt/homebrew/bin", "/usr/local/bin", join(home, ".npm-global", "bin")];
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
 * permissions and the tool contract hang off that identity. Throws with the reason on any mismatch.
 */
export async function verifyExternalOcu(candidate: ExternalCandidate, deps: ExternalDeps = {}): Promise<VerifiedExternal> {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRun;
  const pinned = pinnedOcuVersion(platform);
  if (platform === "darwin") {
    const appPath = candidate.appPath ?? (candidate.binary.includes(".app/Contents/MacOS/")
      ? candidate.binary.slice(0, candidate.binary.indexOf(".app/") + 4) : undefined);
    if (!appPath) throw new Error(`${candidate.binary} is not inside an Open Computer Use.app bundle; macOS permissions belong to the app, so Frely will not reuse a bare binary. Install the app (brew/npm) or keep the managed runtime.`);
    const signing = await run("/usr/bin/codesign", ["-dv", "--verbose=4", appPath]);
    const bundleId = /^Identifier=(.+)$/mu.exec(signing)?.[1]?.trim();
    const teamId = /^TeamIdentifier=(.+)$/mu.exec(signing)?.[1]?.trim();
    if (bundleId !== OCU_MAC_BUNDLE_ID) throw new Error(`${appPath} has bundle id ${bundleId ?? "unknown"}, not ${OCU_MAC_BUNDLE_ID}; refusing to reuse it.`);
    if (teamId !== OCU_MAC_TEAM_ID) throw new Error(`${appPath} is signed by team ${teamId ?? "unknown"}, not the upstream team ${OCU_MAC_TEAM_ID}; refusing to reuse it.`);
    const version = (await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", join(appPath, "Contents", "Info.plist")])).trim().split("\n")[0]!.trim();
    if (!versionCompatible(version, pinned)) throw new Error(`${appPath} is open-computer-use ${version || "unknown"}; Frely needs a compatible ${pinned} (same major, not older). Update it or keep the managed runtime.`);
    return { binary: candidate.binary, appPath, version, bundleId, teamId };
  }
  const out = await run(candidate.binary, ["--version"]);
  const version = /(\d+\.\d+\.\d+)/u.exec(out)?.[1] ?? "";
  if (!versionCompatible(version, pinned)) throw new Error(`${candidate.binary} reports version ${version || "unknown"}; Frely needs a compatible ${pinned} (same major, not older). Update it or keep the managed runtime.`);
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
  /** managed-applications: the real ~/Applications bundle (macOS); managed: the pinned cache copy. */
  source: "managed" | "managed-applications" | "external" | "override";
  version: string;
  binary: string;
  appPath?: string;
  installed: boolean;
  /** The owner deleted Frely's ~/Applications app; only the recovery command reinstalls it. */
  optedOut?: boolean;
  /** A bundle Frely did not install occupies the ~/Applications path and is left untouched. */
  conflict?: boolean;
  recovery?: string;
}

/** What doctor/status show: which runtime Frely will run, its version and exact path. */
export async function describeOcuRuntime(deps: ExternalDeps = {}): Promise<RuntimeDescription> {
  const override = process.env.FRELY_COMPUTER_BIN;
  if (override) return { source: "override", version: "unknown", binary: override, installed: await exists(override) };
  const choice = readRuntimeChoiceSync();
  if (choice.source === "external" && choice.binary) {
    return { source: "external", version: choice.version ?? "unknown", binary: choice.binary,
      ...(choice.appPath ? { appPath: choice.appPath } : {}), installed: await exists(choice.binary) };
  }
  if ((deps.platform ?? process.platform) === "darwin") {
    const home = deps.home ?? homedir();
    const state = await inspectManagedApp(ocuManagedAppSpec({
      ...(deps.receiptPath ? { receiptPath: deps.receiptPath } : {}),
      ...(deps.binRoot ? { binRoot: deps.binRoot } : {}),
    }), { home });
    return {
      source: "managed-applications", version: OCU_VERSION,
      binary: applicationsOcuBinaryPath(home), appPath: applicationsOcuAppPath(home),
      installed: state.kind === "installed",
      ...(state.kind === "opted-out" ? { optedOut: true, recovery: "frely link computer on" } : {}),
      ...(state.kind === "conflict" ? { conflict: true, recovery: "frely link computer runtime use external" } : {}),
    };
  }
  const binary = managedOcuBinaryPath(OCU_VERSION, deps.platform, deps.binRoot);
  return { source: "managed", version: OCU_VERSION, binary, installed: await exists(binary) };
}

const SHIM_MARKER = "# frely-managed-shim: open-computer-use";
export interface ShimResult { name: string; path: string; action: "installed" | "updated" | "skipped-conflict" | "skipped-invalid" | "unsupported" }

/**
 * Puts `ocu` and `open-computer-use` in ~/.local/bin pointing at the runtime Frely uses, so the
 * bare command works in a terminal. A pre-existing file Frely did not write is never overwritten.
 */
export async function installOcuShims(binary: string, deps: { home?: string; platform?: NodeJS.Platform; allowTempTarget?: boolean } = {}): Promise<ShimResult[]> {
  const platform = deps.platform ?? process.platform;
  // A shim must never point at a temporary binary (test stub, unpacked download): it would break
  // the terminal command as soon as the temp directory is cleaned up.
  const target = resolve(binary);
  const tempRoots = [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].map(root => resolve(root));
  const tempTarget = tempRoots.some(root => target === root || target.startsWith(root + sep));
  const dir = join(deps.home ?? homedir(), ".local", "bin");
  const results: ShimResult[] = [];
  for (const name of ["ocu", "open-computer-use"]) {
    const path = join(dir, name);
    if (platform === "win32") { results.push({ name, path, action: "unsupported" }); continue; }
    if (tempTarget && !deps.allowTempTarget) { results.push({ name, path, action: "skipped-invalid" }); continue; }
    const current = await readFile(path, "utf8").catch(() => null);
    if (current !== null && !current.includes(SHIM_MARKER)) { results.push({ name, path, action: "skipped-conflict" }); continue; }
    await mkdir(dir, { recursive: true });
    await writeFile(path, `#!/bin/sh\n${SHIM_MARKER}\nexec ${JSON.stringify(binary)} "$@"\n`, { mode: 0o755 });
    await chmod(path, 0o755);
    results.push({ name, path, action: current === null ? "installed" : "updated" });
  }
  return results;
}

export function shimSummary(results: ShimResult[]): string {
  const done = results.filter(r => r.action === "installed" || r.action === "updated");
  const skipped = results.filter(r => r.action === "skipped-conflict");
  const lines: string[] = [];
  if (done.length) lines.push(`Terminal commands ready: ${done.map(r => `\`${r.name}\``).join(", ")} (${done[0]!.path.replace(/\/[^/]+$/u, "")}; make sure it is on your PATH).`);
  for (const r of skipped) lines.push(`Left ${r.path} untouched: it already exists and was not written by Frely.`);
  for (const r of results.filter(r => r.action === "skipped-invalid")) lines.push(`Did not point ${r.path} at a temporary binary; the shim only targets the installed runtime.`);
  return lines.join("\n");
}


/** Uninstall: removes only shims Frely wrote (marker), never a user's own ocu command. */
export async function removeOcuShims(deps: { home?: string } = {}): Promise<string[]> {
  const dir = join(deps.home ?? homedir(), ".local", "bin");
  const removed: string[] = [];
  for (const name of ["ocu", "open-computer-use"]) {
    const path = join(dir, name);
    const current = await readFile(path, "utf8").catch(() => null);
    if (current === null || !current.includes(SHIM_MARKER)) continue;
    await rm(path, { force: true });
    if (!await lstat(path).catch(() => null)) removed.push(path);
  }
  return removed;
}

/** After an automatic upgrade, point existing Frely shims at the new binary; never creates new ones. */
export async function refreshOcuShims(binary: string, deps: { home?: string; platform?: NodeJS.Platform; allowTempTarget?: boolean } = {}): Promise<ShimResult[]> {
  const dir = join(deps.home ?? homedir(), ".local", "bin");
  const present = await Promise.all(["ocu", "open-computer-use"].map(async (name) =>
    (await readFile(join(dir, name), "utf8").catch(() => "")).includes(SHIM_MARKER)));
  if (!present.some(Boolean)) return [];
  return installOcuShims(binary, deps);
}
