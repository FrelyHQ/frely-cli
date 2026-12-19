import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { LocalModelsHub } from "../provider/local-models.js";
import { normalizeLoopbackOpenAiBaseUrl } from "../provider/state.js";
import { pathProtection } from "../runtime/protected-paths.js";
import {
  accountShareControl, FOLDER_VISIBILITIES, ShareApprovalError,
  type FolderVisibility, type ShareApprovalInfo, type ShareControl, type ShareCreateInput,
} from "./control.js";
import { rootRefusal } from "./folder-server.js";
import {
  completePendingPageShare, listPageShares, listPendingPageShares, reservePendingPageShare, updatePendingPageShare,
  type PageShare, type PendingPageShare,
} from "./page-state.js";
import {
  hasPortShareProof, isLoopbackTarget, OWNER_PORT_SHARE_TYPES, PORT_SHARE_TYPES, parseServiceTarget, requirePortShareProof,
  serviceTargetUrl, type PortShareType, type ServiceTarget,
} from "./port-target.js";
import { httpShareLabel, parseShareLabel, probeLoopback, probeTcp } from "./run.js";
import { accountServiceControl, type ServiceControl } from "./service-control.js";
import { registerServiceShare } from "./service-run.js";
import { listAllShares, pageShareRow, pendingShareRow, stopShareById, type ShareRegistryDeps } from "./share-registry.js";

/**
 * The daemon's unified `port_share` tool: one entry for everything this computer shares — a model, an MCP or A2A service, a loopback web
 * page (http) and a read-only workspace folder — dispatched to the existing backends, whose records stay separate.
 *
 * Two channels. With the owner's web confirmation in `_meta` (bound to action, type and the exact URL) it is the owner channel: model,
 * MCP and A2A endpoints at any address this computer can reach, exactly as the web page has always called it. Without a proof it is the
 * agent channel, held to what an AI client may choose by itself: http is a loopback port number only, folder is a workspace-relative
 * path only, model is loopback only, and MCP/A2A can be probed, listed and stopped but not registered (that stays with the web page or
 * the CLI). A non-loopback target from an agent is refused, probe included, before anything connects to it.
 *
 * Agent http/folder shares need the owner's browser approval (`shares.create`), which outlasts a tool call, so share is two-phase: the
 * target is probed and validated first, then the call returns `pending_approval` with the approval link at once while the daemon keeps
 * waiting in the background, saves the grant when it lands and supervises the share. The pending share is persisted, so a daemon restart
 * resumes the wait; the agent polls `list` instead of sharing again.
 */
export interface PortShareHub {
  handle(args: Record<string, unknown>, meta: unknown, signal: AbortSignal, context?: { workspaceRoot?: string }): Promise<unknown>;
  /** Resumes pending agent shares after a daemon restart: waits on each saved approval code and completes or records its outcome. */
  resumePending(signal?: AbortSignal, log?: (text: string) => void): Promise<void>;
}

export interface PortShareHubOptions extends ShareRegistryDeps {
  models: LocalModelsHub;
  /** MCP/A2A registration (the owner channel). */
  control?: () => Promise<ServiceControl>;
  /** http/folder sessions (`shares.create`, revoke). */
  shareControl?: () => Promise<ShareControl>;
  probe?: (target: ServiceTarget) => Promise<boolean>;
  probePort?: (port: number) => Promise<boolean>;
  /** The primary workspace root folder shares are relative to, when the caller does not pass one per call. */
  workspaceRoot?: string | (() => Promise<string | undefined> | string | undefined);
  log?: (text: string) => void;
  /** How long a share call waits for the approval link (or an immediate grant) before answering with the pending share. */
  approvalWaitMs?: number;
}

const ACTIONS = ["probe", "share", "list", "stop"] as const;
type PortShareAction = (typeof ACTIONS)[number];

function text(args: Record<string, unknown>, name: string, max: number): string {
  const value = args[name];
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw new Error(`${name} is required.`);
  return value;
}
function optionalText(args: Record<string, unknown>, name: string, max: number): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw new Error(`${name} is invalid.`);
  return value;
}
function onlyArgs(args: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`${key} is not used for ${what}.`);
  }
}
function labelOf(args: Record<string, unknown>): string | undefined {
  return args.label === undefined ? undefined : parseShareLabel(optionalText(args, "label", 200));
}
function visibilityOf(args: Record<string, unknown>): FolderVisibility {
  const value = args.visibility ?? "self";
  const found = FOLDER_VISIBILITIES.find((candidate) => candidate === value);
  if (!found) throw new Error("visibility must be self (only the owner), team (the owner's Teams) or link (anyone with the address, if the platform allows public shares).");
  return found;
}
function portOf(args: Record<string, unknown>): number {
  const value = args.port;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error("port must be a port number from 1 to 65535 on this computer (127.0.0.1).");
  return value;
}
function ttlHoursOf(args: Record<string, unknown>, fallback: number): number {
  const value = args.ttlHours ?? fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 24) throw new Error("ttlHours must be more than 0 and at most 24.");
  return value;
}
function modelsOf(args: Record<string, unknown>): string[] | undefined {
  if (args.models === undefined) return undefined;
  if (!Array.isArray(args.models)) throw new Error("models must be an array of model ids.");
  const models = args.models.map((model) => { if (typeof model !== "string") throw new Error("models must be strings."); return model.trim(); }).filter(Boolean);
  if (models.length > 256) throw new Error("models has too many entries.");
  return models.length ? models : undefined;
}

export function createPortShareHub(options: PortShareHubOptions): PortShareHub {
  const log = options.log ?? (() => undefined);
  /** Pending shares this process is already completing, so a resume never waits on the same approval twice. */
  const completing = new Map<string, Promise<void>>();

  const shareControl = () => (options.shareControl ?? accountShareControl)();
  const registryDeps: ShareRegistryDeps = {
    ...(options.providers ? { providers: options.providers } : {}),
    ...(options.configureUrl ? { configureUrl: options.configureUrl } : {}),
  };

  /** The `shares.create` input for a pending share, rebuilt from its record so a restart asks for exactly the same share. */
  function createInputFor(pending: PendingPageShare, approvalCode?: string): ShareCreateInput {
    if (pending.kind === "http") {
      return {
        ttlSeconds: Math.max(60, Math.round((pending.ttlHours ?? 8) * 3600)),
        // Built here around the exact target; the agent's label is only a suffix, so the approval page cannot be made to lie.
        label: httpShareLabel(pending.port!, pending.label),
        visibility: pending.visibility,
        ...(approvalCode ? { approvalCode } : {}),
      };
    }
    return {
      ...(pending.folderDays !== undefined ? { folderDays: pending.folderDays } : { ttlSeconds: Math.max(60, Math.round((pending.ttlHours ?? 8) * 3600)) }),
      folderLabel: pending.label ?? (pending.root!.split(sep).filter(Boolean).pop() || "folder"),
      // The absolute path, so the approval page shows exactly which folder would be shared.
      folderPath: pending.root!,
      ...(pending.label ? { label: pending.label } : {}),
      folderVisibility: pending.visibility,
      ...(approvalCode ? { approvalCode } : {}),
    };
  }

  /**
   * Waits for one pending share's approval and lands it: active record on approval, denied/expired/failed on the record otherwise, and a
   * grant that arrives after a stop is revoked instead of saved. `onApproval` hears the link as soon as it exists.
   */
  function completePending(pending: PendingPageShare, approvalCode: string | undefined, onApproval?: (info: ShareApprovalInfo) => void): Promise<void> {
    const existing = completing.get(pending.id);
    if (existing) return existing;
    const run = (async () => {
      try {
        const control = await shareControl();
        const grant = await control.create({
          ...createInputFor(pending, approvalCode),
          onApproval: async (info) => {
            await updatePendingPageShare(pending.id, {
              approvalCode: info.approvalCode, approvalUrl: info.approvalUrl,
              ...(info.expiresAt ? { approvalExpiresAt: info.expiresAt } : {}),
            }).catch((error) => { log(`Port share ${pending.id}: could not record its approval link: ${error instanceof Error ? error.message : String(error)}`); });
            onApproval?.(info);
          },
        });
        const record: PageShare = {
          port: pending.kind === "http" ? pending.port! : 0,
          rewriteHost: pending.rewriteHost === true, grant, kind: pending.kind,
          ...(pending.root ? { root: pending.root } : {}),
          ...(pending.label ? { label: pending.label } : {}),
          origin: pending.origin, visibility: pending.visibility, dedupKey: pending.dedupKey,
          createdAt: new Date().toISOString(),
        };
        if (!(await completePendingPageShare(pending.id, record))) {
          await control.revoke(grant.id).catch(() => undefined);
          log(`Port share ${pending.id} was stopped while waiting for approval; its grant was revoked.`);
          return;
        }
        log(`Port share ${pending.kind} ${pending.kind === "folder" ? pending.root : `127.0.0.1:${pending.port}`} is active: ${grant.folder?.url ?? grant.url}`);
      } catch (error) {
        const status = error instanceof ShareApprovalError ? (error.status === "denied" ? "denied" : "expired") : "failed";
        await updatePendingPageShare(pending.id, {
          status, error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        }).catch((writeError) => { log(`Port share ${pending.id}: could not record its ${status} outcome: ${writeError instanceof Error ? writeError.message : String(writeError)}`); });
        log(`Port share ${pending.id} did not start: ${error instanceof Error ? error.message : String(error)}`);
      }
    })().finally(() => { completing.delete(pending.id); });
    completing.set(pending.id, run);
    return run;
  }

  function pendingResult(pending: PendingPageShare): Record<string, unknown> {
    const row = pendingShareRow(pending);
    return {
      ...row,
      note: row.status === "pending_approval"
        ? row.approvalUrl
          ? "Give the approvalUrl to the user and ask them to approve it in their browser. Then poll port_share action=list until this share is active (or denied/expired). Do not share the same target again: a repeat returns this same pending share."
          : "The approval link is still being issued; poll port_share action=list for it, give it to the user to approve, then keep polling until the share is active (or denied/expired). Do not share the same target again."
        : `This share ended (${row.status}) and nothing went live. Fix the cause, then share again if the user still wants it.`,
    };
  }

  async function activeResult(share: PageShare): Promise<Record<string, unknown>> {
    return { ...pageShareRow(share), note: "Already shared with the same target and parameters; this is the existing share, not a new one." };
  }

  /** Agent http/folder share: validated by the caller, reserved as pending, approval link returned at once, completion in the background. */
  async function sharePage(pending: PendingPageShare): Promise<unknown> {
    const reserved = await reservePendingPageShare(pending);
    if (reserved.outcome === "existing-active") return activeResult(reserved.share);
    if (reserved.outcome === "limit") {
      throw new Error(`Too many shares are already waiting for the owner's approval (${reserved.limit}). Ask the user to approve or deny them, or stop one with port_share action=stop, then try again.`);
    }
    if (reserved.outcome === "existing-pending") {
      // Another call (or a restart) is already completing it; give its approval link a moment to land, then return the same pending share.
      let current = reserved.pending;
      for (let waited = 0; !current.approvalUrl && current.status === "pending_approval" && waited < 2000; waited += 100) {
        await new Promise((done) => setTimeout(done, 100));
        current = (await listPendingPageShares()).find((candidate) => candidate.id === current.id) ?? current;
      }
      if (current.status !== "pending_approval") {
        const active = (await listPageShares()).find((share) => share.dedupKey === pending.dedupKey);
        if (active) return activeResult(active);
      }
      return pendingResult(current);
    }
    let approval: ShareApprovalInfo | undefined;
    let announce!: () => void;
    const announced = new Promise<void>((done) => { announce = done; });
    const completion = completePending(reserved.pending, undefined, (info) => { approval = info; announce(); });
    const waitMs = options.approvalWaitMs ?? 25_000;
    await Promise.race([completion, announced, new Promise((done) => { const timer = setTimeout(done, waitMs); timer.unref?.(); })]);
    if (approval) {
      // The link is out: answer with the pending share as announced, even if the owner has already denied (or approved) it in the
      // meantime. Re-reading the record here races that outcome — the same call would answer pending_approval, denied or active
      // depending on which write landed first — and the outcome is read from list, as the note says.
      return pendingResult({ ...reserved.pending, approvalUrl: approval.approvalUrl, approvalCode: approval.approvalCode, ...(approval.expiresAt ? { approvalExpiresAt: approval.expiresAt } : {}) });
    }
    const active = (await listPageShares()).find((share) => share.dedupKey === pending.dedupKey);
    if (active) return { ...pageShareRow(active), note: "The owner approved (or no approval was needed) and the share is active." };
    const current = (await listPendingPageShares()).find((candidate) => candidate.id === pending.id);
    if (current && current.status !== "pending_approval" && current.status !== "cancelled") {
      // No approval link was issued (that case returned above), so this failure is the answer, not an outcome to read from list.
      throw new Error(current.error ?? `The share was not approved (${current.status}).`);
    }
    return pendingResult(current ?? reserved.pending);
  }

  async function workspaceRoot(context?: { workspaceRoot?: string }): Promise<string> {
    const root = context?.workspaceRoot ?? (typeof options.workspaceRoot === "function" ? await options.workspaceRoot() : options.workspaceRoot);
    if (!root) throw new Error("Folder shares need a workspace on this device; none is configured.");
    return root;
  }

  /** A folder an agent may share: workspace-relative, symlinks resolved, still inside the workspace, and passing the folder server's own refusals. */
  async function resolveAgentFolder(pathArg: string, context?: { workspaceRoot?: string }): Promise<string> {
    if (isAbsolute(pathArg) || pathArg.includes("\0")) throw new Error("path must be a folder path relative to the workspace, such as \"docs\" or \".\" for the workspace root.");
    const segments = pathArg.split(/[\\/]+/u).filter((segment) => segment !== "" && segment !== ".");
    if (segments.some((segment) => segment !== ".." && segment.startsWith("."))) throw new Error("Hidden folders (names starting with a dot) cannot be shared.");
    const root = await realpath(await workspaceRoot(context)).catch(() => { throw new Error("The workspace folder does not exist on this device."); });
    const lexical = relative(root, resolve(root, pathArg));
    if (lexical.startsWith("..") || isAbsolute(lexical)) throw new Error(`Folder "${pathArg}" resolves outside the workspace and cannot be shared.`);
    const real = await realpath(resolve(root, pathArg)).catch(() => { throw new Error(`Folder "${pathArg}" does not exist in the workspace.`); });
    const inside = relative(root, real);
    if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`Folder "${pathArg}" resolves outside the workspace and cannot be shared.`);
    if (inside.split(sep).some((segment) => segment !== "" && segment.startsWith("."))) throw new Error("Hidden folders (names starting with a dot) cannot be shared.");
    const info = await stat(real).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`"${pathArg}" is not a folder.`);
    const refusal = rootRefusal(real);
    if (refusal) throw new Error(refusal);
    if (pathProtection().readBlocked(real)) throw new Error("That folder holds credentials and cannot be shared.");
    return real;
  }

  /** The owner channel: the web page's confirmed model/MCP/A2A shares, unchanged. */
  async function handleOwner(args: Record<string, unknown>, meta: unknown, signal: AbortSignal): Promise<unknown> {
    const action = args.action;
    if (action !== "probe" && action !== "share") throw new Error("action must be one of probe, share.");
    const type = args.type as PortShareType;
    if (!OWNER_PORT_SHARE_TYPES.includes(type)) throw new Error("type must be one of model, mcp, a2a.");
    onlyArgs(args, ["action", "type", "url", "models", "name", "label", "slot", "creator", "device"], `an owner-confirmed ${type} ${action}`);
    const url = text(args, "url", 2048);
    requirePortShareProof(meta, { action, type, url });
    if (type === "model") {
      if (action === "probe") return options.models.list(url, signal, { confirmed: true });
      const models = modelsOf(args);
      const name = optionalText(args, "name", 128);
      const slot = optionalText(args, "slot", 64);
      if (args.creator === true && slot) throw new Error("Use either slot or creator, not both.");
      return options.models.share({ url, confirmed: true, origin: "owner", ...(models ? { models } : {}), ...(name ? { name } : {}), ...(slot ? { slot } : {}), ...(args.creator === true ? { creator: true } : {}) }, signal);
    }
    const target = parseServiceTarget(url);
    if (serviceTargetUrl(target) !== url) throw new Error("The address must be exactly scheme://host:port.");
    const reachable = await (options.probe ?? probeTcp)(target);
    if (action === "probe") return { url, reachable };
    if (!reachable) throw new Error(`Nothing is listening on ${url} from this computer. Start the ${type.toUpperCase()} service first.`);
    const serviceType = type as "mcp" | "a2a";
    const label = labelOf(args) ?? `local-${serviceType}`;
    const { record } = await registerServiceShare({ type: serviceType, label, target, background: true, origin: "owner" }, await (options.control ?? accountServiceControl)());
    return { serviceShareId: record.id, type: record.type, label: record.label, background: true, note: "Kept connected by this computer's background service. It is not a public link: only Frely can reach it." };
  }

  /** A loopback target for an agent MCP/A2A/model probe or model share, from `port` or a loopback `url`; anything else is refused unread. */
  function agentLoopbackTarget(args: Record<string, unknown>): ServiceTarget {
    if (args.port !== undefined && args.url !== undefined) throw new Error("Use either port or url, not both.");
    if (args.port !== undefined) return parseServiceTarget(portOf(args));
    const url = text(args, "url", 2048);
    const target = parseServiceTarget(url);
    if (!isLoopbackTarget(target)) {
      throw new Error(`Agents may only share loopback endpoints on this device; ${url} is not loopback. The owner can confirm that address on the Frely web page, or share it with the frely CLI on this computer.`);
    }
    return target;
  }

  async function handleAgent(args: Record<string, unknown>, signal: AbortSignal, context?: { workspaceRoot?: string }): Promise<unknown> {
    const action = args.action as PortShareAction;
    if (!ACTIONS.includes(action)) throw new Error("action must be one of probe, share, list, stop.");
    if (action === "list") {
      onlyArgs(args, ["action", "type", "device"], "list");
      const type = args.type as PortShareType | undefined;
      if (type !== undefined && !PORT_SHARE_TYPES.includes(type)) throw new Error("type must be one of model, mcp, a2a, http, folder.");
      return { shares: await listAllShares(type, registryDeps) };
    }
    if (action === "stop") {
      onlyArgs(args, ["action", "type", "id", "device"], "stop");
      const type = args.type as PortShareType | undefined;
      if (type !== undefined && !PORT_SHARE_TYPES.includes(type)) throw new Error("type must be one of model, mcp, a2a, http, folder.");
      return stopShareById(text(args, "id", 128), { ...registryDeps, shareControl, ...(type ? { type } : {}) });
    }
    const type = args.type as PortShareType;
    if (!PORT_SHARE_TYPES.includes(type)) throw new Error("type is required and must be one of model, mcp, a2a, http, folder.");

    if (type === "http") {
      onlyArgs(args, ["action", "type", "port", "label", "visibility", "ttlHours", "rewriteHost", "device"], `an http ${action}`);
      const port = portOf(args);
      const label = labelOf(args);
      const visibility = visibilityOf(args);
      const ttlHours = ttlHoursOf(args, 8);
      if (args.rewriteHost !== undefined && typeof args.rewriteHost !== "boolean") throw new Error("rewriteHost must be a boolean.");
      const rewriteHost = args.rewriteHost === true;
      const reachable = await (options.probePort ?? probeLoopback)(port);
      if (action === "probe") return { type, target: `127.0.0.1:${port}`, port, reachable };
      if (!reachable) throw new Error(`Nothing is listening on 127.0.0.1:${port}. Start the service first, then share it; no approval was asked for.`);
      const now = new Date().toISOString();
      return sharePage({
        id: `pend_${randomBytes(12).toString("hex")}`, kind: "http", port,
        ...(label ? { label } : {}), origin: "agent", visibility, ttlHours, ...(rewriteHost ? { rewriteHost } : {}),
        dedupKey: JSON.stringify(["http", port, visibility, ttlHours, rewriteHost, label ?? ""]),
        status: "pending_approval", createdAt: now, updatedAt: now,
      });
    }

    if (type === "folder") {
      onlyArgs(args, ["action", "type", "path", "label", "visibility", "ttlHours", "ttlDays", "device"], `a folder ${action}`);
      const root = await resolveAgentFolder(text(args, "path", 1024), context);
      const label = labelOf(args);
      const visibility = visibilityOf(args);
      if (args.ttlHours !== undefined && args.ttlDays !== undefined) throw new Error("Use either ttlHours (up to 24) or ttlDays (2 to 30), not both.");
      let ttlHours: number | undefined;
      let folderDays: number | undefined;
      if (args.ttlDays !== undefined) {
        if (typeof args.ttlDays !== "number" || !Number.isInteger(args.ttlDays) || args.ttlDays < 2 || args.ttlDays > 30) throw new Error("ttlDays must be a whole number from 2 to 30.");
        folderDays = args.ttlDays;
      } else {
        ttlHours = ttlHoursOf(args, 8);
      }
      if (action === "probe") return { type, target: root, path: root, reachable: true };
      const now = new Date().toISOString();
      return sharePage({
        id: `pend_${randomBytes(12).toString("hex")}`, kind: "folder", root,
        ...(label ? { label } : {}), origin: "agent", visibility,
        ...(ttlHours !== undefined ? { ttlHours } : {}), ...(folderDays !== undefined ? { folderDays } : {}),
        dedupKey: JSON.stringify(["folder", root, visibility, ttlHours ?? null, folderDays ?? null, label ?? ""]),
        status: "pending_approval", createdAt: now, updatedAt: now,
      });
    }

    if (type === "model") {
      onlyArgs(args, ["action", "type", "port", "url", "models", "name", "label", "slot", "creator", "device"], `a model ${action}`);
      if (args.slot !== undefined || args.creator !== undefined) throw new Error("slot and creator are chosen by the owner on the Frely web page; omit them.");
      const target = agentLoopbackTarget(args);
      const url = args.url !== undefined
        ? normalizeLoopbackOpenAiBaseUrl(text(args, "url", 2048))
        : `http://127.0.0.1:${target.port}/v1`;
      if (action === "probe") return options.models.list(url, signal);
      const models = modelsOf(args);
      const name = optionalText(args, "name", 128) ?? labelOf(args);
      return options.models.share({ url, origin: "agent", ...(models ? { models } : {}), ...(name ? { name } : {}) }, signal);
    }

    // mcp / a2a: an agent may probe, list and stop, but registering a service stays with the owner (web page or CLI).
    onlyArgs(args, ["action", "type", "port", "url", "label", "device"], `an ${type} ${action}`);
    const target = agentLoopbackTarget(args);
    if (action === "share") {
      throw new Error(`Agents cannot register an ${type.toUpperCase()} service. Ask the owner to share it on the Frely web page for this device, or run \`frely service share --type ${type} --port ${target.port} --background\` on this computer. You can probe it here, and list or stop existing shares.`);
    }
    const reachable = await (options.probe ?? probeTcp)(target);
    return { type, target: serviceTargetUrl(target), url: serviceTargetUrl(target), reachable };
  }

  return {
    async handle(args, meta, signal, context) {
      if (hasPortShareProof(meta)) return handleOwner(args, meta, signal);
      return handleAgent(args, signal, context);
    },
    async resumePending(signal, resumeLog) {
      const say = resumeLog ?? log;
      const pending = (await listPendingPageShares().catch(() => [])).filter((candidate) => candidate.status === "pending_approval");
      await Promise.all(pending.map(async (candidate) => {
        if (signal?.aborted) return;
        say(`Resuming pending ${candidate.kind} share ${candidate.id} (${candidate.kind === "folder" ? candidate.root : `127.0.0.1:${candidate.port}`}).`);
        // With a saved approval code, wait for that decision and repeat shares.create with it; without one (the daemon died before the
        // link was issued) ask again, which issues a fresh approval.
        await completePending(candidate, candidate.approvalCode);
      }));
    },
  };
}
