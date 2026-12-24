import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/**
 * Residue sweep for the Frely config directory.
 *
 * Atomic state writes (`<file>.<pid>.<uuid>.tmp` then rename) and the
 * maintenance socket (`upgrade-<pid>.sock`) clean up after themselves on a
 * normal exit, but a killed process leaves them behind and nothing ever
 * removed the leftovers: a long-lived install accumulated hundreds of dead
 * sockets and stale tmp files. Install records whose folder is gone (for
 * example a Prompt installed into a temporary directory) likewise stayed
 * forever. The managed service runs this at startup and daily; every rule
 * is age- and liveness-gated so a file another live process is using is
 * never touched.
 */
export const TMP_MAX_AGE_MS = 24 * 60 * 60_000;
export const DEAD_SOCKET_MIN_AGE_MS = 60_000;
export const GONE_INSTALL_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const GONE_TEMP_INSTALL_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 10_000;

export interface SweepOptions {
  /** Config directory to sweep; defaults to `$XDG_CONFIG_HOME/frely` or `~/.config/frely`. */
  readonly dir?: string;
  readonly now?: number;
  /** Socket liveness probe; injectable for tests. Defaults to a connect attempt. */
  readonly socketLive?: (path: string) => Promise<boolean>;
}

/**
 * A leftover socket file refuses connections; a live maintenance endpoint
 * accepts. Probing the socket itself (not the pid in its name) also handles
 * pid reuse, where an unrelated process now owns the dead service's pid.
 * Connecting without sending "drain" is harmless: the endpoint drops the
 * connection after its idle timeout.
 */
function socketAccepts(path: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection(path);
    const done = (live: boolean) => { socket.destroy(); resolveProbe(live); };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function isTempPath(path: string): boolean {
  const resolved = resolve(path);
  const roots = [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
  return roots.some((root) => resolved === resolve(root) || resolved.startsWith(resolve(root) + sep));
}

/** Removes stale tmp files, dead maintenance sockets and install records whose folder is gone. Never throws. */
export async function sweepConfigResidue(options: SweepOptions = {}): Promise<number> {
  const dir = options.dir ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely");
  const now = options.now ?? Date.now();
  const socketLive = options.socketLive ?? socketAccepts;
  let removed = 0;
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names.slice(0, MAX_ENTRIES)) {
    const path = join(dir, name);
    try {
      const info = await lstat(path);
      const age = now - info.mtimeMs;
      const socket = /^upgrade-(\d+)\.sock$/u.exec(name);
      if (socket && info.isSocket()) {
        const pid = Number(socket[1]);
        if (pid !== process.pid && age > DEAD_SOCKET_MIN_AGE_MS && !await socketLive(path)) { await rm(path, { force: true }); removed++; }
      } else if (name.endsWith(".tmp") && info.isFile() && age > TMP_MAX_AGE_MS) {
        await rm(path, { force: true }); removed++;
      }
    } catch { /* one unreadable entry must not stop the sweep */ }
  }
  const installs = join(dir, "installs");
  const records = await readdir(installs).catch(() => [] as string[]);
  for (const name of records.slice(0, MAX_ENTRIES)) {
    if (!name.endsWith(".json")) continue;
    const path = join(installs, name);
    try {
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const age = now - info.mtimeMs;
      if (age <= GONE_TEMP_INSTALL_MAX_AGE_MS) continue;
      const record = JSON.parse(await readFile(path, "utf8")) as { path?: unknown };
      if (typeof record.path !== "string" || !record.path) continue;
      const gone = await lstat(record.path).then(() => false, () => true);
      if (gone && (age > GONE_INSTALL_MAX_AGE_MS || isTempPath(record.path))) { await rm(path, { force: true }); removed++; }
    } catch { /* keep records we cannot parse or stat */ }
  }
  return removed;
}
