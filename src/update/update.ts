import { currentInstance } from "../auth.js";
import { createHash } from "node:crypto";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { createGunzip } from "node:zlib";
import { VERSION } from "../version.js";
import { readDeviceBinding } from "../device/state.js";
import { connectionIsLive, readConnectionStatus } from "../device/connection-status.js";
import { serviceCommand, serviceStatus, startMcpService, stopMcpService } from "../service.js";
import { inspectInstallation, manualUpdateCommand, packageArguments, type Installation } from "./installation.js";
import { compareVersions, latestRelease, standaloneAsset, type Release, type ReleaseSource } from "./release.js";
import { acquireMaintenance, MaintenanceBusyError } from "./maintenance.js";
import { checkReleaseSignature } from "./release-signature.js";
import { openRelease } from "./fetch-release.js";
import { rankSources } from "./source-probe.js";
import { prepareAppUpdate, probeBundle } from "./app-update.js";
import { pruneOverlay } from "../app-overlay.js";
import { requireLogin } from "../auth.js";
import { inspectMcpMetadata, isLoginFailure } from "../mcp-authorization.js";

const execFile = promisify(execFileCallback);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export interface UpdateResult { state: "current" | "manual" | "updated" | "started"; message: string }

export interface UpdateInspection { currentVersion: string; latestVersion?: string; installation: Installation; state: "unsupported" | "available" | "current" | "unavailable"; message: string }
export async function inspectUpdate(): Promise<UpdateInspection> {
  const installation = await inspectInstallation().catch((): Installation => ({ method: "unknown", entry: process.argv[1] ?? process.execPath, platform: process.platform, reason: "Installation could not be inspected." }));
  if (installation.method === "unknown" || installation.method === "source") {
    return { currentVersion: VERSION, installation, state: "unsupported" as const, message: installation.reason! };
  }
  try {
    const release = await latestRelease(installation);
    const available = compareVersions(release.version, VERSION) > 0;
    return { currentVersion: VERSION, latestVersion: release.version, installation, state: available ? "available" as const : "current" as const,
      message: available ? `${VERSION} → ${release.version}. Run frely self update.` : `${VERSION} is up to date.` };
  } catch {
    return { currentVersion: VERSION, installation, state: "unavailable" as const, message: "Version lookup unavailable. Check connectivity and run frely doctor again." };
  }
}

export async function installedVersion(installation: Installation): Promise<string> {
  const file = installation.method === "standalone" ? installation.entry : process.execPath;
  const args = installation.method === "standalone" ? ["--version"] : [installation.entry, "--version"];
  return (await execFile(file, args, { cwd: homedir(), timeout: 10000, maxBuffer: 65536 })).stdout.trim();
}

/** Run the new CLI's post-update cleanup. Computer-use drivers are externally installed, so this never downloads or updates OCU; it only cleans up what older versions installed. */
export async function syncInstalledOcu(installation: Installation): Promise<"updated" | "kept_previous" | "skipped"> {
  const standalone = installation.method === "standalone";
  const file = standalone ? installation.entry : process.execPath;
  const args = [...(standalone ? [] : [installation.entry]), "self", "sync-computer-runtime"];
  const { FRELY_APP_PATH: _explicitBundle, FRELY_NO_APP_OVERLAY: _noOverlay, ...env } = process.env;
  try {
    const { stdout } = await execFile(file, args, { cwd: homedir(), env, timeout: 90_000, maxBuffer: 65536, windowsHide: true });
    const result = stdout.trim();
    return result === "updated" || result === "kept_previous" ? result : "skipped";
  } catch { return "skipped"; }
}

async function download(url: string, destination: string, maxBytes: number): Promise<void> {
  const response = await openRelease(url, { signal: AbortSignal.timeout(60000) });
  if (!response?.ok || !response.body) throw new Error("Release download failed.");
  const file = await open(destination, "wx", 0o600);
  let bytes = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error("Release download exceeds its size limit.");
      await file.writeFile(chunk);
    }
    await file.sync();
  } finally { await file.close(); }
}

const MAX_ARCHIVE_BYTES = 80 * 1024 * 1024;
const MAX_EXECUTABLE_BYTES = 200 * 1024 * 1024;
/** Decompress `archive` into `destination`, refusing more than `maxBytes` of output (a decompression bomb). */
export async function gunzipLimited(archive: string, destination: string, maxBytes: number): Promise<void> {
  let bytes = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.byteLength;
    callback(bytes > maxBytes ? new Error("Decompressed release exceeds its size limit.") : null, chunk);
  } });
  try { await pipeline(createReadStream(archive), createGunzip(), limit, createWriteStream(destination, { flags: "wx", mode: 0o600 })); }
  catch (error) { await rm(destination, { force: true }); throw error; }
}

export async function validateStandalone(path: string, checksum: string, version: string, execute = installedVersion): Promise<void> {
  const match = /^([a-fA-F0-9]{64})(?:\s|$)/u.exec(checksum);
  if (!match) throw new Error("Invalid release checksum.");
  const hash = createHash("sha256").update(await readFile(path)).digest("hex");
  if (hash !== match[1]!.toLowerCase()) throw new Error("Release checksum mismatch; the installed executable was not changed.");
  await chmod(path, 0o755);
  if (await execute({ method: "standalone", platform: process.platform, entry: path }) !== version) throw new Error("Downloaded executable did not report the target version.");
}

export interface PreparedUpdate { apply(): Promise<void>; restore(): Promise<void>; cleanup(): Promise<void>; /** Windows: the verified executable, kept so a swap that is blocked now can finish at the next start. */ verifiedFile?: string }
/** System tar (macOS and Linux ship one; standalone updates do not run on Windows). */
async function systemUnpack(tarball: string, directory: string): Promise<void> {
  await execFile("tar", ["-xzf", tarball, "-C", directory], { timeout: 60000, maxBuffer: 65536 });
}

export async function prepareStandalone(installation: Installation, release: Release,
  fetchFile = download, execute = installedVersion, unpack = systemUnpack, signing?: { keys?: readonly string[]; required?: boolean },
  /** Probes github and npmmirror and tries the faster first; only for real downloads (an injected fetchFile keeps the given order) and skipped when FRELY_INSTALL_SOURCES is set. */
  rank: typeof rankSources | null = fetchFile === download && !process.env.FRELY_INSTALL_SOURCES ? rankSources : null): Promise<PreparedUpdate> {
  const target = installation.entry;
  if (!(await lstat(target)).isFile()) throw new Error("The installation is not a regular file.");
  const stage = await mkdtemp(join(dirname(target), ".frely-update-"));
  const windows = installation.platform === "win32";
  const next = join(stage, windows ? "frely.exe" : "frely"), backup = join(stage, "previous");
  try {
    const asset = standaloneAsset();
    // Each source supplies its own checksum; any failure (connection, size, checksum, startup) moves to the next source as a whole.
    const fromSource = async (source: ReleaseSource) => {
      await rm(join(stage, "checksum"), { force: true }); await rm(join(stage, "checksum.sig"), { force: true }); await rm(next, { force: true }); await rm(join(stage, "npm"), { recursive: true, force: true });
      if (source.kind === "github") {
        await fetchFile(`${source.baseUrl}/${asset}.sha256`, join(stage, "checksum"), 1024);
        // The signature is optional while signing is record-only; a missing file is not an error, a wrong one is.
        await fetchFile(`${source.baseUrl}/${asset}.sha256.sig`, join(stage, "checksum.sig"), 1024).catch(() => rm(join(stage, "checksum.sig"), { force: true }));
        // GitHub carries the executable gzip-compressed; releases from before that have only the plain file.
        const archive = join(stage, "asset.gz");
        await rm(archive, { force: true });
        const compressed = await fetchFile(`${source.baseUrl}/${asset}.gz`, archive, MAX_ARCHIVE_BYTES).then(() => true, () => false);
        if (compressed) { await gunzipLimited(archive, next, MAX_EXECUTABLE_BYTES); await rm(archive, { force: true }); }
        else await fetchFile(`${source.baseUrl}/${asset}`, next, MAX_EXECUTABLE_BYTES);
      } else {
        const tarball = join(stage, "package.tgz"), unpacked = join(stage, "npm");
        await rm(tarball, { force: true });
        await fetchFile(source.tarballUrl, tarball, 200 * 1024 * 1024);
        await mkdir(unpacked);
        await unpack(tarball, unpacked);
        await rename(join(unpacked, "package", windows ? "frely.exe" : "frely"), next);
        await copyFile(join(unpacked, "package", "frely.sha256"), join(stage, "checksum"));
        await copyFile(join(unpacked, "package", "frely.sha256.sig"), join(stage, "checksum.sig")).catch(() => {});
      }
      const checksumText = await readFile(join(stage, "checksum"), "utf8");
      checkReleaseSignature({ version: release.version, asset, checksumText, signature: await readFile(join(stage, "checksum.sig"), "utf8").catch(() => undefined), ...(signing ?? {}) });
      await validateStandalone(next, checksumText, release.version, execute);
    };
    let lastError: unknown = new Error("No release source is available.");
    let prepared = false;
    for (const source of rank ? await rank(release.sources ?? [], asset) : release.sources ?? []) {
      try { await fromSource(source); prepared = true; break; } catch (error) { lastError = error; }
    }
    if (!prepared) throw lastError;
    await copyFile(target, backup);
    if (windows) {
      // Windows refuses to overwrite a running executable but allows renaming it: move the old file aside, put the verified one in place.
      // The old image keeps running for processes that already started; `removeStaleWindowsExecutables` deletes it later.
      const aside = `${target}.old-${Date.now()}`;
      return {
        apply: async () => { await rename(target, aside); try { await rename(next, target); } catch (error) { await rename(aside, target).catch(() => {}); throw error; } },
        restore: async () => { await rm(target, { force: true }).catch(() => {}); await rename(aside, target); },
        cleanup: () => rm(stage, { recursive: true, force: true }),
        verifiedFile: next,
      };
    }
    return {
      apply: () => rename(next, target),
      restore: () => rename(backup, target),
      cleanup: () => rm(stage, { recursive: true, force: true }),
    };
  } catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
}

/** Deletes executables that an earlier Windows update renamed aside; the ones still running stay until the next start. */
export async function removeStaleWindowsExecutables(installation: Installation): Promise<void> {
  if (installation.platform !== "win32" || installation.method !== "standalone") return;
  const directory = dirname(installation.entry), prefix = `${basename(installation.entry)}.old-`;
  for (const name of await readdir(directory).catch(() => [] as string[])) if (name.startsWith(prefix)) await rm(join(directory, name), { force: true }).catch(() => {});
}

export async function installPackage(installation: Installation, version: string): Promise<void> {
  // Installation failures may contain registry credentials. Expose a bounded generic error instead.
  try {
    await execFile(installation.manager!, packageArguments(installation, version), { cwd: homedir(), timeout: 180000, maxBuffer: 1024 * 1024 });
  } catch { throw new Error("The package manager could not update frely-cli. Check its registry, permissions and global installation; no other manager was tried."); }
}

export async function lockInstallation(installation: Installation): Promise<() => Promise<void>> {
  const directory = installation.method === "standalone" ? dirname(installation.entry) : dirname(dirname(dirname(installation.entry)));
  const path = join(directory, ".frely-update.lock");
  const file = await open(path, "wx", 0o600).catch(() => { throw new Error(`Cannot acquire update lock: ${path}. Check directory permissions or another update. Remove a stale lock only after confirming no update is running.`); });
  await file.writeFile(`${process.pid}\n`);
  return async () => { await file.close(); await rm(path, { force: true }); };
}

/** True when this service process reports that it watches its installation and restarts itself when idle after an update. */
async function serviceWatchesInstallation(pid: number): Promise<boolean> {
  const binding = await readDeviceBinding();
  const observation = binding ? await readConnectionStatus(binding) : null;
  return observation?.pid === pid && observation.autoRefresh === true;
}

/**
 * A restart into a dead login used to leave the computer offline. The daemon now serves on the device
 * MCP authorization, a separate credential, so a still-valid grant makes the restart safe even when the
 * account login can no longer be renewed (reauthorization_required). Refuse only with no valid grant to
 * serve on; an outage or network error is not a reason to refuse.
 */
async function assertLoginUsable(): Promise<void> {
  try { await requireLogin(); }
  catch (error) {
    if (!isLoginFailure(error)) return;
    const metadata = await inspectMcpMetadata().catch(() => null);
    if (metadata && metadata.grant.status === "active" && metadata.grant.expiresAt
      && Date.parse(metadata.grant.expiresAt) > Date.now()) return;
    throw new Error("This computer's Frely login is no longer valid (reauthorization_required), so restarting the service into the new version would take it offline. Nothing was changed. Run frely login, then frely self update.");
  }
}

/**
 * Windows holds the running executable, so the update cannot replace it from inside this process. A helper PowerShell waits for this process to exit,
 * then runs the same installer command that is otherwise printed for the user. It inherits the terminal so the output stays visible.
 */
export function runWindowsUpdate(command: string, pid = process.pid): void {
  const script = `Wait-Process -Id ${Math.trunc(pid)} -ErrorAction SilentlyContinue; ${command}`;
  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { detached: true, stdio: "inherit" });
  child.unref();
}

/** Only the application bundle, when the installed runtime can run it; undefined means a full download is needed. */
export function prepareApplication(installation: Installation, release: Release, signing?: { keys?: readonly string[]; required?: boolean }): Promise<PreparedUpdate | undefined> {
  return prepareAppUpdate(installation, release, { fetchFile: download, gunzip: gunzipLimited, unpack: systemUnpack, probe: probeBundle, rank: process.env.FRELY_INSTALL_SOURCES ? null : rankSources, ...(signing ? { signing } : {}) });
}

const defaults = { runWindowsUpdate, interactive: () => Boolean(process.stdin.isTTY && process.stderr.isTTY), assertLoginUsable, serviceWatchesInstallation, inspectInstallation, latestRelease, installedVersion, serviceStatus, serviceCommand, stopMcpService, startMcpService,
  readDeviceBinding, readConnectionStatus, acquireMaintenance, prepareStandalone,
  prepareAppUpdate: prepareApplication, installPackage, lockInstallation, pause, syncInstalledOcu };
export type UpdateDependencies = typeof defaults;

/** Update in the calling terminal. Busy MCP callers fail before any service stop or package write. */
export async function update(write: (message: string) => void, dependencies: UpdateDependencies = defaults): Promise<UpdateResult> {
  const d = dependencies, installation = await d.inspectInstallation();
  if (installation.method === "source" || installation.method === "unknown") throw new Error(installation.reason);
  const release = await d.latestRelease(installation);
  if (compareVersions(release.version, VERSION) <= 0) return { state: "current", message: `Frely ${VERSION} is up to date.` };
  const service = await d.serviceStatus();
  // A compiled installation whose runtime can run the new application only needs that small bundle; anything else downloads the whole executable.
  const appOnly = installation.method === "standalone" ? await d.prepareAppUpdate(installation, release).catch(() => undefined) : undefined;
  let unlock: (() => Promise<void>) | undefined;
  try {
  if (installation.platform === "win32" && !appOnly) {
    const command = manualUpdateCommand(installation, release.version, service.active, (await currentInstance()).setupUrl);
    if (d.interactive()) {
      d.runWindowsUpdate(command);
      return { state: "started", message: `Updating Frely ${VERSION} → ${release.version}. The installer continues in this terminal once this command exits; afterwards run frely doctor.` };
    }
    return { state: "manual", message: `Update ${VERSION} → ${release.version}. Finish any running Frely tasks, then run this command in a local PowerShell terminal:\n\n${command}\n\nAfter installation, run frely doctor. No files or services were changed by frely self update.` };
  }
  if (!["darwin", "linux", "win32"].includes(installation.platform) || (installation.platform === "win32" && !appOnly)) throw new Error("This platform requires a manual update.");
  if (service.active) {
    const command = await d.serviceCommand();
    const entry = command?.[installation.method === "standalone" ? 0 : 1];
    if (!service.pid || !entry || await realpath(entry).catch(() => entry) !== installation.entry) throw new Error("The running service does not match this installation. Inspect frely doctor -v before updating.");
  }
  if (service.active) await d.assertLoginUsable();
  unlock = await d.lockInstallation(installation);
  } catch (error) { await appOnly?.cleanup(); throw error; }
  let prepared: PreparedUpdate | undefined, releaseMaintenance: (() => void) | undefined;
  let attempted = false, stopped = false, preserveRecovery = false, deferredSwitch = false;
  try {
    write(`Updating Frely ${VERSION} → ${release.version} (${installation.method}).\n`);
    prepared = appOnly ?? (installation.method === "standalone" ? await d.prepareStandalone(installation, release) : {
      apply: () => d.installPackage(installation, release.version), restore: () => d.installPackage(installation, VERSION), cleanup: async () => {},
    });
    // Prepare downloads before pausing admission. A command inside this MCP is itself busy and cannot stop its parent.
    if (service.active) {
      try { releaseMaintenance = await d.acquireMaintenance(service.pid!); }
      catch (error) {
        // A busy service keeps its tasks: install now and let the service's own installation watcher switch to it once it is idle.
        if (!(error instanceof MaintenanceBusyError) || !await d.serviceWatchesInstallation(service.pid!)) throw error;
        deferredSwitch = true;
      }
    }
    if (service.active && !deferredSwitch) {
      const current = await d.serviceStatus();
      if (!current.active || current.pid !== service.pid) throw new Error("The service changed during update preparation. Run frely doctor, then retry.");
      stopped = true;
      await d.stopMcpService();
      for (let i = 0; i < 30 && (await d.serviceStatus()).active; i++) await d.pause(100);
      if ((await d.serviceStatus()).active) throw new Error("The service did not stop; the installation was not changed.");
    }
    attempted = true;
    await prepared.apply();
    if (await d.installedVersion(installation) !== release.version) throw new Error("Installed executable did not report the target version.");
    // A whole new executable carries its own application: bundles from before it must not outlive it.
    if (!appOnly && installation.method === "standalone") await pruneOverlay(installation.entry).catch(() => {});
    attempted = false; // Installation verified. Service/network failures must not revert a working binary.
    const runtime = await d.syncInstalledOcu(installation).catch(() => "skipped" as const);
    if (runtime === "updated") write("The managed computer-use runtime was updated.\n");
    if (runtime === "kept_previous") write("The computer-use runtime update failed; its previous version remains available.\n");
    if (deferredSwitch) return { state: "updated", message: `Frely ${release.version} is installed. The service is busy, so it switches to the new version once its tasks finish.` };
    if (stopped) {
      await d.startMcpService();
      const binding = await d.readDeviceBinding();
      let started = false, connected = false;
      for (let i = 0; i < 40; i++) {
        const active = await d.serviceStatus();
        const observation = binding ? await d.readConnectionStatus(binding) : null;
        if (active.active && observation && observation.pid === active.pid && observation.cliVersion === release.version && observation.entry === installation.entry) {
          started = true; connected = connectionIsLive(observation);
          if (connected) break;
        }
        await d.pause(250);
      }
      if (!started) {
        // Authentication/network can prevent ensureDevice and its reporter. Keep a verified installed binary.
        const reason = binding ? (await d.readConnectionStatus(binding))?.lastError : undefined;
        return { state: "updated", message: `Frely ${release.version} is installed. A service restart was requested, but its new runtime could not be verified${reason ? ` (last error: ${reason})` : ""}. ${reason && /login/iu.test(reason) ? "Run frely login, then frely link on." : "Run frely doctor -v."}` };
      }
      return { state: "updated", message: `Frely ${release.version} is installed; the service is using the new version. ${connected ? "Relay connection verified." : "Relay connection is not yet verified. Run frely doctor."}` };
    }
    return { state: "updated", message: `Frely ${release.version} is installed. The background service remains ${service.installed ? "stopped" : "uninstalled"}.` };
  } catch (error) {
    let recovery = "";
    if (attempted && prepared) {
      try {
        await prepared.restore();
        if (await d.installedVersion(installation) !== VERSION) throw new Error("Old version not restored.");
        recovery = ` Restored Frely ${VERSION}.`;
      } catch { preserveRecovery = true; recovery = " Recovery failed; the backup (if any) was retained. Use the original installer to repair this installation."; }
    }
    if (stopped) {
      try { await d.startMcpService(); recovery += " Requested restart of the original service."; }
      catch { recovery += " The service could not restart. Run frely doctor -v."; }
    }
    throw new Error(`${error instanceof Error ? error.message : "Update failed."}${recovery}`);
  } finally {
    releaseMaintenance?.();
    try { if (!preserveRecovery) await prepared?.cleanup(); } finally { await unlock!(); }
  }
}
