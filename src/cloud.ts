import { readFile, stat } from "node:fs/promises";
import { credentialStore } from "./credential-store.js";
import { inspectAuth, normalizeRelayUrl } from "./auth.js";
import { ApprovalRequiredError, CloudToolError, type Approval } from "./skill/cloud-item.js";
import type { ApprovalOutcome, ApprovalRef } from "./controller/approval-wait.js";
import { openCloudReader, type CloudReader, type DirectResult } from "./cloud/direct.js";

const SERVICE = "frely-cli-cloud-v1";

/**
 * The server's `permission_required` or `confirmation_required` tool failure as a hint, or null for any other result. `style` "api" is for
 * `frely api call`, which has --wait; "install" is for commands that wait by themselves or take no --wait, so it never mentions one.
 */
export function permissionHint(result: object, style: "api" | "install" = "api"): string | null {
  const { isError, content } = result as { isError?: unknown; content?: unknown };
  if (isError !== true || !Array.isArray(content)) return null;
  for (const part of content) {
    const text = (part as { type?: unknown; text?: unknown }).type === "text" ? (part as { text?: unknown }).text : undefined;
    if (typeof text !== "string") continue;
    try {
      const error = (JSON.parse(text) as { error?: { code?: unknown; need?: unknown; group?: unknown; url?: unknown; approvalCode?: unknown; shortCode?: unknown; summary?: unknown } }).error;
      if (typeof error?.url !== "string" || (error.code !== "permission_required" && error.code !== "confirmation_required")) continue;
      const need = error.need === "write" ? "write access" : error.need === "sensitive" ? "sensitive read access" : "read access";
      const url = new URL(error.url);
      if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") continue;
      if (error.code === "confirmation_required") {
        if (typeof error.approvalCode !== "string" || !/^[A-HJ-NP-Z]{8}$/.test(error.approvalCode)) continue;
        const lead = `${typeof error.summary === "string" ? error.summary + "\n" : ""}Approve this in your browser:\n${url.toString()}\nCode: ${error.approvalCode.slice(0, 4)}-${error.approvalCode.slice(4)}`;
        if (style === "install") return `${lead}\nKeep the command running: it continues by itself once the owner approves. If it has already ended, run the same command again.`;
        return `${lead}\nThen run the same call again with "approvalCode":"${error.approvalCode}" added to the input, or add --wait to let the CLI wait and run it once. To wait in the background: frely device permission wait ${error.approvalCode}`;
      }
      const waiting = style === "install" ? "\nAfter the owner grants it, run the same command again."
        : typeof error.shortCode === "string" && /^[A-Za-z]{8}$/.test(error.shortCode) ? `\nTo wait in the background: frely device permission wait ${error.shortCode}, then run the call again (or use --wait).` : "";
      return `This device needs ${need}${typeof error.group === "string" ? " to " + error.group : ""}. Grant it in your browser (passkey or authenticator code required):\n${url.toString()}${waiting}`;
    } catch { /* Not a permission failure. */ }
  }
  return null;
}

type CallResult = { isError?: boolean; content?: unknown; [key: string]: unknown };
/** How long a command that waits for the owner keeps waiting. The server holds a claim confirmation for the same 30 minutes; other approvals expire sooner and cut the wait short. */
export const WAIT_MAX_MS = 30 * 60_000;
const WAIT_DEFAULT_MS = 5 * 60_000;

/** The error object of a failed tool result, or null when the result is not a JSON error. */
function toolError(result: object): { code?: unknown; url?: unknown; approvalCode?: unknown; shortCode?: unknown; expiresAt?: unknown; approval?: unknown; summary?: unknown } | null {
  const { isError, content } = result as { isError?: unknown; content?: unknown };
  if (isError !== true || !Array.isArray(content)) return null;
  for (const part of content) {
    const text = (part as { type?: unknown; text?: unknown }).type === "text" ? (part as { text?: unknown }).text : undefined;
    if (typeof text !== "string") continue;
    try { const error = (JSON.parse(text) as { error?: object }).error; if (error && typeof error === "object") return error; } catch { /* Not JSON. */ }
  }
  return null;
}

/** The approval a refusal asks for: the server's `approval` object, or the older loose fields (`shortCode` / `approvalCode`, `url`) when a server predates it. */
export function approvalOf(error: { code?: unknown; url?: unknown; approvalCode?: unknown; shortCode?: unknown; expiresAt?: unknown; approval?: unknown; summary?: unknown }): Approval | null {
  const named = error.approval as { code?: unknown; url?: unknown; expiresAt?: unknown; summary?: unknown; then?: unknown } | undefined;
  const confirmation = error.code === "confirmation_required";
  const code = typeof named?.code === "string" ? named.code : confirmation ? error.approvalCode : error.shortCode;
  const url = typeof named?.url === "string" ? named.url : error.url;
  if (typeof code !== "string" || !/^[A-Za-z]{8}$/u.test(code) || typeof url !== "string") return null;
  const expiresAt = typeof named?.expiresAt === "string" ? named.expiresAt : typeof error.expiresAt === "string" ? error.expiresAt : undefined;
  const summary = typeof named?.summary === "string" ? named.summary : typeof error.summary === "string" ? error.summary : undefined;
  const then = named?.then === "repeat" || named?.then === "repeat_with_approval_code" ? named.then : confirmation ? "repeat_with_approval_code" : "repeat";
  return { code: code.toUpperCase(), url, ...(expiresAt ? { expiresAt } : {}), ...(summary ? { summary } : {}), then };
}

/**
 * After a `permission_required` or `confirmation_required` refusal: waits for the owner's decision with the one shared wait, then runs the call
 * again exactly once, and only when the approval is `approved`. A denied, expired or already-used approval, or a time-out, gives back the refusal
 * without running anything. A confirmation is repeated with the same approvalCode; the server lets it through once. The repeat is never retried,
 * so a write whose outcome was lost is not replayed (it is reported as it came back).
 */
export async function rerunAfterApproval(first: CallResult, call: (input: Record<string, unknown>) => Promise<CallResult>, input: Record<string, unknown>,
  wait: (ref: ApprovalRef, timeoutMs: number) => Promise<ApprovalOutcome>, now: () => number = Date.now,
  /** What to say when the owner has not answered by the end of the wait; a command that takes no --wait says to run it again. */
  stillWaiting = "Still waiting for the owner. Run the same command with --wait to keep waiting.",
  /** Called with the new refusal when an approved permission is followed by a confirmation (an older relay asks for both), before that one is waited for too. */
  onChained?: (next: CallResult) => void): Promise<CallResult> {
  const start = toolError(first);
  if (!start || (start.code !== "permission_required" && start.code !== "confirmation_required")) return first;
  const approvalCode = start.code === "confirmation_required" && typeof start.approvalCode === "string" ? start.approvalCode : undefined;
  const shortCode = start.code === "permission_required" && typeof start.shortCode === "string" ? start.shortCode : undefined;
  const code = approvalCode ?? shortCode;
  if (!code) return first;
  const expires = typeof start.expiresAt === "string" || typeof start.expiresAt === "number" ? new Date(start.expiresAt).getTime() : NaN;
  const budget = Math.min(Number.isFinite(expires) ? expires - now() : WAIT_DEFAULT_MS, WAIT_MAX_MS);
  const outcome = await wait({ code }, Math.max(budget, 0));
  if (outcome.status !== "approved") {
    process.stderr.write(outcome.status === "used" ? "This approval was already used for a call; not repeating it. Check that call's result.\n"
      : outcome.status === "pending" ? stillWaiting + "\n"
      : outcome.status === "error" ? outcome.message + "\n" : `The request was ${outcome.status}.\n`);
    return first;
  }
  const again = await call(approvalCode ? { ...input, approvalCode } : input);
  // At most one chained wait: only a permission can lead to a confirmation, and the confirmation's own repeat is the last.
  if (shortCode && toolError(again)?.code === "confirmation_required") {
    onChained?.(again);
    return rerunAfterApproval(again, call, input, wait, now, stillWaiting);
  }
  return again;
}

export const API_USAGE = `Frely API — call your Frely account's business operations (keys, credits, orders, Creator items…).
  frely api list [--group <name>] [--json]
  frely api describe <tool>
  frely api call <tool> [--json '<object>' | --input <file>] [--wait]

"list" prints the operations grouped by area with a one-line description each; add --json for the full tool list.
Other results are JSON. The first write to a group asks you to approve it for this computer in your browser;
without --wait the refusal prints the approval link and exits; run it again after approving.
Calls may create resources or incur usage. Failed writes are never replayed automatically.
A new device may only read non-sensitive data; for anything else the error links to the web
console page where you grant it (passkey or authenticator code required).
With --wait, a call that needs approval prints the link, then blocks until the owner decides and
continues by itself: it returns the real result once approved, or the refusal when denied or expired.
`;
/** What an older CLI kept for its separate Cloud authorization; only read to revoke it on logout. */
interface StoredCloud {
  version: 1;
  resource: string;
  client?: { client_id: string };
  tokens?: { access_token: string; refresh_token?: string };
}

async function cloudIdentity() {
  const account = await inspectAuth();
  const origin = normalizeRelayUrl(account.relayUrl);
  const resource = origin + "/mcp";
  return { origin, resource, userId: account.user?.id, key: resource + "|" + (account.user?.id ?? "cloud") };
}

/** Revokes and forgets the Cloud authorization an older CLI left behind; there is nothing to do on a computer that never had one. */
export async function logoutCloud(): Promise<void> {
  const identity = await cloudIdentity();
  const raw = await credentialStore.getPassword(SERVICE, identity.key);
  if (!raw) return;
  const stored = JSON.parse(raw) as StoredCloud;
  if (stored.resource !== identity.resource) throw new Error("Cloud credential resource mismatch.");
  if (stored.tokens && stored.client) {
    const token = stored.tokens.refresh_token ?? stored.tokens.access_token;
    const response = await fetch(identity.origin + "/api/auth/oauth2/revoke", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: identity.origin },
      body: new URLSearchParams({ client_id: stored.client.client_id, token,
        token_type_hint: stored.tokens.refresh_token ? "refresh_token" : "access_token" }),
    });
    if (!response.ok) throw new Error("Cloud authorization revocation failed. Try again.");
  }
  await credentialStore.deletePassword(SERVICE, identity.key);
}

/** True when a person can finish a browser authorization: both stdin and stderr (where the link is printed) are terminals. */
export function isInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stderr.isTTY === true;
}

interface ListedTool { name: string; description?: string | undefined; annotations?: { readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined } | undefined; _meta?: Record<string, unknown> | undefined }

function firstSentence(text: string | undefined): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  const end = flat.search(/[.。!?](\s|$)/);
  return end === -1 ? flat : flat.slice(0, end + 1);
}

/** Tools grouped by the part of the name before the first dot; the server's `frely/groupSummary` describes each group. */
export function formatApiList(tools: readonly ListedTool[]): string {
  const groups = new Map<string, { summary: string; tools: ListedTool[] }>();
  for (const tool of tools) {
    const dot = tool.name.indexOf(".");
    const group = dot === -1 ? tool.name : tool.name.slice(0, dot);
    const entry = groups.get(group) ?? { summary: "", tools: [] };
    const summary = tool._meta?.["frely/groupSummary"];
    if (typeof summary === "string" && !entry.summary) entry.summary = summary;
    entry.tools.push(tool);
    groups.set(group, entry);
  }
  const lines: string[] = [];
  for (const [group, entry] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(entry.summary ? `${group} — ${entry.summary}` : group);
    for (const tool of entry.tools) {
      const kind = tool.annotations?.destructiveHint === true ? "destructive" : tool.annotations?.readOnlyHint === true ? "read" : "write";
      lines.push(`  ${tool.name} [${kind}] ${firstSentence(tool.description)}`.trimEnd());
    }
    lines.push("");
  }
  lines.push("Details: frely api describe <tool>   Full JSON: frely api list --json");
  return lines.join("\n") + "\n";
}

export async function runApi(args: readonly string[]): Promise<{ value?: unknown; text?: string; failed?: boolean }> {
  const action = args[1] ?? "list";
  if (action === "help" || args[2] === "--help" || args[2] === "-h") return { text: API_USAGE };
  if (!["list", "describe", "call"].includes(action)) throw new Error(API_USAGE);
  const named = action === "describe" || action === "call";
  const name = named ? args[2] : undefined;
  if (named && (!name || !/^[a-zA-Z0-9_.-]{1,128}$/.test(name))) throw new Error("A valid Cloud tool name is required.");
  const options = new Map<string, string>();
  let fullJson = false, wait = false;
  for (let i = named ? 3 : 2; i < args.length; i++) {
    if (action === "list" && args[i] === "--json") { fullJson = true; continue; }
    if (action === "call" && args[i] === "--wait") { wait = true; continue; }
    const option = args[i]!, value = args[++i];
    const allowed = action === "list" ? ["--group"] : action === "call" ? ["--json", "--input"] : [];
    if (!allowed.includes(option) || options.has(option) || value === undefined) throw new Error(API_USAGE);
    options.set(option, value);
  }
  let input: Record<string, unknown> = {};
  if (options.has("--json") && options.has("--input")) throw new Error("Use --json or --input.");
  if (action === "call") {
    let raw = options.get("--json") ?? "{}";
    const file = options.get("--input");
    if (file !== undefined) {
      if ((await stat(file)).size > 512 * 1024) throw new Error("Cloud input exceeds 512 KiB.");
      raw = await readFile(file, "utf8");
    }
    if (Buffer.byteLength(raw) > 512 * 1024) throw new Error("Cloud input exceeds 512 KiB.");
    const value: unknown = JSON.parse(raw);
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Cloud input must be a JSON object.");
    input = value as Record<string, unknown>;
  }
  return runApiDirect({ action, name, options, fullJson, wait, input });
}

/**
 * `frely api` runs on this computer's own login. Reads need nothing more. A write or paid tool is limited by the groups the owner approved for
 * this computer (the server knows the computer by its machine id): without approval the refusal carries a link, and with --wait this command
 * prints it, waits for the owner on the web, and runs the call once. No other computer's connection is ever used for an account write.
 */
async function runApiDirect(request: { action: string; name: string | undefined; options: Map<string, string>; fullJson: boolean; wait: boolean; input: Record<string, unknown> }): Promise<{ value?: unknown; text?: string; failed?: boolean }> {
  const reader = await openCloudReader();
  try {
    if (request.action === "list" || request.action === "describe") {
      const tools = await reader.tools();
      if (request.action === "describe") {
        const tool = tools.find((entry) => entry.name === request.name);
        if (!tool) throw new Error(`No Cloud tool named ${request.name}. Run frely api list.`);
        return { value: tool };
      }
      const group = request.options.get("--group");
      const visible = group ? tools.filter((tool) => tool.name.startsWith(group + ".")) : tools;
      return request.fullJson ? { value: visible } : { text: formatApiList(visible) };
    }
    if (request.wait) {
      const result = await callUntilApproved(reader, request.name!, request.input, { sleep: undefined, now: undefined }, undefined, true);
      return { value: result, failed: result.isError === true };
    }
    const result = await reader.call(request.name!, request.input);
    const hint = permissionHint(result);
    if (hint) process.stderr.write(hint + "\n");
    return { value: result, failed: result.isError === true };
  } finally { await reader.close().catch(() => undefined); }
}

/**
 * Call one Cloud tool for another command (for example skill install). The
 * result is the tool's JSON; a failed call throws CloudToolError with the
 * server's error code. Writes are never retried.
 */
export async function callCloudTool(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  return callCloudToolWith(name, input, { openReader: openCloudReader });
}

/**
 * One Cloud read on the login token alone. It never opens the FrelyMCP controller connection, so it can never ask the owner for an approval:
 * a tool the reader cannot see fails. For work nobody is watching (the background service).
 */
export async function callCloudRead(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reader = await openCloudReader();
  try { return cloudToolResult(await reader.call(name, input), true); }
  finally { await reader.close().catch(() => undefined); }
}

/**
 * Like callCloudTool, for a command that should not hand the owner's approval back to the caller: a write that needs approval prints the
 * link at once, then waits for the owner here (up to 30 minutes) and runs the call once when it is approved. Not approved in time: the same
 * ApprovalRequiredError, so the caller can exit with 3 and say what to run again.
 */
const POLL_MS = 3_000;

interface WaitDeps { sleep?: ((ms: number) => Promise<void>) | undefined; now?: (() => number) | undefined }

/**
 * Calls one tool on this computer's login. While the owner has not yet approved what it needs (a group grant, or this exact call), the same
 * call is repeated: the server hands back the open approval and runs the call once the owner has approved. Each approval is announced once.
 * `bare` leaves out the "run again" advice (for `frely api call --wait`, whose caller prints the result). Returns the last raw result; it is a
 * refusal only when the owner denied it or the wait ran out.
 */
async function callUntilApproved(reader: CloudReader, name: string, input: Record<string, unknown>, deps: WaitDeps, onApproval?: (approval: Approval) => void, bare = false): Promise<DirectResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + WAIT_MAX_MS;
  let announced: string | null = null;
  for (;;) {
    const result = await reader.call(name, input);
    const error = result.isError === true ? toolError(result) : null;
    if (!error || (error.code !== "permission_required" && error.code !== "confirmation_required")) return result;
    const approval = approvalOf(error);
    if (!approval) return result;
    if (announced !== approval.code) {
      announced = approval.code;
      onApproval?.(approval);
      process.stderr.write(`${approval.summary ? approval.summary + "\n" : ""}Approve this in your browser:\n${approval.url}\nCode: ${approval.code.slice(0, 4)}-${approval.code.slice(4)}\n`
        + `Keep this command running (up to ${WAIT_MAX_MS / 60_000} minutes): it continues by itself once the owner approves.${bare ? "" : " If it has already ended, run the same command again."}\n`);
    }
    if (now() >= deadline) return result;
    await sleep(POLL_MS);
  }
}

/**
 * Like callCloudTool, for a command that should not hand the owner's approval back to the caller: a write that needs approval prints the
 * link at once, then waits for the owner here (up to 30 minutes) and runs the call once when it is approved. Not approved in time: the same
 * ApprovalRequiredError, so the caller can exit with 3 and say what to run again. Runs on this computer's login only.
 */
export async function callCloudToolAwaiting(name: string, input: Record<string, unknown>, deps: CloudCallDeps = { openReader: openCloudReader },
  /** Called with the approval as soon as the server asks for it, before this command starts to wait: a host that only reads the first lines of output can show it. */
  onApproval?: (approval: Approval) => void): Promise<Record<string, unknown>> {
  const reader = await deps.openReader();
  try {
    const result = await callUntilApproved(reader, name, input, deps, onApproval);
    try { return cloudToolResult(result, true); }
    catch (error) {
      // This command takes no approval code: an identical rerun reuses the same pending confirmation.
      if (error instanceof ApprovalRequiredError) throw new ApprovalRequiredError(error.code, { ...error.approval, then: "repeat" });
      throw error;
    }
  } finally { await reader.close().catch(() => undefined); }
}

/** The connection a Cloud call needs: this computer's own login (its machine id decides which approved groups apply). */
export interface CloudCallDeps {
  openReader(): Promise<CloudReader>;
  /** Test seams for the approval wait. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function callCloudToolWith(name: string, input: Record<string, unknown>, deps: CloudCallDeps): Promise<Record<string, unknown>> {
  const reader = await deps.openReader();
  try {
    return cloudToolResult(await reader.call(name, input));
  } finally { await reader.close().catch(() => undefined); }
}

/** When asking again can work, in the owner's local time and as minutes from now; undefined when the server gave no usable time. */
export function retryDetail(retryAt: unknown, now: number = Date.now()): string | undefined {
  if (typeof retryAt !== "string") return undefined;
  const at = Date.parse(retryAt);
  if (!Number.isFinite(at)) return undefined;
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return `The owner denied this a moment ago or too many requests are waiting. You can ask again after ${time} (in about ${minutes} min).`;
}

/** One tool result as the calling command needs it: the JSON object on success, CloudToolError(code) on failure. Permission hints go to stderr either way. */
function cloudToolResult(result: DirectResult, hintShown = false): Record<string, unknown> {
  const hint = permissionHint(result, "install");
  if (hint && !hintShown) process.stderr.write(hint + "\n");
  const text = Array.isArray(result.content) ? (result.content as Array<{ type?: unknown; text?: unknown }>).find(part => part.type === "text")?.text : undefined;
  if (result.isError === true) {
    const refusal = toolError(result);
    if (refusal && (refusal.code === "permission_required" || refusal.code === "confirmation_required")) {
      const approval = approvalOf(refusal);
      if (approval) throw new ApprovalRequiredError(refusal.code, approval);
    }
    let code = "operation_failed", detail: string | undefined;
    let fields: Record<string, unknown> | undefined;
    try {
      const error = (JSON.parse(String(text)) as { error?: { code?: unknown; retryAt?: unknown; message?: unknown; detail?: unknown } }).error;
      if (error && typeof error === "object") fields = error as Record<string, unknown>;
      if (typeof error?.code === "string") code = error.code;
      if (code === "confirmation_limited") detail = retryDetail(error?.retryAt);
      // The server's own sentence, when it gave one, beats a bare code (DESIGN §12).
      else if (typeof error?.message === "string" && error.message.trim() !== "" && error.message !== code) detail = error.message;
      else if (typeof error?.detail === "string" && error.detail.trim() !== "") detail = error.detail;
    } catch { /* Keep the generic code. */ }
    throw new CloudToolError(code, detail, fields);
  }
  const value: unknown = result.structuredContent ?? (typeof text === "string" ? JSON.parse(text) : null);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CloudToolError("invalid_operation_output");
  return value as Record<string, unknown>;
}
