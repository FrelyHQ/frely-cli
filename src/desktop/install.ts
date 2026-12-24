import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { installManagedApp, inspectManagedApp, ManagedAppConflictError, ManagedAppOptedOutError, type ManagedAppSpec } from "../computer/applications.js";
import { DESKTOP_HELPER_APP_NAME } from "../device/desktop-helper.js";

const execFile = promisify(execFileCallback);

/**
 * Frely Desktop Helper is not part of the CLI install. `frely link desktop on` downloads the pinned build (a zip of the app, the same
 * for Apple silicon and Intel), checks its sha256, and signs it on this Mac with a certificate made here. macOS ties Screen Recording
 * and Accessibility to that signature, so the owner grants them once and a later helper update keeps them.
 * Bumping the helper means publishing a new zip and updating both constants.
 * The signed cache copy under ~/.local/share/frely/desktop-helper is the verified source and rollback;
 * the bundle Frely runs is published from it into ~/Applications as a real app (see computer/applications.ts).
 */
export const DESKTOP_HELPER_VERSION = "1.0.0";
export const DESKTOP_HELPER_ZIP = `frely-desktop-helper-${DESKTOP_HELPER_VERSION}-macos.zip`;
export const DESKTOP_HELPER_SHA256 = "e79fc07d79b3675b13ca77d3f167c11e3d38c193d13119483029f85d855a8b72";
const RELEASE_BASE = `https://github.com/FrelyHQ/frely-cli/releases/download/desktop-helper-v${DESKTOP_HELPER_VERSION}`;
const MAX_ZIP_BYTES = 32 * 1024 * 1024;
const BUNDLE_ID = "cloud.frely.desktop-helper";
const CERT_NAME = "Frely Desktop Helper (local)";

export function desktopHelperRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "frely", "desktop-helper");
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

export interface DesktopInstallDeps {
  download?: (url: string) => Promise<Uint8Array>;
  /** Home whose ~/Applications receives the real bundle; defaults to the cache root in tests that pass one. */
  home?: string;
  /** Explicit owner command: may reinstall ~/Applications after the owner deleted it. */
  explicit?: boolean;
  /** Base URL that serves the zip by name; `FRELY_DESKTOP_HELPER_BASE_URL` points it at a mirror (the checksum still applies). */
  baseUrl?: string;
  sha256?: string;
  root?: string;
  run?: (command: string, args: string[]) => Promise<{ stdout: string }>;
}

/**
 * Runs one tool. A failure names the tool and its first stderr line only: the arguments carry keychain and PKCS#12 passwords, and
 * Node's own "Command failed" message would print them.
 */
export const runTool = (command: string, args: string[]) => execFile(command, args, { timeout: 120_000 }).then(
  ({ stdout }) => ({ stdout: String(stdout) }),
  (error: unknown) => {
    const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? "").trim().split("\n")[0];
    throw new Error(`${command} ${args[0] ?? ""} failed${stderr ? `: ${stderr}` : ""}`.replace("  ", " "));
  },
);
const defaultRun = runTool;

/** macOS always ships LibreSSL here. Homebrew's OpenSSL 3 or later writes PKCS#12 that `security import` cannot read. */
const OPENSSL = "/usr/bin/openssl";

async function defaultDownload(url: string): Promise<Uint8Array> {
  if (!url.startsWith("https://")) throw new Error("Frely Desktop Helper must be downloaded over HTTPS.");
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Could not download Frely Desktop Helper (HTTP ${response.status}).`);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_ZIP_BYTES) throw new Error("The Frely Desktop Helper download is larger than expected.");
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * A code-signing certificate that exists only on this Mac, in its own keychain under the helper folder. It is not trusted for anything
 * else (no root store, no search list): codesign uses it by path, and the keychain password stays in a 0600 file beside it.
 */
export async function ensureLocalSigningIdentity(root: string, run = defaultRun): Promise<{ keychain: string; unlock: () => Promise<void>; created: boolean }> {
  const dir = join(root, "signing");
  const keychain = join(dir, "signing.keychain-db");
  const passwordFile = join(dir, "keychain-password");
  const unlock = async () => { await run("security", ["unlock-keychain", "-p", (await readFile(passwordFile, "utf8")).trim(), keychain]); };
  if (await exists(keychain) && await exists(passwordFile)) {
    await unlock();
    return { keychain, unlock, created: false };
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const stage = await mkdtemp(join(dir, ".make-"));
  try {
    const password = randomBytes(24).toString("hex");
    const p12Password = randomBytes(24).toString("hex");
    await writeFile(join(stage, "cert.cnf"), [
      "[req]", "distinguished_name = dn", "prompt = no", "x509_extensions = ext", "[dn]", `CN = ${CERT_NAME}`,
      "[ext]", "basicConstraints = critical,CA:false", "keyUsage = critical,digitalSignature", "extendedKeyUsage = critical,codeSigning", "",
    ].join("\n"), { mode: 0o600 });
    await run(OPENSSL, ["req", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", "3650", "-config", join(stage, "cert.cnf"),
      "-keyout", join(stage, "key.pem"), "-out", join(dir, "cert.pem")]);
    await run(OPENSSL, ["pkcs12", "-export", "-inkey", join(stage, "key.pem"), "-in", join(dir, "cert.pem"), "-name", CERT_NAME,
      "-out", join(stage, "identity.p12"), "-passout", `pass:${p12Password}`]);
    await run("security", ["create-keychain", "-p", password, keychain]);
    await run("security", ["set-keychain-settings", keychain]);
    await run("security", ["unlock-keychain", "-p", password, keychain]);
    await run("security", ["import", join(stage, "identity.p12"), "-k", keychain, "-P", p12Password, "-T", "/usr/bin/codesign"]);
    await run("security", ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain]);
    await writeFile(passwordFile, `${password}\n`, { mode: 0o600 });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`Could not make the signing certificate for Frely Desktop Helper: ${error instanceof Error ? error.message.split("\n")[0] : "failed"}`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { keychain, unlock, created: true };
}

export function desktopHelperManagedAppSpec(root: string, run: (command: string, args: string[]) => Promise<{ stdout: string }> = defaultRun): ManagedAppSpec {
  return {
    label: "Frely Desktop Helper",
    appName: DESKTOP_HELPER_APP_NAME,
    binaryRelative: join("Contents", "MacOS", "frely-desktop-helper"),
    version: DESKTOP_HELPER_VERSION,
    cacheAppPath: join(root, DESKTOP_HELPER_APP_NAME),
    receiptPath: join(root, "applications.json"),
    recoveryCommand: "frely link desktop on",
    verifyStaged: async (appPath) => {
      await run("codesign", ["--verify", "--strict", appPath])
        .catch(() => { throw new Error("The staged Frely Desktop Helper bundle failed signature verification; the installed copy was left in place."); });
    },
  };
}

/** Downloads, verifies, signs locally and installs the pinned helper. Returns the installed app's path. Idempotent per version. */
export async function installDesktopHelper(deps: DesktopInstallDeps = {}): Promise<{ path: string; installed: boolean }> {
  if (process.platform !== "darwin") throw new Error("Desktop takeover is available on macOS only for now.");
  const root = deps.root ?? desktopHelperRoot();
  const home = deps.home ?? (deps.root ? root : homedir());
  const run = deps.run ?? defaultRun;
  const spec = desktopHelperManagedAppSpec(root, run);
  const appDeps = { home, explicit: deps.explicit };
  const before = await inspectManagedApp(spec, appDeps);
  if (before.kind === "opted-out" && !deps.explicit) throw new ManagedAppOptedOutError(spec, before.appPath);
  if (before.kind === "conflict") throw new ManagedAppConflictError(spec, before.appPath);
  const cacheApp = join(root, DESKTOP_HELPER_APP_NAME);
  const marker = join(root, "version");
  const cacheCurrent = await exists(join(cacheApp, "Contents", "MacOS", "frely-desktop-helper")) &&
    (await readFile(marker, "utf8").catch(() => "")).trim() === DESKTOP_HELPER_VERSION;
  if (before.kind === "installed" && cacheCurrent) return { path: before.appPath, installed: false };
  let cacheInstalled = false;
  if (!cacheCurrent) {
    const base = (deps.baseUrl ?? process.env.FRELY_DESKTOP_HELPER_BASE_URL ?? RELEASE_BASE).replace(/\/+$/u, "");
    const bytes = await (deps.download ?? defaultDownload)(`${base}/${DESKTOP_HELPER_ZIP}`);
    if (bytes.byteLength > MAX_ZIP_BYTES) throw new Error("The Frely Desktop Helper download is larger than expected.");
    if (sha256(bytes) !== (deps.sha256 ?? DESKTOP_HELPER_SHA256)) throw new Error("The Frely Desktop Helper download does not match the pinned checksum and was discarded.");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(root, ".install-"));
    try {
      const zip = join(stage, "helper.zip");
      await writeFile(zip, bytes);
      await run("ditto", ["-x", "-k", zip, stage]);
      const app = join(stage, DESKTOP_HELPER_APP_NAME);
      if (!await exists(join(app, "Contents", "MacOS", "frely-desktop-helper"))) throw new Error("The Frely Desktop Helper download has an unexpected layout.");
      const { keychain, created } = await ensureLocalSigningIdentity(root, run);
      // macOS ties Screen Recording and Accessibility to the signing certificate. With a new certificate, an old grant for this
      // helper no longer matches yet still shows as switched on in System Settings, so clear it and let the owner grant again.
      if (created) for (const service of ["ScreenCapture", "Accessibility"]) await run("tccutil", ["reset", service, BUNDLE_ID]).catch(() => undefined);
      await run("codesign", ["--force", "--options", "runtime", "--sign", CERT_NAME, "--keychain", keychain, "--identifier", BUNDLE_ID, app]);
      await run("codesign", ["--verify", "--strict", app]);
      await rm(cacheApp, { recursive: true, force: true });
      await mkdir(dirname(cacheApp), { recursive: true });
      await rename(app, cacheApp);
      await writeFile(marker, `${DESKTOP_HELPER_VERSION}\n`);
      cacheInstalled = true;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  const published = await installManagedApp(spec, appDeps);
  return { path: published.appPath, installed: cacheInstalled || published.action !== "present" };
}

export type DesktopHelperSyncOutcome = "skipped" | "current" | "updated" | "opted-out" | "conflict" | "failed";
/**
 * Automatic sync after a CLI upgrade / service restart: only when the helper was installed before.
 * A deleted ~/Applications bundle is the owner's opt-out and is never silently reinstalled.
 */
export async function syncDesktopHelperIfInstalled(deps: DesktopInstallDeps = {}): Promise<DesktopHelperSyncOutcome> {
  if (process.platform !== "darwin") return "skipped";
  const root = deps.root ?? desktopHelperRoot();
  const home = deps.home ?? (deps.root ? root : homedir());
  const spec = desktopHelperManagedAppSpec(root, deps.run ?? defaultRun);
  const state = await inspectManagedApp(spec, { home });
  const everInstalled = state.kind !== "missing" || await exists(join(root, "version")) ||
    await exists(join(root, DESKTOP_HELPER_APP_NAME, "Contents", "MacOS", "frely-desktop-helper"));
  if (!everInstalled) return "skipped";
  if (state.kind === "opted-out") return "opted-out";
  if (state.kind === "conflict") return "conflict";
  try {
    const result = await installDesktopHelper({ ...deps, explicit: false });
    return result.installed ? "updated" : "current";
  } catch { return "failed"; }
}
