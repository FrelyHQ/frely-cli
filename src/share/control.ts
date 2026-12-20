import { requireLogin, type AuthCredential } from "../auth.js";
import { approvalOf, permissionHint } from "../cloud.js";
import { openController, openFreshController, type Controller } from "../controller/client.js";
import { waitForApproval } from "../controller/approval-wait.js";
import { ensureDevice } from "../device/control.js";
import { parseShareGrant, type ShareGrant } from "./frpc-config.js";

const TIMEOUT_MS = 20_000;
const SHARES_PATH = "/api/user/device-relay/shares";
/** How long an approval wait lasts when the refusal carries no expiry of its own. */
const APPROVAL_WAIT_MS = 2 * 3_600_000;
const APPROVAL_WAIT_MAX_MS = 2 * 3_600_000;

export interface ShareHeartbeat { readonly active: boolean; readonly reason?: string; readonly remainingBytes: number; readonly expiresAt: string }

/** Who may open a share, after signing in to Frely: only its owner (default), the owner's Team members, or (only where the platform Owner allows public shares) anyone who has the address. `users` (the users named for it) is chosen only on the owner's web page and arrives with an owner-confirmed share; an agent or the CLI never chooses it. */
export type FolderVisibility = "self" | "team" | "link" | "users";
export const FOLDER_VISIBILITIES: readonly FolderVisibility[] = ["self", "team", "link"];

/** The owner's one-time approval for a share, as the daemon hands it to whoever must show the link (a terminal, or an AI client to pass on). */
export interface ShareApprovalInfo {
  readonly approvalUrl: string;
  readonly approvalCode: string;
  readonly expiresAt?: string;
  readonly summary?: string;
  /** How the call is repeated after approval: with the approval code (a confirmation) or as-is (a permission grant). */
  readonly then?: "repeat" | "repeat_with_approval_code";
}

export interface ShareCreateInput {
  ttlSeconds?: number;
  /** Shown on the approval page. For an agent-started http share the daemon builds it around the exact `127.0.0.1:<port>` target. */
  label?: string;
  folderLabel?: string;
  folderPath?: string;
  folderDays?: number;
  folderVisibility?: FolderVisibility;
  visibility?: FolderVisibility;
  /** A confirmation already asked for (a pending share resumed after a daemon restart): wait for its decision, then repeat `shares.create` with this code. */
  approvalCode?: string;
  /** Called as soon as the approval link is known, before the wait, so the caller can return it instead of blocking on the owner. */
  onApproval?: (approval: ShareApprovalInfo) => void | Promise<void>;
}

/** The owner approved the share, but the relay session limit was full: nothing is live and nothing failed; the share is saved inactive and can be activated once a session is freed, without a new approval. */
export interface ShareInactive {
  readonly status: "inactive";
  readonly reason: "session_limit";
  readonly limit?: number;
  readonly activeSessions?: number;
  /** The lifetime the owner picked on the approval page, so activation opens the share for exactly that long. */
  readonly ttlSeconds?: number;
  readonly message?: string;
}

export function isShareInactive(value: ShareGrant | ShareInactive): value is ShareInactive {
  return (value as ShareInactive).status === "inactive";
}

export interface ShareControl {
  create(input: ShareCreateInput): Promise<ShareGrant | ShareInactive>;
  heartbeat(sessionId: string): Promise<ShareHeartbeat>;
  revoke(sessionId: string): Promise<void>;
}

/** The owner did not approve the share (denied, expired, revoked, already used, or still unanswered when the wait ran out). */
export class ShareApprovalError extends Error {
  constructor(readonly status: "denied" | "expired" | "revoked" | "used" | "pending", message: string) {
    super(message);
    this.name = "ShareApprovalError";
  }
}

type CallResult = { isError?: boolean; content?: unknown; structuredContent?: unknown; [key: string]: unknown };

/** Test seam: how a refused (`invalid_token`) call gets a controller on a freshly refreshed login. */
export interface ShareCreateDeps {
  reopen?: () => Promise<Pick<Controller, "call"> & { close?: () => Promise<void> }>;
}

/** The approval half of a confirm-level account operation: a code already asked for, and a listener for the link as soon as it exists. */
export interface ConfirmOperationInput {
  /** A confirmation already asked for (a pending share resumed after a daemon restart, or a claim the web page confirmed): wait for its decision, then repeat the operation with this code. */
  approvalCode?: string;
  /** Called as soon as the approval link is known, before the wait, so the caller can return it instead of blocking on the owner. */
  onApproval?: (approval: ShareApprovalInfo) => void | Promise<void>;
}

export interface ConfirmOperationMessages {
  /** What the approval is for, as in "The share approval expired…": a noun phrase such as "share" or "service registration". */
  noun: string;
  /** What did not happen, as in "The share was not created." */
  notDone: string;
  /** How to ask again after a denial, appended to "was not approved (denied).". */
  retry: string;
  /** Failure prefix, as in "Frely could not open the share". */
  failure: string;
}

/**
 * Runs one confirm-level account operation (`shares.create`, `services.register`) through `frely_api_call`: the first call answers with an
 * approval code and link, this waits for the owner's decision with the shared approval wait, then repeats the call once with the same
 * approval code and returns its structured result (or its text result parsed as JSON). `onApproval` hears the link before the wait (the
 * daemon's pending share returns it at once and keeps waiting in the background); a resumed or claimed approval passes its `approvalCode`
 * and skips straight to the wait. A denied or expired approval is a `ShareApprovalError` and the operation is never repeated, so nothing is
 * created without the owner's confirmation — there is no bearer-token path around this for agent- or web-initiated shares.
 */
export async function runConfirmOperation(controller: Pick<Controller, "call">, tool: string, args: Record<string, unknown>, input: ConfirmOperationInput, messages: ConfirmOperationMessages, write: (text: string) => void = (text) => { process.stderr.write(text); }, deps: ShareCreateDeps = {}): Promise<unknown> {
  // The login's FrelyMCP side token lives only as long as the login access token (minutes), and the approval wait can outlast
  // it. A refusal then arrives as an `invalid_token` tool result, not an HTTP 401, so the transport's refresh never fires.
  // The refusal happens before the cloud handler runs, so the approval is not consumed: refresh the login, swap in a fresh
  // controller, and repeat the very same call (same approval code) once.
  let active: Pick<Controller, "call"> = controller;
  const reopened: Array<{ close?: () => Promise<void> }> = [];
  const reopen = async (): Promise<void> => {
    const fresh = await (deps.reopen ?? openFreshController)();
    reopened.push(fresh);
    active = fresh;
  };
  try {
    return await confirmOperation({
      call: async (arguments_) => {
        const attempt = () => active.call("frely_api_call", { tool, arguments: arguments_ }) as Promise<CallResult>;
        const result = await attempt();
        if (!isInvalidToken(result)) return result;
        try { await reopen(); }
        catch (error) { throw new Error(`${operationFailure(result, messages)} Refreshing the login failed: ${error instanceof Error ? error.message : String(error)}`); }
        return attempt();
      },
      wait: async (approvalCode, budgetMs) => {
        // The side token lives minutes while the approval may wait two hours: each refusal refreshes the
        // login and keeps waiting with whatever budget remains, until the owner decides or it runs out.
        const deadline = Date.now() + budgetMs;
        for (;;) {
          const outcome = await waitForApproval(active, { code: approvalCode }, Math.max(deadline - Date.now(), 0));
          if (outcome.status !== "error" || !isInvalidTokenText(outcome.message) || Date.now() >= deadline) return outcome;
          try { await reopen(); } catch { return outcome; }
        }
      },
    }, args, input, messages, write);
  } finally {
    for (const fresh of reopened) await fresh.close?.().catch(() => undefined);
  }
}

interface ConfirmOperationChannel {
  call(arguments_: Record<string, unknown>): Promise<CallResult>;
  wait(approvalCode: string, budgetMs: number): Promise<Awaited<ReturnType<typeof waitForApproval>>>;
}

async function confirmOperation(channel: ConfirmOperationChannel, args: Record<string, unknown>, input: ConfirmOperationInput, messages: ConfirmOperationMessages, write: (text: string) => void): Promise<unknown> {
  const call = channel.call;
  const waitAndRepeat = async (approval: ShareApprovalInfo): Promise<CallResult> => {
    const expires = approval.expiresAt ? Date.parse(approval.expiresAt) : NaN;
    const budget = Math.min(Number.isFinite(expires) ? expires - Date.now() : APPROVAL_WAIT_MS, APPROVAL_WAIT_MAX_MS);
    const outcome = await channel.wait(approval.approvalCode, Math.max(budget, 0));
    if (outcome.status === "error") throw new Error(failureText(outcome.message) || `The ${messages.noun} approval could not be checked.`);
    if (outcome.status !== "approved") {
      const status = outcome.status === "pending" ? "expired" : outcome.status;
      throw new ShareApprovalError(status, status === "expired"
        ? `The ${messages.noun} approval expired before the owner approved it. ${messages.notDone}`
        : `The ${messages.noun} was not approved (${status}). ${messages.retry}`);
    }
    return call(approval.then === "repeat" ? args : { ...args, approvalCode: approval.approvalCode });
  };
  let result: CallResult;
  if (input.approvalCode) {
    // Resumed after a restart, or claimed after the web page confirmed it: wait for that decision and repeat with its code.
    result = await waitAndRepeat({ approvalCode: input.approvalCode, approvalUrl: "" });
  } else {
    result = await call(args);
  }
  // At most two approval rounds: a permission can lead to a confirmation on an older relay, and that confirmation is the last.
  for (let round = 0; round < 2; round++) {
    const approval = approvalFromResult(result);
    if (!approval) break;
    await input.onApproval?.(approval);
    const hint = permissionHint(result);
    if (hint) write(hint + `\nWaiting for your approval (up to 2 hours); the ${messages.noun} starts by itself once you approve.\n`);
    result = await waitAndRepeat(approval);
  }
  if (result.isError === true) throw new Error(operationFailure(result, messages));
  const text = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>).find((part) => part.type === "text")?.text : undefined;
  return result.structuredContent ?? (typeof text === "string" ? JSON.parse(text) : null);
}

/**
 * Opens the share through the account operation `shares.create` (see `runConfirmOperation`). Heartbeat and revoke of the running session
 * use Frely's share route as the signed-in user.
 */
export async function createShareViaApproval(controller: Pick<Controller, "call">, input: ShareCreateInput & { deviceId: string }, write: (text: string) => void = (text) => { process.stderr.write(text); }, deps: ShareCreateDeps = {}): Promise<ShareGrant | ShareInactive> {
  const args: Record<string, unknown> = { deviceId: input.deviceId,
    ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.folderLabel !== undefined ? { folderLabel: input.folderLabel } : {}),
    ...(input.folderPath !== undefined ? { folderPath: input.folderPath } : {}),
    ...(input.folderDays !== undefined ? { folderDays: input.folderDays } : {}),
    ...(input.folderVisibility !== undefined ? { folderVisibility: input.folderVisibility } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}) };
  const value = await runConfirmOperation(controller, "shares.create", args, input, {
    noun: "share", notDone: "The share was not created.",
    retry: "Run frely service share --type http again and approve it in your browser.",
    failure: "Frely could not open the share",
  }, write, deps);
  const record = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (record?.status === "inactive" && record.reason === "session_limit") {
    return {
      status: "inactive", reason: "session_limit",
      ...(typeof record.limit === "number" ? { limit: record.limit } : {}),
      ...(typeof record.activeSessions === "number" ? { activeSessions: record.activeSessions } : {}),
      ...(typeof record.ttlSeconds === "number" ? { ttlSeconds: record.ttlSeconds } : {}),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
    };
  }
  return parseShareGrant(value);
}

/** The approval a confirm-level refusal asks for, structured; null for any other result. */
function approvalFromResult(result: CallResult): ShareApprovalInfo | null {
  if (result.isError !== true || !Array.isArray(result.content)) return null;
  for (const part of result.content as Array<{ type?: unknown; text?: unknown }>) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    try {
      const error = (JSON.parse(part.text) as { error?: Record<string, unknown> }).error;
      if (!error || (error.code !== "confirmation_required" && error.code !== "permission_required")) continue;
      const approval = approvalOf(error);
      if (approval) return { approvalUrl: approval.url, approvalCode: approval.code, ...(approval.expiresAt ? { expiresAt: approval.expiresAt } : {}), ...(approval.summary ? { summary: approval.summary } : {}), then: approval.then };
    } catch { /* Not a JSON failure. */ }
  }
  return null;
}

interface ShareError { code?: string; message?: string; requestId?: string }

/** The structured `{ error: { code, message, requestId } }` a cloud call failure carries, from its text or structured content. */
function errorOf(result: CallResult): ShareError | null {
  const text = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>).find((part) => part.type === "text")?.text : undefined;
  return errorOfPayload(result.structuredContent) ?? (typeof text === "string" ? errorOfText(text) : null);
}

function errorOfText(text: string): ShareError | null {
  try { return errorOfPayload(JSON.parse(text) as unknown); } catch { return null; }
}

function errorOfPayload(payload: unknown): ShareError | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const root = payload as { error?: unknown; requestId?: unknown };
  if (!root.error || typeof root.error !== "object" || Array.isArray(root.error)) return null;
  const error = root.error as { code?: unknown; message?: unknown; requestId?: unknown };
  const requestId = typeof error.requestId === "string" ? error.requestId : typeof root.requestId === "string" ? root.requestId : undefined;
  return {
    ...(typeof error.code === "string" ? { code: error.code } : {}),
    ...(typeof error.message === "string" ? { message: error.message } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

/** True when Frely refused the login's side token before the cloud handler ran: the approval was not consumed. */
function isInvalidToken(result: CallResult): boolean {
  return result.isError === true && errorOf(result)?.code === "invalid_token";
}

function isInvalidTokenText(text: string): boolean {
  return errorOfText(text)?.code === "invalid_token";
}

/** `invalid_token (request req_…): OAuth access token is invalid…` — the code and correlation ID stay visible in `list`. */
function describeError(error: ShareError): string {
  const head = error.code ? `${error.code}${error.requestId ? ` (request ${error.requestId})` : ""}` : "";
  if (head && error.message) return `${head}: ${error.message}`;
  return head || error.message || "";
}

/** A failure message that may be the structured error JSON, shown as `code (request …): message`; plain text passes through. */
function failureText(message: string): string {
  const error = errorOfText(message);
  return error ? describeError(error) || message : message;
}

function operationFailure(result: CallResult, messages: ConfirmOperationMessages): string {
  const error = errorOf(result);
  if (error?.code === "confirmation_required") return `The ${messages.noun} was not approved. ${messages.retry}`;
  if (error && (error.code || error.message)) return describeError(error);
  const text = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>).find((part) => part.type === "text")?.text : undefined;
  return typeof text === "string" && text.trim().length > 0 ? `${messages.failure}: ${text.trim()}` : `${messages.failure}.`;
}

export async function accountShareControl(): Promise<ShareControl> {
  const device = await ensureDevice();
  const call = await accountRelayCaller(SHARES_PATH);
  return {
    async create(input) {
      const controller = await openController();
      try { return await createShareViaApproval(controller, { ...input, deviceId: device.deviceId }, input.onApproval ? () => undefined : undefined); }
      finally { await controller.close().catch(() => undefined); }
    },
    async heartbeat(sessionId) {
      const value = await call({ action: "heartbeat", sessionId });
      if (!value || typeof value !== "object" || typeof (value as { active?: unknown }).active !== "boolean") throw new Error("Frely returned an invalid share status.");
      return value as ShareHeartbeat;
    },
    async revoke(sessionId) { await call({ action: "revoke", sessionId }); },
  };
}

/** A POST helper for one of Frely's device-relay routes, signed in as the user. */
export async function accountRelayCaller(path: string): Promise<(body: Record<string, unknown>) => Promise<unknown>> {
  const auth = await requireLogin();
  return async (body) => {
    const response = await relayFetch(auth.config.relayUrl, auth.credential, path, { method: "POST", body: JSON.stringify(body) });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(publicError(payload, response.status));
    return payload;
  };
}

async function relayFetch(relayUrl: string, credential: AuthCredential, path: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS); timer.unref?.();
  try {
    return await fetch(`${relayUrl}${path}`, { ...init, signal: controller.signal, redirect: "error", headers: { accept: "application/json", origin: relayUrl, "content-type": "application/json", ...(credential.scheme === "bearer" ? { authorization: `Bearer ${credential.value}` } : { cookie: credential.value }) } });
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Frely share request timed out.");
    throw error;
  } finally { clearTimeout(timer); }
}

function publicError(payload: unknown, status: number): string {
  const root = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const error = root.error && typeof root.error === "object" && !Array.isArray(root.error) ? root.error as Record<string, unknown> : root;
  return typeof error.message === "string" ? error.message : `Frely share request failed with HTTP ${status}.`;
}
