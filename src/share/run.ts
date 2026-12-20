import { spawn } from "node:child_process";
import { connect } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { frpcConfigToml, type ShareGrant } from "./frpc-config.js";
import { ensureFrpc } from "./frpc.js";
import { startGateway } from "./gateway.js";
import { startFolderServer, type FolderServer } from "./folder-server.js";
import { accountShareControl, FOLDER_VISIBILITIES, isShareInactive, type FolderVisibility, type ShareControl, type ShareInactive } from "./control.js";
import { reservePendingPageShare, type PendingPageShare } from "./page-state.js";
import { randomBytes } from "node:crypto";

export const FOLDER_DEFAULT_TTL_HOURS = 8;

export interface ShareOptions {
  readonly port: number;
  /** `--type folder`: a read-only server over this folder is started on loopback and `port` is ignored. */
  readonly folder?: string;
  /** Lifetime of the link in hours; the relay caps it at 30 days. */
  readonly ttlHours?: number;
  /** A folder link that lasts 2 to 30 days (`--ttl 2d`..`30d`); `ttlHours` is then unused. */
  readonly folderDays?: number;
  /** Who may open a shared folder (`--visibility self|team|link`); only the owner when absent. */
  readonly folderVisibility?: FolderVisibility;
  readonly rewriteHost?: boolean;
  /** `--label <text>`: shown on the approval page and in share lists. */
  readonly label?: string;
  readonly json?: boolean;
  /** `--background` (web page share): the owner's approval is obtained here, then the background service keeps the share connected; see `page-share.ts`. */
  readonly background?: boolean;
  /** A session already opened (and approved) by `frely service share --background`; `runShare` then uses it instead of asking Frely for one. */
  readonly grant?: ShareGrant;
  /** The daemon supervising an approved share: `runShare` never revokes the grant — not on abort (daemon restart, or the record was
   * stopped and revoked elsewhere), and not when the tunnel fails transiently (frpc login timeout, relay unreachable), so the supervisor
   * can reconnect the same approved share instead of the share vanishing. The supervisor/stop path owns the grant's lifecycle.
   * Foreground shares revoke on Ctrl+C and on failure as before. */
  readonly keepGrantOnAbort?: boolean;
}

/**
 * Why a share ended. `expired`/`revoked`/`quota` are terminal: Frely has ended the session, so a supervised record is removed.
 * `unreachable`/`frpc-exit`/`setup-error` are transient: the grant may still be live, so a supervised share keeps its record and
 * grant and retries with backoff. `stopped` is the caller's abort.
 */
export type ShareEndReason = "stopped" | "expired" | "revoked" | "quota" | "unreachable" | "frpc-exit" | "setup-error";
export interface ShareEnded {
  readonly reason: ShareEndReason;
  /** The same words shown to a foreground user (or the thrown error's message). */
  readonly message: string;
}

/** `stderr` is frpc's own log tail (stdout and stderr together): frpc logs to stdout, so the reason for an exit is there. `onOutput` hands over each chunk of it. */
export interface FrpcProcess { readonly done: Promise<{ code: number | null; stderr: string }>; kill(): void; readonly onOutput?: (listener: (text: string) => void) => void }

const STRIP_ANSI = /\u001b\[[0-9;]*m/gu;
export const TUNNEL_READY_MS = 20_000;

/** The last lines of frpc's log, without colour codes, for a message to the person. */
function lastLines(text: string, count = 3): string {
  return text.replace(STRIP_ANSI, "").trim().split("\n").filter((line) => line.trim()).slice(-count).join(" | ");
}

function sandboxHint(tail: string, env: NodeJS.ProcessEnv): string {
  return env.SANDBOX_RUNTIME === "1" && /dial|connect|timeout|proxy|refused|i\/o/iu.test(tail) ? " This command runs in the Frely sandbox, which only lets the relay connection through its own proxy; if the proxy refused it, the sandbox network policy blocks the relay address." : "";
}

/** Describes how frpc ended, with the real reason from its log; a sandboxed run that cannot reach the relay says so. */
export function describeFrpcExit(code: number | null, log: string, env: NodeJS.ProcessEnv = process.env): string {
  const tail = lastLines(log);
  return `frpc exited${code === null ? "" : ` with code ${code}`}${tail ? `: ${tail}` : " without a message."}${sandboxHint(tail, env)}`;
}

/**
 * Waits until frpc has logged in and registered its proxy, so a link is only announced once it can work. Resolves with the reason when frpc
 * exits or reports an error first, or when it is still not up after `timeoutMs`. A process that cannot report its output counts as up.
 */
export async function waitForTunnel(frpc: FrpcProcess, timeoutMs: number = TUNNEL_READY_MS, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!frpc.onOutput) return { ok: true };
  return new Promise((resolve) => {
    let log = "", settled = false;
    const finish = (result: { ok: true } | { ok: false; reason: string }) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => finish({ ok: false, reason: `frpc did not connect to the relay within ${Math.round(timeoutMs / 1000)} seconds${log.trim() ? `: ${lastLines(log)}` : "."}` }), timeoutMs);
    frpc.onOutput!((text) => {
      log += text;
      const clean = log.replace(STRIP_ANSI, "");
      if (/start proxy success/u.test(clean)) finish({ ok: true });
      else if (/\bstart error\b|login to the server failed/u.test(clean)) finish({ ok: false, reason: `frpc could not set up the share: ${lastLines(log, 2)}${sandboxHint(lastLines(log), env)}` });
    });
    void frpc.done.then(({ code, stderr }) => finish({ ok: false, reason: describeFrpcExit(code, stderr || log, env) }));
  });
}

export interface ShareDeps {
  readonly control: () => Promise<ShareControl>;
  readonly ensureFrpc: () => Promise<string>;
  readonly startGateway: typeof startGateway;
  readonly startFolderServer?: typeof startFolderServer;
  readonly spawnFrpc: (binary: string, configPath: string) => FrpcProcess;
  readonly probe: (port: number) => Promise<boolean>;
  readonly write: (text: string) => void;
  readonly signal: AbortSignal;
  readonly heartbeatMs?: number;
  /** How long the config file (it holds the session token) stays on disk after frpc started. */
  readonly configLifetimeMs?: number;
  /** How long to wait for frpc to reach the relay before the share fails instead of printing a link. */
  readonly readyMs?: number;
  /** Told once how the share ended (see `ShareEndReason`), including when `runShare` then throws. Foreground behaviour is unchanged. */
  readonly onEnded?: (ended: ShareEnded) => void;
  /** Told once frpc has registered its proxy and the link can work, so a supervisor can clear a recorded tunnel error. */
  readonly onConnected?: () => void;
}

const VISIBILITY_ERROR = "--visibility must be self (only you), team (your Teams) or link (anyone, no sign-in; works only if the platform allows public shares).";
const HEARTBEAT_MS = 30_000;
const HEARTBEAT_FAILURES = 3;
const MIB = 1024 * 1024;

/** A share label from `--label`: 1 to 60 characters, no control characters. */
export function parseShareLabel(value: string | undefined): string {
  const label = (value ?? "").trim();
  if (label.length < 1 || label.length > 60 || /[\u0000-\u001f\u007f]/u.test(label)) throw new Error("--label must be 1 to 60 characters.");
  return label;
}

/** `frely service share --type folder <path> [--ttl 8h|24h|2d..30d]`: the arguments after the type words. */
export function parseFolderShareArguments(args: readonly string[]): ShareOptions {
  let folder: string | undefined, ttlHours = FOLDER_DEFAULT_TTL_HOURS, folderDays: number | undefined, folderVisibility: FolderVisibility | undefined, label: string | undefined, json = false, background = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--ttl" || arg.startsWith("--ttl=")) {
      const value = (arg === "--ttl" ? args[++i] : arg.slice("--ttl=".length)) ?? "";
      const match = /^(\d+(?:\.\d+)?)(h|d)?$/u.exec(value);
      ttlHours = match ? Number(match[1]) * (match[2] === "d" ? 24 : 1) : NaN;
      folderDays = undefined;
      if (Number.isFinite(ttlHours) && match?.[2] === "d" && Number.isInteger(Number(match[1])) && Number(match[1]) >= 2 && Number(match[1]) <= 30) folderDays = Number(match[1]);
      else if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 24) throw new Error("--ttl must be 8h, 24h, or 2d to 30d.");
    } else if (arg === "--visibility" || arg.startsWith("--visibility=")) {
      const value = (arg === "--visibility" ? args[++i] : arg.slice("--visibility=".length)) ?? "";
      const found = FOLDER_VISIBILITIES.find((candidate) => candidate === value);
      if (!found) throw new Error(VISIBILITY_ERROR);
      folderVisibility = found;
    } else if (arg === "--label" || arg.startsWith("--label=")) {
      label = parseShareLabel(arg === "--label" ? args[++i] : arg.slice("--label=".length));
    } else if (arg === "--background") background = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}.\n${folderShareUsage()}`);
    else if (folder === undefined) folder = arg;
    else throw new Error(`Usage: ${folderShareUsage()}`);
  }
  if (folder === undefined) throw new Error(`Usage: ${folderShareUsage()}`);
  return { port: 0, folder, ttlHours, ...(folderDays !== undefined ? { folderDays } : {}), ...(folderVisibility !== undefined ? { folderVisibility } : {}), ...(label !== undefined ? { label } : {}), ...(background ? { background } : {}), json };
}

export function folderShareUsage(): string {
  return "frely service share --type folder <path> [--ttl 8h|24h|2d..30d] [--visibility self|team|link] [--label <text>] [--background] [--json]";
}

export function parseShareArguments(args: readonly string[]): ShareOptions {
  let port: number | undefined, ttlHours: number | undefined, folderVisibility: FolderVisibility | undefined, label: string | undefined;
  let rewriteHost = false, json = false, background = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--ttl" || arg.startsWith("--ttl=")) {
      const value = arg === "--ttl" ? args[++i] : arg.slice("--ttl=".length);
      ttlHours = parseHttpTtlHours(value ?? "");
    } else if (arg === "--visibility" || arg.startsWith("--visibility=")) {
      const value = (arg === "--visibility" ? args[++i] : arg.slice("--visibility=".length)) ?? "";
      const found = FOLDER_VISIBILITIES.find((candidate) => candidate === value);
      if (!found) throw new Error(VISIBILITY_ERROR);
      folderVisibility = found;
    } else if (arg === "--label" || arg.startsWith("--label=")) {
      label = parseShareLabel(arg === "--label" ? args[++i] : arg.slice("--label=".length));
    } else if (arg === "--rewrite-host") rewriteHost = true;
    else if (arg === "--background") background = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}.\n${shareUsage()}`);
    else if (port === undefined) {
      port = Number(arg);
      if (!/^\d+$/u.test(arg) || port < 1 || port > 65535) throw new Error(`Usage: ${shareUsage()}`);
    } else throw new Error(`Usage: ${shareUsage()}`);
  }
  if (port === undefined) throw new Error(`Usage: ${shareUsage()}`);
  return { port, ...(ttlHours !== undefined ? { ttlHours } : {}), ...(folderVisibility !== undefined ? { folderVisibility } : {}), ...(label !== undefined ? { label } : {}), rewriteHost, json, ...(background ? { background } : {}) };
}

/** A web page share's `--ttl`: hours (`2`, `0.5`, `8h`) or days (`7d`), at most 30 days like a folder share. */
export function parseHttpTtlHours(value: string): number {
  const match = /^(\d+(?:\.\d+)?)([hd]?)$/u.exec(value);
  const hours = match ? Number(match[1]) * (match[2] === "d" ? 24 : 1) : NaN;
  if (!Number.isFinite(hours) || hours < 0.02 || hours > 30 * 24) throw new Error("--ttl must be hours (for example 2 or 8h) or days (for example 7d), at most 30 days.");
  return hours;
}

export function shareUsage(): string {
  return "frely service share --type http --port <n> [--ttl <hours>|<days>d] [--visibility self|team|link] [--label <text>] [--rewrite-host] [--background] [--json]\n       frely service share --type http --port <n> --browser-approval [--ttl <hours>] [--json]";
}

/**
 * The label an http share carries to the approval page: built by the daemon/CLI around the exact loopback target, so the owner always
 * sees which port they are approving; a caller-chosen label only ever appears as a suffix.
 */
export function httpShareLabel(port: number, label?: string): string {
  return label ? `127.0.0.1:${port} — ${label}` : `127.0.0.1:${port}`;
}

/**
 * The owner approved, but the relay session limit was full: save the share inactive (the sharing list can activate it once a
 * session is freed, with no new approval) and say so. Returns the inactive record's id.
 */
export async function saveInactiveCliShare(options: ShareOptions, root: string | undefined, inactive: ShareInactive): Promise<string> {
  const folder = options.folder !== undefined;
  const visibility = options.folderVisibility ?? "self";
  const ttlHours = inactive.ttlSeconds !== undefined ? inactive.ttlSeconds / 3600 : options.ttlHours;
  const now = new Date().toISOString();
  const pending: PendingPageShare = {
    id: `pend_${randomBytes(12).toString("hex")}`, kind: folder ? "folder" : "http",
    ...(folder ? { root: root! } : { port: options.port }),
    ...(options.label ? { label: options.label } : {}), origin: "cli", visibility,
    ...(ttlHours !== undefined ? { ttlHours } : {}),
    ...(inactive.ttlSeconds === undefined && options.folderDays !== undefined ? { folderDays: options.folderDays } : {}),
    ...(options.rewriteHost ? { rewriteHost: true } : {}),
    dedupKey: folder
      ? JSON.stringify(["folder", root, visibility, ttlHours ?? null, inactive.ttlSeconds === undefined ? options.folderDays ?? null : null, options.label ?? ""])
      : JSON.stringify(["http", options.port, visibility, ttlHours ?? 8, options.rewriteHost === true, options.label ?? ""]),
    status: "inactive", inactiveReason: "session_limit",
    error: inactive.message ?? "The relay session limit is full; this share is saved inactive.",
    createdAt: now, updatedAt: now,
  };
  const reserved = await reservePendingPageShare(pending);
  return reserved.outcome === "existing-active" ? reserved.share.grant.id : reserved.outcome === "limit" ? pending.id : reserved.pending.id;
}

export function inactiveShareMessage(inactive: ShareInactive): string {
  const count = inactive.activeSessions !== undefined && inactive.limit !== undefined ? ` (${inactive.activeSessions}/${inactive.limit} relay sessions in use)` : "";
  return `Approved, but the relay session limit is full${count}, so this share is saved inactive and nothing is live yet. Stop an active share, then activate this one from the sharing list on the Frely web page (My Devices, this computer, Sharing); no new approval is needed.`;
}

/** Shares http://127.0.0.1:<port> through Frely's relay until Ctrl+C, the link expires, the allowance is used up or Frely revokes it. Returns the exit code. */
export async function runShare(options: ShareOptions, deps: ShareDeps): Promise<number> {
  const say = (text: string) => { if (!options.json) deps.write(text); };
  let endedNotified = false;
  const notifyEnded = (reason: ShareEndReason, message: string): void => {
    if (endedNotified) return;
    endedNotified = true;
    try { deps.onEnded?.({ reason, message }); } catch { /* a listener never breaks the share */ }
  };
  let folderServer: FolderServer | undefined;
  let port = options.port;
  try {
    if (options.folder !== undefined) {
      folderServer = await (deps.startFolderServer ?? startFolderServer)({ root: options.folder });
      port = folderServer.port;
    } else if (options.grant === undefined && !(await deps.probe(options.port))) throw new Error(`Nothing is listening on 127.0.0.1:${options.port}. Start your service first.`);
  } catch (error) {
    await folderServer?.close().catch(() => undefined);
    notifyEnded("setup-error", error instanceof Error ? error.message : String(error));
    throw error;
  }
  let control: ShareControl, grant: ShareGrant, binary: string;
  try {
    binary = await deps.ensureFrpc();
    control = await deps.control();
    const created = options.grant ?? await control.create({ ...(options.folderDays !== undefined ? { folderDays: options.folderDays } : options.ttlHours !== undefined ? { ttlSeconds: Math.round(options.ttlHours * 3600) } : {}), ...(options.folder !== undefined ? { folderLabel: options.label ?? (basename(folderServer!.root) || "folder"), folderPath: folderServer!.root, ...(options.label !== undefined ? { label: options.label } : {}) } : options.label !== undefined ? { label: httpShareLabel(options.port, options.label) } : {}), ...(options.folderVisibility !== undefined ? (options.folder !== undefined ? { folderVisibility: options.folderVisibility } : { visibility: options.folderVisibility }) : {}) });
    if (isShareInactive(created)) {
      const id = await saveInactiveCliShare(options, folderServer?.root, created);
      await folderServer?.close().catch(() => undefined);
      if (options.json) deps.write(`${JSON.stringify({ id, status: "inactive", reason: "session_limit", ...(created.limit !== undefined ? { limit: created.limit } : {}), ...(created.activeSessions !== undefined ? { activeSessions: created.activeSessions } : {}) })}\n`);
      else deps.write(`${inactiveShareMessage(created)}\n`);
      return 0;
    }
    grant = created;
  } catch (error) {
    await folderServer?.close().catch(() => undefined);
    notifyEnded("setup-error", error instanceof Error ? error.message : String(error));
    throw error;
  }
  interface Tunnel { grant: ShareGrant; gateway: Awaited<ReturnType<typeof startGateway>>; frpc: FrpcProcess; directory: string; configTimer: ReturnType<typeof setTimeout> }
  let current: Tunnel | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
  const openTunnel = async (g: ShareGrant): Promise<Tunnel> => {
    // A stop can land while the tunnel is still being set up (gateway, temp dir, config file are all async, and slow on a busy
    // runner): check the signal again right before spawning, with no await in between, so frpc is never started after a stop.
    if (deps.signal.aborted) throw new Error("Stopped.");
    const gateway = await deps.startGateway({ host: new URL(g.url).hostname, targetPort: port, ...(options.rewriteHost ? { rewriteHost: true } : {}) });
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "frely-share-"));
      await chmod(directory, 0o700).catch(() => undefined);
      const configPath = join(directory, "frpc.toml");
      await writeFile(configPath, frpcConfigToml(g, gateway.port), { mode: 0o600 });
      if (deps.signal.aborted) throw new Error("Stopped.");
      const frpc = deps.spawnFrpc(binary, configPath);
      const configTimer = setTimeout(() => { void rm(configPath, { force: true }).catch(() => undefined); }, deps.configLifetimeMs ?? 3000);
      return { grant: g, gateway, frpc, directory, configTimer };
    } catch (error) {
      await gateway.close().catch(() => undefined);
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };
  const closeTunnel = async (t: Tunnel | undefined): Promise<void> => {
    if (!t) return;
    clearTimeout(t.configTimer);
    t.frpc.kill();
    await t.gateway.close().catch(() => undefined);
    await rm(t.directory, { recursive: true, force: true }).catch(() => undefined);
    if (!options.keepGrantOnAbort) await control.revoke(t.grant.id).catch(() => undefined);
  };
  try {
    try {
      current = await openTunnel(grant);
    } catch (error) {
      if (deps.signal.aborted) { notifyEnded("stopped", "Stopped."); return 0; }
      notifyEnded("setup-error", error instanceof Error ? error.message : String(error));
      throw error;
    }
    const up = await Promise.race([waitForTunnel(current.frpc, deps.readyMs), new Promise<{ ok: true }>((resolve) => { if (deps.signal.aborted) resolve({ ok: true }); else deps.signal.addEventListener("abort", () => resolve({ ok: true }), { once: true }); })]);
    if (!up.ok) {
      // frpc never registered its proxy (login timeout, refused registration, early exit): transient for a supervised share.
      notifyEnded("frpc-exit", up.reason);
      throw new Error(up.reason);
    }
    if (deps.signal.aborted) { notifyEnded("stopped", "Stopped."); return 0; }
    try { deps.onConnected?.(); } catch { /* a listener never breaks the share */ }
    announce(grant, options, deps.write);
    const stopped = new Promise<ShareEnded>((resolve) => {
      let failures = 0;
      const stop = (reason: ShareEndReason, message: string) => resolve({ reason, message });
      deps.signal.addEventListener("abort", () => stop("stopped", "Stopped."), { once: true });
      const watch = (t: Tunnel) => { void t.frpc.done.then(({ code, stderr }) => { if (t === current) stop("frpc-exit", describeFrpcExit(code, stderr)); }); };
      expiry = setTimeout(() => stop("expired", "The link expired."), Math.max(0, Date.parse(current!.grant.expiresAt) - Date.now()));
      watch(current!);
      heartbeat = setInterval(() => {
        const id = current!.grant.id;
        void control.heartbeat(id).then((status) => {
          failures = 0;
          if (!status.active && current!.grant.id === id) stop(classifyHeartbeat(status.reason), describe(status.reason));
        }, () => { failures += 1; if (failures >= HEARTBEAT_FAILURES) stop("unreachable", "Frely could not be reached."); });
      }, deps.heartbeatMs ?? HEARTBEAT_MS);
    });
    const ended = await stopped;
    notifyEnded(ended.reason, ended.message);
    say(`\n${ended.message}\n`);
    return ended.reason === "stopped" ? 0 : 1;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (expiry) clearTimeout(expiry);
    await closeTunnel(current);
    await folderServer?.close().catch(() => undefined);
    if (!current && !options.keepGrantOnAbort) await control.revoke(grant.id).catch(() => undefined);
  }
}

/** A heartbeat saying the session is no longer active is terminal; only its wording differs. */
function classifyHeartbeat(reason: string | undefined): ShareEndReason {
  if (reason === "quota_exhausted") return "quota";
  if (reason === "expired") return "expired";
  return "revoked";
}

function describe(reason: string | undefined): string {
  if (reason === "quota_exhausted") return "This week's relay allowance is used up; it renews on Monday (UTC).";
  if (reason === "expired") return "The link expired.";
  return `Frely ended this share (${reason ?? "revoked"}).`;
}

function announce(grant: ShareGrant, options: ShareOptions, write: (text: string) => void): void {
  if (options.json) { write(`${JSON.stringify({ id: grant.id, url: grant.folder?.url ?? grant.share?.url ?? grant.url, expiresAt: grant.folder?.expiresAt ?? grant.share?.expiresAt ?? grant.expiresAt, bandwidthBytesPerSecond: grant.bandwidthBytesPerSecond, remainingBytes: grant.remainingBytes })}\n`); return; }
  write(`Sharing ${options.folder !== undefined ? `folder ${options.folder} (read only)` : `http://127.0.0.1:${options.port}`}\n  ${grant.folder?.url ?? grant.share?.url ?? grant.url}\n`);
  write(`Up to ${(grant.bandwidthBytesPerSecond / MIB).toFixed(1)} MiB/s; ${Math.floor(grant.remainingBytes / MIB)} MiB of relay left this week (UTC). Expires ${grant.folder?.expiresAt ?? grant.share?.expiresAt ?? grant.expiresAt}.\n`);
  const who: Record<string, string> = { self: "Only you", team: "Members of your Teams", users: "The users named for it", link: "Anyone who has the address" };
  const visibility = grant.folder?.visibility ?? grant.share?.visibility ?? "self";
  write(`${who[visibility] ?? who.self} can open it${visibility === "link" ? "" : ", after signing in to Frely"}, and only while this command keeps running and the computer is online. Press Ctrl+C to stop.\n`);
}

export function probeLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(2000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Whether something accepts connections at `target` (this computer, or the address the owner confirmed). */
export function probeTcp(target: { host: string; port: number }): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: target.host, port: target.port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(3000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export function spawnFrpcProcess(binary: string, configPath: string): FrpcProcess {
  const child = spawn(binary, ["-c", configPath], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  const listeners: Array<(text: string) => void> = [];
  const take = (chunk: Buffer) => { const text = chunk.toString("utf8"); stderr = (stderr + text).slice(-4000); for (const listener of listeners) listener(text); };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, stderr: error.message }));
    child.once("exit", (code) => resolve({ code, stderr }));
  });
  return { done, kill: () => { child.kill(); }, onOutput: (listener) => { listeners.push(listener); if (stderr) listener(stderr); } };
}

export async function runShareCommand(args: readonly string[], io: { write: (text: string) => void; interactive: boolean }, kind: "http" | "folder" = "http"): Promise<number> {
  const options = kind === "folder" ? parseFolderShareArguments(args) : parseShareArguments(args);
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await runShare(options, {
      control: accountShareControl,
      ensureFrpc: () => ensureFrpc({ log: io.write }),
      startGateway, spawnFrpc: spawnFrpcProcess, probe: probeLoopback,
      write: io.write, signal: controller.signal,
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
