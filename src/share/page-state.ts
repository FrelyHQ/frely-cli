import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { FolderVisibility } from "./control.js";
import { parseShareGrant, type ShareGrant } from "./frpc-config.js";
import { isShareOrigin, type ShareOrigin } from "./origin.js";

/**
 * A web-page or folder share the owner approved and the background service keeps connected (`frely service share --type http|folder
 * --background`, or an agent's `port_share` once the owner approved it). The session grant holds the frps token, so the file is private
 * (0600) and a record is dropped as soon as its link has expired. An http share is local-only and always 127.0.0.1:<port>; a folder share
 * names the absolute folder the daemon serves read-only. Records written by older versions (no `kind`) are http shares from the CLI.
 *
 * The same file holds pending shares: a share whose owner approval is still outstanding — an agent-started http/folder link, an
 * agent-proposed MCP/A2A registration (loopback target in `host`/`protocol`/`port`), or an owner-started http/folder link from the web page.
 * The approval code and the share's parameters are saved before the link is handed back, so a daemon restart resumes the wait instead of
 * losing the share. Denied, expired and failed pendings stay listed for a day so the caller can see the outcome; a cancelled one is a
 * tombstone that tells a late-arriving grant or registration to undo itself instead of going live.
 */
export interface PageShare {
  readonly port: number;
  readonly rewriteHost: boolean;
  readonly grant: ShareGrant;
  readonly kind?: "http" | "folder";
  /** Folder shares: the absolute folder served read-only. */
  readonly root?: string;
  readonly label?: string;
  readonly origin?: ShareOrigin;
  readonly visibility?: FolderVisibility;
  /** Same target and parameters as a pending share: a repeated share returns this one instead of asking again. */
  readonly dedupKey?: string;
  readonly createdAt?: string;
  /** Why the tunnel is not currently connected (frpc login timeout, relay unreachable, ...), recorded by the supervisor on a
   * transient failure and cleared once frpc registers again, so `list` shows the reason instead of the share silently vanishing. */
  readonly lastError?: string;
  readonly lastErrorAt?: string;
}

export type PendingShareStatus = "pending_approval" | "inactive" | "denied" | "expired" | "failed" | "cancelled";
/** Why an approved share is inactive instead of live: the relay session limit was full when the owner approved it. */
export type InactiveReason = "session_limit";

export interface PendingPageShare {
  readonly id: string;
  readonly kind: "http" | "folder" | "mcp" | "a2a";
  readonly port?: number;
  /** MCP/A2A pendings: the exact loopback target the owner is asked to approve (`protocol://host:port`). */
  readonly host?: string;
  readonly protocol?: "http" | "https";
  readonly root?: string;
  readonly label?: string;
  readonly origin: ShareOrigin;
  readonly visibility: FolderVisibility;
  readonly ttlHours?: number;
  readonly folderDays?: number;
  readonly rewriteHost?: boolean;
  readonly dedupKey: string;
  readonly status: PendingShareStatus;
  /** Set on an `inactive` share: it was approved, but could not go live yet; activating it needs no new approval. */
  readonly inactiveReason?: InactiveReason;
  readonly approvalCode?: string;
  readonly approvalUrl?: string;
  readonly approvalExpiresAt?: string;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface State { version: 1; shares: PageShare[]; pending: PendingPageShare[] }

/** How many shares may wait for the owner's approval at once, across every kind. */
export const MAX_PENDING_PAGE_SHARES = 8;
const TERMINAL_RETENTION_MS = 24 * 3600_000;

export function pageShareStatePath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely", "page-shares.json");
}

/** In-process listeners (the daemon's supervisor) told the moment a record changes, so a stop aborts frpc at once instead of at the next poll. */
const listeners = new Set<() => void>();
export function onPageSharesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notifyChanged(): void {
  for (const listener of listeners) { try { listener(); } catch { /* a listener never breaks a write */ } }
}

/** Writes in this process are serialized: the hub, the supervisor and a stop must not clobber each other's read-modify-write. */
let writeQueue: Promise<unknown> = Promise.resolve();
function mutate<T>(work: (state: State) => { state: State; result: T; write: boolean }): Promise<T> {
  const run = writeQueue.then(async () => {
    const current = await readState();
    const { state, result, write } = work(current);
    if (write) await writeState(prune(state));
    return result;
  });
  writeQueue = run.then(() => undefined, () => undefined);
  return run;
}

function prune(state: State): State {
  const now = Date.now();
  const kept = state.pending.filter((pending) => pending.status === "pending_approval" || pending.status === "inactive" || now - Date.parse(pending.updatedAt) < TERMINAL_RETENTION_MS);
  // Inactive shares wait until the owner activates or removes them, but only the newest few are kept, so they cannot pile up.
  const inactive = kept.filter((pending) => pending.status === "inactive").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_PENDING_PAGE_SHARES);
  const keepInactive = new Set(inactive.map((pending) => pending.id));
  return {
    version: 1,
    shares: state.shares.filter((share) => Date.parse(share.grant.expiresAt) > now),
    pending: kept.filter((pending) => pending.status !== "inactive" || keepInactive.has(pending.id)),
  };
}

export async function listPageShares(now: number = Date.now()): Promise<PageShare[]> {
  return (await readState()).shares.filter((share) => Date.parse(share.grant.expiresAt) > now);
}

export async function listPendingPageShares(): Promise<PendingPageShare[]> {
  return [...(await readState()).pending];
}

export async function savePageShare(share: PageShare): Promise<void> {
  await mutate((state) => ({
    state: { version: 1, pending: state.pending, shares: [...state.shares.filter((candidate) => candidate.grant.id !== share.grant.id), share] },
    result: undefined, write: true,
  }));
}

export async function removePageShare(sessionId: string): Promise<boolean> {
  return mutate((state) => {
    const shares = state.shares.filter((share) => share.grant.id !== sessionId);
    return { state: { version: 1, shares, pending: state.pending }, result: shares.length !== state.shares.length, write: shares.length !== state.shares.length };
  });
}

/**
 * Records (or, with `undefined`, clears) a supervised share's tunnel error in one read-modify-write. A record that is gone — stopped
 * while the failure was being handled — is never resurrected. False when there was nothing to change.
 */
export async function recordPageShareError(sessionId: string, error: string | undefined): Promise<boolean> {
  return mutate((state) => {
    const current = state.shares.find((share) => share.grant.id === sessionId);
    if (!current) return { state, result: false, write: false };
    if (error === undefined) {
      if (current.lastError === undefined && current.lastErrorAt === undefined) return { state, result: false, write: false };
      const { lastError: _lastError, lastErrorAt: _lastErrorAt, ...rest } = current;
      return { state: { version: 1, pending: state.pending, shares: state.shares.map((share) => share.grant.id === sessionId ? rest : share) }, result: true, write: true };
    }
    const updated: PageShare = { ...current, lastError: error.slice(0, 500), lastErrorAt: new Date().toISOString() };
    return { state: { version: 1, pending: state.pending, shares: state.shares.map((share) => share.grant.id === sessionId ? updated : share) }, result: true, write: true };
  });
}

export type ReservePendingResult =
  | { readonly outcome: "reserved"; readonly pending: PendingPageShare }
  | { readonly outcome: "existing-pending"; readonly pending: PendingPageShare }
  | { readonly outcome: "existing-active"; readonly share: PageShare }
  | { readonly outcome: "limit"; readonly limit: number };

/**
 * Saves a pending share unless the same target and parameters are already active or waiting (the caller then returns that one), or too
 * many shares already wait for approval. One read-modify-write, so two shares racing in this process cannot both reserve.
 */
export async function reservePendingPageShare(pending: PendingPageShare, limit: number = MAX_PENDING_PAGE_SHARES): Promise<ReservePendingResult> {
  return mutate<ReservePendingResult>((state) => {
    const now = Date.now();
    const active = state.shares.find((share) => share.dedupKey === pending.dedupKey && Date.parse(share.grant.expiresAt) > now);
    if (active) return { state, result: { outcome: "existing-active", share: active }, write: false };
    const waiting = state.pending.find((candidate) => candidate.dedupKey === pending.dedupKey
      && (candidate.status === "inactive" || (candidate.status === "pending_approval"
        && !(candidate.approvalExpiresAt && Date.parse(candidate.approvalExpiresAt) <= now))));
    if (waiting) return { state, result: { outcome: "existing-pending", pending: waiting }, write: false };
    if (state.pending.filter((candidate) => candidate.status === "pending_approval").length >= limit) {
      return { state, result: { outcome: "limit", limit }, write: false };
    }
    return { state: { version: 1, shares: state.shares, pending: [...state.pending, pending] }, result: { outcome: "reserved", pending }, write: true };
  });
}

/** Records the approval link/code on a pending share, or its final denied/expired/failed outcome. A cancelled tombstone is left alone. */
export async function updatePendingPageShare(id: string, patch: Partial<Omit<Pick<PendingPageShare, "status" | "inactiveReason" | "ttlHours" | "folderDays" | "approvalCode" | "approvalUrl" | "approvalExpiresAt" | "error">, "folderDays">> & { folderDays?: number | undefined }): Promise<PendingPageShare | undefined> {
  return mutate((state) => {
    const current = state.pending.find((pending) => pending.id === id);
    if (!current || current.status === "cancelled") return { state, result: current, write: false };
    const { folderDays, ...rest } = patch;
    const updated: PendingPageShare = { ...current, ...rest, ...(folderDays !== undefined ? { folderDays } : {}), updatedAt: new Date().toISOString() };
    // An explicit folderDays: undefined clears it (the owner picked an hour lifetime instead on the approval page).
    if ("folderDays" in patch && folderDays === undefined) delete (updated as { folderDays?: number }).folderDays;
    return {
      state: { version: 1, shares: state.shares, pending: state.pending.map((pending) => pending.id === id ? updated : pending) },
      result: updated, write: true,
    };
  });
}

/**
 * Turns an approved pending share into an active one in a single write. False when the pending share was stopped (or vanished) while the
 * owner approved: the caller then revokes the grant and nothing goes live.
 */
export async function completePendingPageShare(id: string, share: PageShare): Promise<boolean> {
  return mutate((state) => {
    const current = state.pending.find((pending) => pending.id === id);
    if (!current || (current.status !== "pending_approval" && current.status !== "inactive")) return { state, result: false, write: false };
    return {
      state: {
        version: 1,
        shares: [...state.shares.filter((candidate) => candidate.grant.id !== share.grant.id), share],
        pending: state.pending.filter((pending) => pending.id !== id),
      },
      result: true, write: true,
    };
  });
}

/** The outcome of landing an owner-confirmed grant directly (see `landPageShare`). */
export type LandPageShareResult =
  | { readonly outcome: "landed" }
  | { readonly outcome: "existing-active"; readonly share: PageShare; readonly sameGrant: boolean };

/**
 * Lands an http/folder share whose grant the relay already minted after the owner's web confirmation, in a single write. A grant this
 * device already holds (a claim retry) and an active share with the same target and parameters both answer with the existing share, so
 * the caller revokes the duplicate grant instead of connecting a second one. A pending share for the same target is cancelled as a
 * tombstone, so its own approval, if it lands later, revokes itself instead of going live beside this one; a denied/expired/failed
 * record for the same target is dropped, as the share it described is now active.
 */
export async function landPageShare(share: PageShare): Promise<LandPageShareResult> {
  return mutate<LandPageShareResult>((state) => {
    const now = Date.now();
    const same = state.shares.find((candidate) => candidate.grant.id === share.grant.id && Date.parse(candidate.grant.expiresAt) > now);
    if (same) return { state, result: { outcome: "existing-active", share: same, sameGrant: true }, write: false };
    const active = share.dedupKey
      ? state.shares.find((candidate) => candidate.dedupKey === share.dedupKey && Date.parse(candidate.grant.expiresAt) > now)
      : undefined;
    if (active) return { state, result: { outcome: "existing-active", share: active, sameGrant: false }, write: false };
    return {
      state: {
        version: 1,
        shares: [...state.shares.filter((candidate) => candidate.grant.id !== share.grant.id), share],
        pending: state.pending.flatMap((pending) => {
          if (pending.dedupKey !== share.dedupKey) return [pending];
          if (pending.status === "pending_approval") return [{ ...pending, status: "cancelled" as const, updatedAt: new Date().toISOString() }];
          if (pending.status === "inactive") return [];
          return pending.status === "cancelled" ? [pending] : [];
        }),
      },
      result: { outcome: "landed" }, write: true,
    };
  });
}

/**
 * Removes a pending share that is still waiting, once its outcome has landed elsewhere (an MCP/A2A registration saved as a local service).
 * False when it was stopped (or vanished) while the owner approved: the caller then undoes what landed and nothing goes live.
 */
export async function completePendingShare(id: string): Promise<boolean> {
  return mutate((state) => {
    const current = state.pending.find((pending) => pending.id === id);
    if (!current || current.status !== "pending_approval") return { state, result: false, write: false };
    return {
      state: { version: 1, shares: state.shares, pending: state.pending.filter((pending) => pending.id !== id) },
      result: true, write: true,
    };
  });
}

/**
 * Stops a pending share: a waiting one becomes a cancelled tombstone (so its grant, if the approval lands later, revokes itself), a
 * denied/expired/failed one is dropped. False when there is no such pending share any more (it may have just gone active).
 */
export async function cancelPendingPageShare(id: string): Promise<PendingPageShare | undefined> {
  return mutate((state) => {
    const current = state.pending.find((pending) => pending.id === id);
    if (!current) return { state, result: undefined, write: false };
    if (current.status !== "pending_approval") {
      // An inactive share is simply removed; a denied/expired/failed record is cleared the same way.
      return { state: { version: 1, shares: state.shares, pending: state.pending.filter((pending) => pending.id !== id) }, result: current, write: true };
    }
    const cancelled: PendingPageShare = { ...current, status: "cancelled", updatedAt: new Date().toISOString() };
    return {
      state: { version: 1, shares: state.shares, pending: state.pending.map((pending) => pending.id === id ? cancelled : pending) },
      result: cancelled, write: true,
    };
  });
}

async function readState(): Promise<State> {
  const raw = await readFile(pageShareStatePath(), "utf8").catch(() => null);
  if (!raw) return { version: 1, shares: [], pending: [] };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { version: 1, shares: [], pending: [] }; }
  const record = value as { version?: unknown; shares?: unknown; pending?: unknown } | null;
  if (!record || record.version !== 1 || !Array.isArray(record.shares)) return { version: 1, shares: [], pending: [] };
  const shares: PageShare[] = [];
  for (const entry of record.shares) {
    const row = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const port = Number(row.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) continue;
    const kind = row.kind === "folder" ? "folder" as const : row.kind === "http" ? "http" as const : undefined;
    if (kind === "folder" && (typeof row.root !== "string" || !row.root)) continue;
    if (kind !== "folder" && port < 1) continue;
    try {
      shares.push({
        port, rewriteHost: row.rewriteHost === true, grant: parseShareGrant(row.grant),
        ...(kind ? { kind } : {}),
        ...(typeof row.root === "string" && row.root ? { root: row.root } : {}),
        ...(typeof row.label === "string" && row.label ? { label: row.label } : {}),
        ...(isShareOrigin(row.origin) ? { origin: row.origin } : {}),
        ...(row.visibility === "self" || row.visibility === "team" || row.visibility === "link" || row.visibility === "users" ? { visibility: row.visibility } : {}),
        ...(typeof row.dedupKey === "string" && row.dedupKey ? { dedupKey: row.dedupKey } : {}),
        ...(typeof row.createdAt === "string" && row.createdAt ? { createdAt: row.createdAt } : {}),
        ...(typeof row.lastError === "string" && row.lastError ? { lastError: row.lastError.slice(0, 500) } : {}),
        ...(typeof row.lastErrorAt === "string" && row.lastErrorAt ? { lastErrorAt: row.lastErrorAt } : {}),
      });
    } catch { /* a damaged record is dropped */ }
  }
  const pending: PendingPageShare[] = [];
  if (Array.isArray(record.pending)) {
    for (const entry of record.pending) {
      const parsed = parsePending(entry);
      if (parsed) pending.push(parsed);
    }
  }
  return { version: 1, shares, pending };
}

function parsePending(entry: unknown): PendingPageShare | undefined {
  const row = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
  if (typeof row.id !== "string" || !/^pend_[0-9a-f]{24}$/u.test(row.id)) return undefined;
  if (row.kind !== "http" && row.kind !== "folder" && row.kind !== "mcp" && row.kind !== "a2a") return undefined;
  if (row.status !== "pending_approval" && row.status !== "inactive" && row.status !== "denied" && row.status !== "expired" && row.status !== "failed" && row.status !== "cancelled") return undefined;
  if (typeof row.dedupKey !== "string" || !row.dedupKey) return undefined;
  const port = typeof row.port === "number" ? row.port : undefined;
  if (row.kind !== "folder" && (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535)) return undefined;
  const service = row.kind === "mcp" || row.kind === "a2a";
  if (service && (typeof row.host !== "string" || !row.host || row.host.length > 255)) return undefined;
  if (service && row.protocol !== undefined && row.protocol !== "http" && row.protocol !== "https") return undefined;
  if (row.kind === "folder" && (typeof row.root !== "string" || !row.root)) return undefined;
  return {
    id: row.id, kind: row.kind, status: row.status, dedupKey: row.dedupKey,
    origin: isShareOrigin(row.origin) ? row.origin : "agent",
    visibility: row.visibility === "team" || row.visibility === "link" || row.visibility === "users" ? row.visibility : "self",
    ...(port !== undefined ? { port } : {}),
    ...(service ? { host: row.host as string, ...(row.protocol === "https" ? { protocol: "https" as const } : {}) } : {}),
    ...(typeof row.root === "string" && row.root ? { root: row.root } : {}),
    ...(typeof row.label === "string" && row.label ? { label: row.label } : {}),
    ...(typeof row.ttlHours === "number" && Number.isFinite(row.ttlHours) ? { ttlHours: row.ttlHours } : {}),
    ...(typeof row.folderDays === "number" && Number.isInteger(row.folderDays) ? { folderDays: row.folderDays } : {}),
    ...(row.rewriteHost === true ? { rewriteHost: true } : {}),
    ...(typeof row.approvalCode === "string" && /^[A-Za-z]{8}$/u.test(row.approvalCode) ? { approvalCode: row.approvalCode.toUpperCase() } : {}),
    ...(typeof row.approvalUrl === "string" && row.approvalUrl ? { approvalUrl: row.approvalUrl } : {}),
    ...(typeof row.approvalExpiresAt === "string" && row.approvalExpiresAt ? { approvalExpiresAt: row.approvalExpiresAt } : {}),
    ...(row.inactiveReason === "session_limit" ? { inactiveReason: "session_limit" as const } : {}),
    ...(typeof row.error === "string" && row.error ? { error: row.error } : {}),
    createdAt: typeof row.createdAt === "string" && row.createdAt ? row.createdAt : new Date(0).toISOString(),
    updatedAt: typeof row.updatedAt === "string" && row.updatedAt ? row.updatedAt : new Date(0).toISOString(),
  };
}

async function writeState(state: State): Promise<void> {
  const path = pageShareStatePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700).catch(() => undefined);
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  // On Windows a rename onto a file another reader has open fails briefly (EPERM/EBUSY/EACCES): list polls read this file while a
  // denial or an ended share's removal is being recorded, and one failed rename would lose that outcome for good. Retry, as the run stores do.
  for (let attempt = 0; ; attempt += 1) {
    try { await rename(temp, path); break; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 50 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) { await rm(temp, { force: true }).catch(() => undefined); throw error; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  await chmod(path, 0o600).catch(() => undefined);
  notifyChanged();
}
