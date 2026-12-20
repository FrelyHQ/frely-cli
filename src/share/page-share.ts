import { watch, type FSWatcher } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { startGateway } from "./gateway.js";
import { ensureFrpc } from "./frpc.js";
import { accountShareControl, isShareInactive, type ShareControl } from "./control.js";
import { startFolderServer } from "./folder-server.js";
import {
  listPageShares, onPageSharesChanged, pageShareStatePath, recordPageShareError, removePageShare, savePageShare, type PageShare,
} from "./page-state.js";
import {
  httpShareLabel, inactiveShareMessage, probeLoopback, runShare, saveInactiveCliShare, spawnFrpcProcess,
  type ShareDeps, type ShareEnded, type ShareOptions,
} from "./run.js";

const POLL_MS = 10_000;
const MIB = 1024 * 1024;
/** A background preview link lasts 8 hours unless `--ttl` says otherwise (the relay caps it at 30 days). */
export const BACKGROUND_DEFAULT_TTL_HOURS = 8;

export interface BackgroundShareDeps {
  readonly control: () => Promise<ShareControl>;
  readonly probe: (port: number) => Promise<boolean>;
  /** Installs / restarts the background service so it picks the share up. */
  readonly installDaemon: () => Promise<void>;
  readonly write: (text: string) => void;
  /** Folder shares: validates the folder (and resolves its real path) exactly as the serving folder server will. */
  readonly validateFolder?: (root: string) => Promise<string>;
}

/**
 * `frely service share --type http --port <n> --background` and `--type folder <path> --background`: asks Frely for the share (the owner
 * approves in the browser; this waits), saves it, and hands it to the background service, which runs frpc (and, for a folder, the
 * read-only file server) outside the command sandbox and keeps it until the link expires. The command then exits with the link. An http
 * share is only ever 127.0.0.1:<port>; a folder share only the folder named here.
 */
export async function runBackgroundShare(options: ShareOptions, deps: BackgroundShareDeps): Promise<number> {
  const folder = options.folder !== undefined;
  let root: string | undefined;
  if (folder) {
    root = await (deps.validateFolder ?? validateFolderRoot)(options.folder!);
  } else if (!(await deps.probe(options.port))) {
    throw new Error(`Nothing is listening on 127.0.0.1:${options.port}. Start your service first.`);
  }
  const control = await deps.control();
  const created = await control.create(folder
    ? {
        ...(options.folderDays !== undefined ? { folderDays: options.folderDays } : { ttlSeconds: Math.round((options.ttlHours ?? BACKGROUND_DEFAULT_TTL_HOURS) * 3600) }),
        folderLabel: options.label ?? (basename(root!) || "folder"), folderPath: root!,
        ...(options.label !== undefined ? { label: options.label } : {}),
        ...(options.folderVisibility !== undefined ? { folderVisibility: options.folderVisibility } : {}),
      }
    : {
        ttlSeconds: Math.round((options.ttlHours ?? BACKGROUND_DEFAULT_TTL_HOURS) * 3600),
        label: httpShareLabel(options.port, options.label),
        ...(options.folderVisibility !== undefined ? { visibility: options.folderVisibility } : {}),
      });
  if (isShareInactive(created)) {
    const id = await saveInactiveCliShare(options, root, created);
    if (options.json) deps.write(`${JSON.stringify({ id, type: folder ? "folder" : "http", status: "inactive", reason: "session_limit", background: true })}\n`);
    else deps.write(`${inactiveShareMessage(created)}\n`);
    return 0;
  }
  const grant = created;
  const record: PageShare = {
    port: folder ? 0 : options.port, rewriteHost: options.rewriteHost === true, grant,
    kind: folder ? "folder" : "http",
    ...(root !== undefined ? { root } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
    origin: "cli",
    ...(options.folderVisibility !== undefined ? { visibility: options.folderVisibility } : {}),
    createdAt: new Date().toISOString(),
  };
  try {
    await savePageShare(record);
    await deps.installDaemon();
  } catch (error) {
    await control.revoke(grant.id).catch(() => undefined);
    await removePageShare(grant.id).catch(() => undefined);
    throw error;
  }
  const url = grant.folder?.url ?? grant.share?.url ?? grant.url;
  const expiresAt = grant.folder?.expiresAt ?? grant.share?.expiresAt ?? grant.expiresAt;
  const visibility = grant.folder?.visibility ?? grant.share?.visibility ?? options.folderVisibility ?? "self";
  if (options.json) {
    deps.write(`${JSON.stringify({ id: grant.id, type: record.kind, url, expiresAt, visibility, background: true, ...(options.label !== undefined ? { label: options.label } : {}), ...(folder ? { root } : { port: options.port }) })}\n`);
  } else {
    deps.write(`Sharing ${folder ? `folder ${root} (read only)` : `http://127.0.0.1:${options.port}`} (kept connected by the background service)\n  ${url}\n`);
    deps.write(`Visibility: ${visibility}${visibility === "link" ? "" : " (visitors sign in to Frely)"}. Expires ${expiresAt}. ${Math.floor(grant.remainingBytes / MIB)} MiB of relay left this week (UTC).\n`);
    deps.write(`It works only while ${folder ? "this computer is" : "the service on that port and this computer are"} online. Stop it with \`frely service stop ${grant.id}\`; run the command again after it expires.\n`);
  }
  return 0;
}

/** Starts the folder server once to apply its refusals (too broad, credentials, not a folder) and learn the real path, then closes it. */
async function validateFolderRoot(folder: string): Promise<string> {
  const server = await startFolderServer({ root: folder });
  try { return server.root; } finally { await server.close().catch(() => undefined); }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}

interface RunningShare { readonly abort: AbortController; readonly done: Promise<void>; readonly key: string }

function shareKey(share: PageShare): string {
  return JSON.stringify([share.kind ?? "http", share.port, share.root ?? "", share.rewriteHost, share.grant.expiresAt]);
}

/**
 * Runs inside the device daemon: every approved http/folder share that has not expired is connected once (a folder share starts its
 * read-only file server first, then frpc), and the set is reconciled whenever the state file changes, so deleting a record — a stop —
 * aborts its frpc and folder server at once instead of at the next poll.
 *
 * A transient tunnel failure (frpc login timeout, relay unreachable, a setup error) must not make an approved share vanish: the record
 * and its grant are kept, the reason is recorded as `lastError` (visible in `list`), and the share reconnects with backoff
 * (`retryMs`, doubling to `retryMaxMs`) until it connects, the record is stopped, the daemon shuts down, or the grant expires. Only a
 * terminal end reported by Frely (heartbeat expired/revoked/quota) removes the record; a daemon shutdown keeps records and grants, so
 * shares reconnect after a restart.
 */
export async function supervisePageShares(options: { signal: AbortSignal; log: (text: string) => void; pollMs?: number; retryMs?: number; retryMaxMs?: number; list?: () => Promise<PageShare[]>; deps?: Partial<ShareDeps> }): Promise<void> {
  const running = new Map<string, RunningShare>();
  /** A session that has ended terminally is never connected again, even if a list read before its record was removed still shows it. */
  const ended = new Set<string>();
  let reconciling: Promise<void> | undefined;
  let reconcileAgain = false;
  const retryMs = options.retryMs ?? 10_000;
  const retryMaxMs = Math.max(retryMs, options.retryMaxMs ?? 60_000);

  const start = (share: PageShare): void => {
    const id = share.grant.id;
    const abort = new AbortController();
    const onParent = () => abort.abort();
    options.signal.addEventListener("abort", onParent, { once: true });
    const kind = share.kind ?? "http";
    const done = (async (): Promise<void> => {
      let delay = retryMs;
      try {
        while (!abort.signal.aborted && !options.signal.aborted) {
          if (Date.parse(share.grant.expiresAt) <= Date.now()) {
            ended.add(id);
            await removePageShare(id).catch((error) => { options.log(`Page share ${share.grant.url}: could not remove its expired record: ${error instanceof Error ? error.message : String(error)}`); });
            return;
          }
          // The record may have been stopped after reconcile read it (or while the previous retry was being set up): never
          // connect a share whose record is gone, even if this loop was started from a stale snapshot.
          const listed = await (options.list ?? listPageShares)().catch(() => undefined);
          if (listed && !listed.some((candidate) => candidate.grant.id === id)) return;
          if (abort.signal.aborted || options.signal.aborted) return;
          let outcome: ShareEnded | undefined;
          let failure: string | undefined;
          try {
            const code = await runShare({
              port: share.port, rewriteHost: share.rewriteHost, json: true, grant: share.grant, keepGrantOnAbort: true,
              ...(kind === "folder" && share.root ? { folder: share.root } : {}),
              ...(share.label ? { label: share.label } : {}),
            }, {
              control: accountShareControl, ensureFrpc: () => ensureFrpc({ log: () => undefined }), startGateway, spawnFrpc: spawnFrpcProcess, probe: probeLoopback,
              write: (text) => options.log(`Page share ${share.grant.url}: ${text.trimEnd()}`), signal: abort.signal, ...options.deps,
              onEnded: (endedShare) => { outcome = endedShare; },
              onConnected: () => {
                delay = retryMs;
                void recordPageShareError(id, undefined).catch((error) => { options.log(`Page share ${share.grant.url}: could not clear its tunnel error: ${error instanceof Error ? error.message : String(error)}`); });
              },
            });
            options.log(`Page share ${share.grant.url} ended (${code}).`);
          } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
            options.log(`Page share ${share.grant.url}: ${failure}`);
          }
          if (options.signal.aborted) return; // daemon shutdown: keep the record and grant for the next start
          if (abort.signal.aborted) return; // stopped by deleting the record: the stop already revoked the grant
          const reason = outcome?.reason ?? "setup-error";
          if (reason === "stopped") return;
          if (reason === "expired" || reason === "revoked" || reason === "quota") {
            ended.add(id);
            await removePageShare(id).catch((error) => { options.log(`Page share ${share.grant.url}: could not remove its ended record: ${error instanceof Error ? error.message : String(error)}`); });
            return;
          }
          // Transient (frpc-exit / unreachable / setup-error): keep the record and grant, leave the reason where `list` can see it,
          // and reconnect after a backoff instead of silently dropping an approved share.
          const message = outcome?.message ?? failure ?? "The share tunnel could not connect.";
          await recordPageShareError(id, message).catch((error) => { options.log(`Page share ${share.grant.url}: could not record its tunnel error: ${error instanceof Error ? error.message : String(error)}`); });
          if (abort.signal.aborted || options.signal.aborted) return;
          // The record may have been stopped while the failure was being recorded, before reconcile aborted us.
          const current = await (options.list ?? listPageShares)().catch(() => undefined);
          if (current && !current.some((candidate) => candidate.grant.id === id)) return;
          const untilExpiry = Date.parse(share.grant.expiresAt) - Date.now();
          if (untilExpiry <= 0) continue; // the loop head removes the expired record
          options.log(`Page share ${share.grant.url}: reconnecting in ${Math.round(Math.min(delay, untilExpiry) / 1000)}s (${message})`);
          await abortableSleep(Math.min(delay, untilExpiry), abort.signal);
          delay = Math.min(delay * 2, retryMaxMs);
        }
      } finally {
        options.signal.removeEventListener("abort", onParent);
        running.delete(id);
      }
    })();
    running.set(id, { abort, done, key: shareKey(share) });
  };

  const reconcile = async (): Promise<void> => {
    const wanted = await (options.list ?? listPageShares)().catch(() => []);
    const wantedById = new Map(wanted.map((share) => [share.grant.id, share]));
    for (const [id, entry] of [...running]) {
      const current = wantedById.get(id);
      if (!current || shareKey(current) !== entry.key) {
        entry.abort.abort();
        await entry.done;
      }
    }
    if (options.signal.aborted) return;
    for (const share of wanted) {
      if (running.has(share.grant.id) || ended.has(share.grant.id)) continue;
      start(share);
    }
  };
  const scheduleReconcile = (): void => {
    if (reconciling) { reconcileAgain = true; return; }
    reconciling = (async () => {
      do { reconcileAgain = false; await reconcile(); } while (reconcileAgain && !options.signal.aborted);
    })().catch((error) => options.log(`Page shares: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { reconciling = undefined; });
  };

  const offChanged = onPageSharesChanged(scheduleReconcile);
  let watcher: FSWatcher | undefined;
  try {
    const dir = dirname(pageShareStatePath());
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    watcher = watch(dir, (_event, filename) => { if (!filename || String(filename).startsWith("page-shares.json")) scheduleReconcile(); });
    watcher.on("error", () => undefined);
  } catch { /* the poll below still reconciles */ }
  try {
    while (!options.signal.aborted) {
      scheduleReconcile();
      await reconciling;
      await abortableSleep(options.pollMs ?? POLL_MS, options.signal);
    }
  } finally {
    offChanged();
    watcher?.close();
    for (const entry of running.values()) entry.abort.abort();
    await Promise.all([...running.values()].map((entry) => entry.done));
  }
}
