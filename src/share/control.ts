import { requireLogin, type AuthCredential } from "../auth.js";
import { isInteractiveTerminal, permissionHint, rerunAfterApproval } from "../cloud.js";
import { openController, type Controller } from "../controller/client.js";
import { waitForApproval } from "../controller/approval-wait.js";
import { ensureDevice } from "../device/control.js";
import { parseShareGrant, type ShareGrant } from "./frpc-config.js";

const TIMEOUT_MS = 20_000;
const SHARES_PATH = "/api/user/device-relay/shares";

export interface ShareHeartbeat { readonly active: boolean; readonly reason?: string; readonly remainingBytes: number; readonly expiresAt: string }

/** Who may open a share, after signing in to Frely: only its owner (default), the owner's Team members, or (only where the platform Owner allows public shares) anyone who has the address. */
export type FolderVisibility = "self" | "team" | "link";
export const FOLDER_VISIBILITIES: readonly FolderVisibility[] = ["self", "team", "link"];

export interface ShareControl {
  create(input: { ttlSeconds?: number; folderLabel?: string; folderPath?: string; folderDays?: number; folderVisibility?: FolderVisibility; visibility?: FolderVisibility }): Promise<ShareGrant>;
  heartbeat(sessionId: string): Promise<ShareHeartbeat>;
  revoke(sessionId: string): Promise<void>;
}

type CallResult = { isError?: boolean; content?: unknown; structuredContent?: unknown; [key: string]: unknown };

/**
 * Opens the share through the account operation `shares.create`: like every confirm-level operation it needs the owner's one-time
 * approval, so the first call answers with an approval code and link, and this waits for the decision with the shared approval wait and then
 * repeats the call once. Heartbeat and revoke of the running session use Frely's share route as the signed-in user.
 */
export async function createShareViaApproval(controller: Pick<Controller, "call">, input: { deviceId: string; ttlSeconds?: number; folderLabel?: string; folderPath?: string; folderDays?: number; folderVisibility?: FolderVisibility; visibility?: FolderVisibility }, write: (text: string) => void = (text) => { process.stderr.write(text); }): Promise<ShareGrant> {
  const args: Record<string, unknown> = { deviceId: input.deviceId, ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}), ...(input.folderLabel !== undefined ? { folderLabel: input.folderLabel } : {}), ...(input.folderPath !== undefined ? { folderPath: input.folderPath } : {}), ...(input.folderDays !== undefined ? { folderDays: input.folderDays } : {}), ...(input.folderVisibility !== undefined ? { folderVisibility: input.folderVisibility } : {}), ...(input.visibility !== undefined ? { visibility: input.visibility } : {}) };
  const call = (arguments_: Record<string, unknown>) => controller.call("frely_api_call", { tool: "shares.create", arguments: arguments_ }) as Promise<CallResult>;
  let result = await call(args);
  const hint = permissionHint(result);
  if (hint) {
    write(hint + "\nWaiting for your approval (up to 10 minutes); the share starts by itself once you approve.\n");
    result = await rerunAfterApproval(result, call, args, (ref, timeoutMs) => waitForApproval(controller, ref, timeoutMs));
  }
  if (result.isError === true) throw new Error(shareFailure(result));
  const text = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>).find((part) => part.type === "text")?.text : undefined;
  return parseShareGrant(result.structuredContent ?? (typeof text === "string" ? JSON.parse(text) : null));
}

/** Every share failure names Frely's error code and its reason, so the owner can tell what went wrong. */
function shareFailure(result: CallResult): string {
  const text = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>).find((part) => part.type === "text")?.text : undefined;
  let code: string | undefined, reason: string | undefined;
  try {
    const error = (JSON.parse(String(text)) as { error?: { code?: unknown; message?: unknown } }).error;
    if (typeof error?.code === "string") code = error.code;
    if (typeof error?.message === "string" && error.message.trim().length > 0) reason = error.message.trim();
  } catch { /* Not a JSON failure: Frely answered in plain text. */ }
  if (code === undefined && reason === undefined && typeof text === "string" && text.trim().length > 0) reason = text.trim();
  if (code === "confirmation_required") return "The share was not approved (confirmation_required). Run frely service share --type http again and approve it in your browser.";
  return describeFailure("Frely could not open the share", code, reason);
}

/** "<what> (<code>): <reason>", leaving out what Frely did not send. */
export function describeFailure(what: string, code: string | undefined, reason: string | undefined): string {
  return `${what} (${code ?? "no error code"}): ${reason ?? "Frely gave no reason."}`;
}

export async function accountShareControl(): Promise<ShareControl> {
  const device = await ensureDevice();
  const call = await accountRelayCaller(SHARES_PATH);
  return {
    async create(input) {
      const controller = await openController();
      try { return await createShareViaApproval(controller, { deviceId: device.deviceId, ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}), ...(input.folderLabel !== undefined ? { folderLabel: input.folderLabel } : {}), ...(input.folderPath !== undefined ? { folderPath: input.folderPath } : {}), ...(input.folderDays !== undefined ? { folderDays: input.folderDays } : {}), ...(input.folderVisibility !== undefined ? { folderVisibility: input.folderVisibility } : {}), ...(input.visibility !== undefined ? { visibility: input.visibility } : {}) }); }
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
  const code = typeof error.code === "string" ? `HTTP ${status}, ${error.code}` : `HTTP ${status}`;
  return describeFailure("Frely share request failed", code, typeof error.message === "string" && error.message.trim().length > 0 ? error.message.trim() : undefined);
}
