/**
 * A JSON-RPC session with FrelyMCP that costs no handshake of its own.
 *
 * The relay keeps no MCP session: it answers `tools/list` and `tools/call` with no `initialize` before them and issues no session id. So a
 * client that already knows what it wants can send the call straight away, and every call after the first rides the same keep-alive
 * connection. The SDK client does an `initialize` round trip and a `notifications/initialized` one first, on a connection of its own, which is
 * most of the fixed cost of one short command from far away. `initialize` is only sent when the server's own instructions are asked for.
 */

const PROTOCOL_VERSION = "2025-06-18";

/** The server answered with a JSON-RPC error, as opposed to a tool result that says it failed. */
export class McpRequestError extends Error {
  constructor(message: string, readonly code: number | undefined) { super(message); this.name = "McpRequestError"; }
}

export interface FastMcpSessionOptions {
  /** The MCP endpoint. */
  url: string;
  /** `fetch` that carries the credential and renews it; keeps the connection alive between calls. */
  fetch: typeof fetch;
  clientName: string;
  clientVersion: string;
}

interface RpcMessage { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } }

export class FastMcpSession {
  private nextId = 1;
  private handshake: Promise<string | undefined> | undefined;

  constructor(private readonly options: FastMcpSessionOptions) {}

  /** One request and its answer. */
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.options.fetch(this.options.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new McpRequestError(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`, undefined);
    }
    const message = await readMessage(response, id);
    if (message.error) throw new McpRequestError(typeof message.error.message === "string" ? message.error.message : "Request failed", typeof message.error.code === "number" ? message.error.code : undefined);
    return message.result;
  }

  /** The server's own instructions. This is the one thing that needs `initialize`, so it is sent once, and only when asked for. */
  instructions(): Promise<string | undefined> {
    this.handshake ??= this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: this.options.clientName, version: this.options.clientVersion } })
      .then((result) => {
        void this.options.fetch(this.options.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }).then((reply) => reply.body?.cancel()).catch(() => undefined);
        const text = (result as { instructions?: unknown } | null)?.instructions;
        return typeof text === "string" ? text : undefined;
      });
    return this.handshake;
  }
}

/** The answer to request `id`, from a plain JSON body or from an event stream that may carry notifications before it. */
async function readMessage(response: Response, id: number): Promise<RpcMessage> {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream")) {
    const body = await response.json() as RpcMessage;
    if (!body || typeof body !== "object") throw new McpRequestError("The server answered with something that is not JSON-RPC.", undefined);
    return body;
  }
  for (const block of (await response.text()).split(/\r?\n\r?\n/u)) {
    const data = block.split(/\r?\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /u, "")).join("\n");
    if (!data) continue;
    let message: RpcMessage;
    try { message = JSON.parse(data) as RpcMessage; } catch { continue; }
    if (message.id === id && ("result" in message || "error" in message)) return message;
  }
  throw new McpRequestError("The event stream ended without an answer.", undefined);
}
