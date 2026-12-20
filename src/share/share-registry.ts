import { readConfig } from "../auth.js";
import { providerConfigureUrl } from "../provider/share.js";
import { listLocalProviders, type LocalProviderBinding } from "../provider/state.js";
import { accountShareControl, type ShareControl } from "./control.js";
import type { ShareOrigin } from "./origin.js";
import {
  cancelPendingPageShare, listPageShares, listPendingPageShares, removePageShare,
  type PageShare, type PendingPageShare,
} from "./page-state.js";
import { serviceTargetUrl, type PortShareType } from "./port-target.js";
import { listLocalServices, saveLocalService, serviceTargetOf } from "./service-state.js";

/**
 * The one list/stop view over every share on this computer, whatever backend keeps it: model Providers, registered MCP/A2A services,
 * http page shares, folder shares and shares still waiting for the owner's approval (agent- or owner-started, any type). Rows are built field by field from a
 * whitelist, so a grant's frps token and other session internals can never reach a caller. `origin` says who created the share; records
 * from before origins were kept read as `cli`. Stopping is not origin-restricted: an agent may stop a share the owner or the CLI made.
 */
export interface ShareListRow {
  readonly id: string;
  readonly type: PortShareType;
  /** Two states only: a share is live (`active`) or it is not (`inactive`); `reason` keeps the finer cause. */
  readonly status: "active" | "inactive";
  /** Why an inactive share is not live: `pending_approval`, `session_limit`, `denied`, `expired`, `failed` or `stopped`. */
  readonly reason?: string;
  /** True when the owner can activate it from the sharing list without a new approval (approved, but the relay session limit was full). */
  readonly canActivate?: boolean;
  readonly origin: ShareOrigin;
  readonly label?: string;
  /** What is shared, as this computer sees it: `127.0.0.1:<port>`, a folder path, or an endpoint URL. */
  readonly target?: string;
  /** The link people open an http/folder share through (the same address as `url`, named as the relay's management view expects). */
  readonly shareUrl?: string;
  readonly url?: string;
  /** Http and MCP/A2A shares: the local port. Folder shares: the absolute folder path. */
  readonly port?: number;
  readonly path?: string;
  /** True while the share is still waiting for the owner's approval. */
  readonly pending?: boolean;
  readonly visibility?: string;
  readonly expiresAt?: string;
  readonly background?: boolean;
  readonly models?: string[];
  readonly approvalUrl?: string;
  readonly approvalCode?: string;
  readonly approvalExpiresAt?: string;
  readonly ttlHours?: number;
  readonly folderDays?: number;
  /** When the share (or its pending approval) was created, when the record knows; the management view sorts and ages rows by it. */
  readonly createdAt?: string;
  readonly error?: string;
  readonly configureUrl?: string;
}

export interface ShareRegistryDeps {
  readonly providers?: () => Promise<LocalProviderBinding[]>;
  readonly configureUrl?: (providerId: string) => Promise<string | undefined>;
}

async function defaultConfigureUrl(providerId: string): Promise<string | undefined> {
  try {
    const config = await readConfig();
    return providerConfigureUrl(providerId, config.relayUrl);
  } catch { return undefined; }
}

export function pageShareRow(share: PageShare): ShareListRow {
  const kind = share.kind ?? "http";
  const shareUrl = share.grant.folder?.url ?? share.grant.share?.url ?? share.grant.url;
  return {
    id: share.grant.id, type: kind, status: "active", origin: share.origin ?? "cli",
    ...(share.label ? { label: share.label } : {}),
    ...(kind === "folder" ? (share.root ? { target: share.root, path: share.root } : {}) : { target: `127.0.0.1:${share.port}`, port: share.port }),
    url: shareUrl, shareUrl,
    visibility: share.grant.folder?.visibility ?? share.grant.share?.visibility ?? share.visibility ?? "self",
    expiresAt: share.grant.folder?.expiresAt ?? share.grant.share?.expiresAt ?? share.grant.expiresAt,
    background: true,
    // The tunnel is not currently connected; the share is still approved and the daemon is retrying, so say why.
    ...(share.lastError ? { error: share.lastError } : {}),
    ...(share.createdAt ? { createdAt: share.createdAt } : {}),
  };
}

export function pendingShareRow(pending: PendingPageShare, now: number = Date.now()): ShareListRow {
  const expired = pending.status === "pending_approval" && pending.approvalExpiresAt !== undefined && Date.parse(pending.approvalExpiresAt) <= now;
  const service = pending.kind === "mcp" || pending.kind === "a2a";
  const reason = expired ? "expired" : pending.status === "cancelled" ? "failed" : pending.status === "inactive" ? pending.inactiveReason ?? "session_limit" : pending.status;
  return {
    id: pending.id, type: pending.kind,
    status: "inactive", reason,
    ...(pending.status === "inactive" && reason === "session_limit" && !service ? { canActivate: true } : {}),
    origin: pending.origin,
    ...(pending.label ? { label: pending.label } : {}),
    ...(pending.kind === "folder" ? (pending.root ? { target: pending.root, path: pending.root } : {})
      : service ? { target: serviceTargetUrl({ protocol: pending.protocol ?? "http", host: pending.host ?? "127.0.0.1", port: pending.port! }), port: pending.port! }
      : { target: `127.0.0.1:${pending.port}`, port: pending.port! }),
    ...(pending.status === "pending_approval" && !expired ? { pending: true } : {}),
    ...(service ? {} : { visibility: pending.visibility }),
    background: true,
    createdAt: pending.createdAt,
    ...(pending.status === "pending_approval" && pending.approvalUrl ? { approvalUrl: pending.approvalUrl } : {}),
    ...(pending.status === "pending_approval" && pending.approvalCode ? { approvalCode: pending.approvalCode } : {}),
    ...(pending.approvalExpiresAt ? { approvalExpiresAt: pending.approvalExpiresAt } : {}),
    ...(pending.ttlHours !== undefined ? { ttlHours: pending.ttlHours } : {}),
    ...(pending.folderDays !== undefined ? { folderDays: pending.folderDays } : {}),
    ...(pending.error ? { error: pending.error } : {}),
  };
}

/** Every share on this computer (optionally one type), pending approvals included, cancelled tombstones hidden. */
export async function listAllShares(type?: PortShareType, deps: ShareRegistryDeps = {}): Promise<ShareListRow[]> {
  const rows: ShareListRow[] = [];
  if (!type || type === "model") {
    const providers = await (deps.providers ?? listLocalProviders)().catch(() => []);
    let relayUrl: string | undefined;
    if (!deps.configureUrl && providers.some((provider) => !provider.localOnly)) {
      relayUrl = await readConfig().then((config) => config.relayUrl).catch(() => undefined);
    }
    for (const provider of providers) {
      if (provider.localOnly) continue;
      const configureUrl = deps.configureUrl
        ? await deps.configureUrl(provider.providerId).catch(() => undefined)
        : relayUrl ? providerConfigureUrl(provider.providerId, relayUrl) : undefined;
      rows.push({
        id: provider.providerId, type: "model", status: provider.pending ? "inactive" : "active", ...(provider.pending ? { reason: "pending_approval", pending: true } : {}),
        origin: provider.origin ?? "cli", label: provider.name, target: provider.baseUrl,
        models: [...provider.models], ...(provider.createdAt ? { createdAt: provider.createdAt } : {}), ...(configureUrl ? { configureUrl } : {}),
      });
    }
  }
  if (!type || type === "mcp" || type === "a2a") {
    for (const service of await listLocalServices().catch(() => [])) {
      if (type && service.type !== type) continue;
      rows.push({
        id: service.serviceShareId, type: service.type, status: service.background ? "active" : "inactive", ...(service.background ? {} : { reason: "stopped" }),
        origin: service.origin ?? "cli", label: service.label,
        target: serviceTargetUrl(serviceTargetOf(service)), port: service.port, background: service.background,
        ...(service.createdAt ? { createdAt: service.createdAt } : {}),
      });
    }
  }
  if (!type || type === "http" || type === "folder") {
    for (const share of await listPageShares().catch(() => [])) {
      const row = pageShareRow(share);
      if (!type || row.type === type) rows.push(row);
    }
  }
  for (const pending of await listPendingPageShares().catch(() => [])) {
    if (pending.status === "cancelled") continue;
    if (!type || pending.kind === type) rows.push(pendingShareRow(pending));
  }
  return rows;
}

export interface StopShareResult {
  readonly id: string;
  readonly type: PortShareType;
  readonly status: "stopped" | "cancelled" | "not_stopped" | "already_ended";
  readonly origin: ShareOrigin;
  readonly label?: string;
  readonly note: string;
  readonly configureUrl?: string;
  readonly revokeError?: string;
}

/**
 * Stops one share by id, routing to its backend: http/folder records are deleted first (the daemon aborts frpc and any folder server at
 * once) and the session is then revoked; a pending share is cancelled, and a grant that lands afterwards revokes itself; MCP/A2A stop
 * keeping the service connected but stay registered; a model Provider is never deleted here, the owner disables it on its Frely page.
 */
export async function stopShareById(id: string, deps: ShareRegistryDeps & { shareControl?: () => Promise<ShareControl>; type?: PortShareType } = {}): Promise<StopShareResult> {
  const checkType = (found: PortShareType): void => {
    if (deps.type && deps.type !== found) throw new Error(`Share ${id} is a ${found} share, not ${deps.type}.`);
  };
  const pending = (await listPendingPageShares().catch(() => [])).find((candidate) => candidate.id === id);
  if (pending) {
    checkType(pending.kind);
    const cancelled = await cancelPendingPageShare(id);
    if (cancelled) {
      return {
        id, type: pending.kind, origin: pending.origin, ...(pending.label ? { label: pending.label } : {}),
        status: pending.status === "pending_approval" || pending.status === "inactive" ? "cancelled" : "already_ended",
        note: pending.status === "pending_approval"
          ? "The pending share is cancelled. If the owner approves it anyway, the grant or registration is undone and nothing goes live."
          : pending.status === "inactive"
            ? "The inactive share is removed. Nothing was live, so nothing had to be revoked."
            : `The share had already ended (${pending.status}); its record is cleared.`,
      };
    }
    // It went active between the lookups; fall through to the active share below.
  }
  const page = (await listPageShares().catch(() => [])).find((share) => share.grant.id === id);
  if (page) {
    const kind = page.kind ?? "http";
    checkType(kind);
    await removePageShare(id);
    let revokeError: string | undefined;
    try { await (await (deps.shareControl ?? accountShareControl)()).revoke(id); }
    catch (error) { revokeError = error instanceof Error ? error.message : String(error); }
    return {
      id, type: kind, status: "stopped", origin: page.origin ?? "cli",
      ...(page.label ? { label: page.label } : {}),
      note: revokeError
        ? "The share is disconnected on this computer, but Frely could not be told to revoke the session; the link stops working because nothing is connected."
        : "The share is stopped and its link revoked.",
      ...(revokeError ? { revokeError } : {}),
    };
  }
  const service = (await listLocalServices().catch(() => [])).find((candidate) => candidate.serviceShareId === id);
  if (service) {
    checkType(service.type);
    if (service.background) await saveLocalService({ ...service, background: false });
    return {
      id, type: service.type, status: "stopped", origin: service.origin ?? "cli", label: service.label,
      note: "The background service disconnects it within seconds; the service stays registered. Remove it with `frely service remove` to unregister.",
    };
  }
  const provider = (await (deps.providers ?? listLocalProviders)().catch(() => [])).find((candidate) => candidate.providerId === id && !candidate.localOnly);
  if (provider) {
    checkType("model");
    const configureUrl = await (deps.configureUrl ?? defaultConfigureUrl)(provider.providerId).catch(() => undefined);
    return {
      id, type: "model", status: "not_stopped", origin: provider.origin ?? "cli", label: provider.name,
      note: "A shared model is a Frely Provider and is not deleted here. Disable or delete it on its Frely page.",
      ...(configureUrl ? { configureUrl } : {}),
    };
  }
  throw new Error(`No share "${id}" on this computer. Run port_share with action=list (or frely service list) to see the shares and their ids.`);
}
