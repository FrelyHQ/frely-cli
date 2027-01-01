import { VERSION } from "../version.js";
import { FastMcpSession, McpRequestError } from "./fast-session.js";
import { frelyMcpUrl, openVerificationUrl, readConfig, refreshLoginCredential, requireLogin } from "../auth.js";

export type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown; [key: string]: unknown };

/** The exit codes of the device commands. */
export const EXIT = { ok: 0, cli: 1, tool: 2, approval: 3, auth: 4, offline: 5, limit: 6 } as const;

/** A failure with the exit code the command ends with. */
export class ControllerError extends Error {
  constructor(message: string, readonly exitCode: number) { super(message); this.name = "ControllerError"; }
}

const MCP_TIMEOUT_MS = 15_000;
/** An approval action=status with wait=true is held by the server for up to 50 seconds; the request must outlast that hold. */
const MCP_WAIT_TIMEOUT_MS = 65_000;

/** A FreyMCP connection as the CLI uses it: the login's own token, no separate sign-in. */
export interface LoginMcpSession {
  mcpUrl: string;
  mcpToken: string;
}

/** What asking the owner to turn this computer's controller on needs; replaced in tests. */
export interface ControllerRequestDeps {
  /** This computer's id and the Frely web address, as the login recorded them. */
  config(): Promise<{ deviceId: string | undefined; relayUrl: string }>;
  /** Refreshes the login once; the new credential carries the FrelyMCP token as soon as the owner enabled the controller. */
  refresh(): Promise<{ mcpUrl: string; mcpToken: string | undefined }>;
  open(url: string): void;
  write(text: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const CONTROLLER_WAIT_MS = 2 * 3_600_000;
const CONTROLLER_POLL_MS = 5_000;

const defaultRequestDeps: ControllerRequestDeps = {
  config: async () => { const config = await readConfig(); return { deviceId: config.deviceId, relayUrl: config.relayUrl }; },
  refresh: async () => { const { config, credential } = await refreshLoginCredential(); return { mcpUrl: frelyMcpUrl(config.instance), mcpToken: credential.mcpToken }; },
  open: openVerificationUrl,
  write: (text) => { process.stderr.write(text); },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
};

/**
 * A computer's CLI signs in as a controlled end only. A command that needs to act as a controller asks the owner once: it prints (and opens) the page
 * where the owner turns this computer's controller on, then waits for the FrelyMCP token to appear on a login refresh. Not approved in time: exit code 3.
 */
export async function requestControllerAccess(deps: ControllerRequestDeps = defaultRequestDeps): Promise<LoginMcpSession> {
  const { deviceId, relayUrl } = await deps.config();
  if (!deviceId) throw new ControllerError("This computer needs a fresh sign-in to control your Frely devices. Run `frely login` again.", EXIT.auth);
  const url = new URL("/user/device", relayUrl);
  url.searchParams.set("enableController", deviceId);
  deps.write(`This computer is not a controller yet. Turn it on in your browser (it needs your confirmation):\n  ${url.toString()}\nWaiting for you to approve; this command continues by itself.\n`);
  deps.open(url.toString());
  const deadline = deps.now() + CONTROLLER_WAIT_MS;
  while (deps.now() < deadline) {
    await deps.sleep(CONTROLLER_POLL_MS);
    const next = await deps.refresh();
    if (next.mcpToken) return { mcpUrl: next.mcpUrl, mcpToken: next.mcpToken };
  }
  throw new ControllerError(`The controller was not turned on in time. Open ${url.toString()}, approve it, then run the command again.`, EXIT.approval);
}

/**
 * The login's FreyMCP side of the OAuth credential. The machine's connection needs the token minted beside the login access token. A computer whose
 * controller the owner has not turned on has none: the command asks the owner to turn it on and waits (see `requestControllerAccess`).
 */
export async function loginMcpSession(): Promise<LoginMcpSession> {
  const { config, credential } = await requireLogin();
  if (!credential.mcpToken) return requestControllerAccess();
  return { mcpUrl: frelyMcpUrl(config.instance), mcpToken: credential.mcpToken };
}

/** A refused FreyMCP token is replaced by refreshing the login, which mints a fresh side token for this machine; none means the owner turned the controller off. */
async function refreshLoginMcpSession(): Promise<LoginMcpSession> {
  const { config, credential } = await refreshLoginCredential();
  if (!credential.mcpToken) return requestControllerAccess();
  return { mcpUrl: frelyMcpUrl(config.instance), mcpToken: credential.mcpToken };
}

/** True for an approval action=status call with wait=true, which the server holds open for up to 50 seconds before it answers. */
export function holdsForWait(body: unknown): boolean {
  if (typeof body !== "string" || !body.includes("\"approval\"")) return false;
  try {
    const messages = JSON.parse(body) as unknown;
    return (Array.isArray(messages) ? messages : [messages]).some((message) => {
      const params = (message as { params?: { name?: unknown; arguments?: { action?: unknown; wait?: unknown } } } | null)?.params;
      return params?.name === "approval" && params.arguments?.action === "status" && params.arguments?.wait === true;
    });
  } catch { return false; }
}

/** `fetch` for the FreyMCP transport: every request carries the login's MCP side token. A refused token is refreshed once and the request sent again. */
export function mcpFetch(initial: LoginMcpSession, options: { refresh?: (session: LoginMcpSession) => Promise<LoginMcpSession> } = {}): { fetch: typeof fetch; session(): LoginMcpSession } {
  let session = initial;
  const refresh = options.refresh ?? refreshLoginMcpSession;
  const send = async (input: string | URL | Request, init: RequestInit | undefined) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${session.mcpToken}`);
    // The transport's own signal (aborted when the connection is closed) must still reach the request, or a stream it left open keeps the process alive until the timeout.
    const timeout = AbortSignal.timeout(holdsForWait(init?.body) ? MCP_WAIT_TIMEOUT_MS : MCP_TIMEOUT_MS);
    return fetch(input, { ...init, headers, redirect: "error", signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  };
  return {
    session: () => session,
    fetch: async (input, init) => {
      let response = await send(input, init);
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        session = await refresh(session);
        response = await send(input, init);
        if (response.status === 401) throw new ControllerError("The server did not accept this computer's device connection. Run `frely login` again.", EXIT.auth);
      }
      return response;
    },
  };
}

export interface Controller {
  /** The server's own instructions (how to use the tools), printed first by `frely api list`. */
  /** The server's instructions; asking for them is the only thing that sends `initialize`. */
  instructions(): string | undefined | Promise<string | undefined>;
  tools(): Promise<Array<{ name: string; description?: string | undefined; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean | undefined } | undefined }>>;
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/**
 * Opens this computer's FreyMCP connection on the login's own credential. There is no separate controller sign-in: the same
 * `frely login` that owns the account also names this machine, and the connection appears in the web console under that machine.
 */
export async function openController(): Promise<Controller> {
  return connectController(await loginMcpSession());
}

/**
 * A controller on a login refreshed right now, whatever the stored token's remaining life. For a call the server refused as
 * `invalid_token` inside a tool result (the cloud call forwarded by the device relay, where no HTTP 401 reaches `mcpFetch`):
 * the side token minted beside the login access token lives only as long as that token, so a long approval wait outlives it.
 */
export async function openFreshController(): Promise<Controller> {
  return connectController(await refreshLoginMcpSession());
}

async function connectController(session: LoginMcpSession): Promise<Controller> {
  const signed = mcpFetch(session);
  // No handshake: the relay needs no `initialize` before a call, so the first command is its own first request and every later one reuses the
  // connection. A server that cannot be reached shows at the first request, with the same message and exit code the handshake used to give.
  const mcp = new FastMcpSession({ url: session.mcpUrl, fetch: signed.fetch, clientName: "frely-cli", clientVersion: VERSION });
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof ControllerError || error instanceof McpRequestError) throw error;
      throw new ControllerError(`Could not reach FrelyMCP: ${error instanceof Error ? error.message : String(error)}`, EXIT.offline);
    }
  };
  return {
    instructions: () => guard(() => mcp.instructions()),
    async tools() {
      const all: Awaited<ReturnType<Controller["tools"]>> = [];
      let cursor: string | undefined;
      do {
        const page = await guard(() => mcp.request("tools/list", cursor === undefined ? {} : { cursor })) as { tools?: typeof all; nextCursor?: string };
        all.push(...(page.tools ?? []));
        cursor = page.nextCursor;
      } while (cursor && all.length < 1000);
      return all;
    },
    call: (name, args) => guard(() => mcp.request("tools/call", { name, arguments: args })) as Promise<ToolResult>,
    close: async () => undefined,
  };
}

/** The tool's text parts joined, as a person or model would read them. */
export function resultText(result: ToolResult): string {
  const parts = Array.isArray(result.content) ? result.content as Array<{ type?: unknown; text?: unknown }> : [];
  return parts.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n");
}

/** The result as one object: its structured content, else its text when that is a JSON object. */
export function resultData(result: ToolResult): Record<string, unknown> | null {
  if (result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) return result.structuredContent as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(resultText(result));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

export interface Outcome { exitCode: number; /** Why the command did not simply succeed: what to do next, for the output's end. */ note?: string }

/**
 * What a tool result means for the exit code. A pending approval (3) comes with where to approve and the command that waits for it; an
 * offline device (5), a quota (6) and any other tool error (2) keep the server's own words in the output.
 */
export function outcomeOf(result: ToolResult): Outcome {
  const data = resultData(result);
  if (data?.status === "pending" && (typeof data.approveUrl === "string" || typeof data.shortCode === "string")) {
    const code = typeof data.shortCode === "string" ? data.shortCode : null;
    const lines = [`Approval needed${typeof data.device === "string" ? ` on ${data.device}` : ""}.`];
    if (typeof data.approveUrl === "string") lines.push(`Approve here: ${data.approveUrl}`);
    if (code) lines.push(`After the owner approves, or to wait for it in the background: frely device permission wait ${code}`);
    return { exitCode: EXIT.approval, note: lines.join("\n") };
  }
  if (result.isError !== true) return { exitCode: EXIT.ok };
  const error = (data?.error && typeof data.error === "object" ? data.error : null) as { code?: unknown; url?: unknown } | null;
  if (error && (error.code === "permission_required" || error.code === "confirmation_required") && typeof error.url === "string") {
    return { exitCode: EXIT.approval, note: `Approval needed. Approve here: ${error.url}` };
  }
  const text = resultText(result);
  if (/frely link on|device is offline|Offline:/u.test(text)) return { exitCode: EXIT.offline };
  if (error && typeof error.code === "string" && /limit|quota|insufficient/u.test(error.code)) return { exitCode: EXIT.limit };
  return { exitCode: EXIT.tool };
}
