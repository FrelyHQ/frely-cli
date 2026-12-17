import { startGateway } from "./gateway.js";
import { ensureFrpc } from "./frpc.js";
import { accountShareControl, type ShareControl } from "./control.js";
import { listPageShares, removePageShare, savePageShare, type PageShare } from "./page-state.js";
import { probeLoopback, runShare, spawnFrpcProcess, type ShareDeps, type ShareOptions } from "./run.js";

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
}

/**
 * `frely service share --type http --port <n> --background`: asks Frely for the share (the owner approves in the browser; this waits), saves it, and hands
 * it to the background service, which runs frpc outside the command sandbox and keeps it until the link expires. The command then exits with the link.
 * Only 127.0.0.1:<port> can ever be shared this way.
 */
export async function runBackgroundShare(options: ShareOptions, deps: BackgroundShareDeps): Promise<number> {
  if (!(await deps.probe(options.port))) throw new Error(`Nothing is listening on 127.0.0.1:${options.port}. Start your service first.`);
  const control = await deps.control();
  const grant = await control.create({
    ttlSeconds: Math.round((options.ttlHours ?? BACKGROUND_DEFAULT_TTL_HOURS) * 3600),
    ...(options.folderVisibility !== undefined ? { visibility: options.folderVisibility } : {}),
  });
  try {
    await savePageShare({ port: options.port, rewriteHost: options.rewriteHost === true, grant });
    await deps.installDaemon();
  } catch (error) {
    await control.revoke(grant.id).catch(() => undefined);
    await removePageShare(grant.id).catch(() => undefined);
    throw error;
  }
  const visibility = grant.share?.visibility ?? "self";
  if (options.json) deps.write(`${JSON.stringify({ id: grant.id, url: grant.url, expiresAt: grant.expiresAt, visibility, background: true })}\n`);
  else {
    deps.write(`Sharing http://127.0.0.1:${options.port} (kept connected by the background service)\n  ${grant.url}\n`);
    deps.write(`Visibility: ${visibility}${visibility === "link" ? "" : " (visitors sign in to Frely)"}. Expires ${grant.expiresAt}. ${Math.floor(grant.remainingBytes / MIB)} MiB of relay left this week (UTC).\n`);
    deps.write("It works only while the service on that port and this computer are online. Run the command again after it expires.\n");
  }
  return 0;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Runs inside the device daemon: every approved page share that has not expired is connected once; when it ends (expiry, revoke, allowance) its record is removed. */
export async function supervisePageShares(options: { signal: AbortSignal; log: (text: string) => void; pollMs?: number; list?: () => Promise<PageShare[]>; deps?: Partial<ShareDeps> }): Promise<void> {
  const running = new Map<string, Promise<void>>();
  /** A session that has ended is never connected again, even if a list read before its record was removed still shows it. */
  const ended = new Set<string>();
  while (!options.signal.aborted) {
    const shares = await (options.list ?? listPageShares)().catch(() => []);
    for (const share of shares) {
      const id = share.grant.id;
      if (running.has(id) || ended.has(id)) continue;
      const run = runShare({ port: share.port, rewriteHost: share.rewriteHost, json: true, grant: share.grant }, {
        control: accountShareControl, ensureFrpc: () => ensureFrpc({ log: () => undefined }), startGateway, spawnFrpc: spawnFrpcProcess, probe: probeLoopback,
        write: (text) => options.log(`Page share ${share.grant.url}: ${text.trimEnd()}`), signal: options.signal, ...options.deps,
      }).then((code) => { options.log(`Page share ${share.grant.url} ended (${code}).`); }, (error) => { options.log(`Page share ${share.grant.url}: ${error instanceof Error ? error.message : String(error)}`); })
        .finally(async () => { ended.add(id); await removePageShare(id).catch(() => undefined); running.delete(id); });
      running.set(id, run);
    }
    await abortableSleep(options.pollMs ?? POLL_MS, options.signal);
  }
  await Promise.all([...running.values()]);
}
