import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { FastMcpSession, McpRequestError } from "./fast-session.js";

interface Seen { method: string; accept: string | undefined }

async function relay(answer: (message: { id?: number; method: string; params?: unknown }) => { status?: number; type?: string; body: string }): Promise<{ server: Server; url: string; seen: Seen[]; connections: () => number }> {
  const seen: Seen[] = [];
  let connections = 0;
  const server = createServer(async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params?: unknown };
    seen.push({ method: message.method, accept: request.headers.accept });
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    const reply = answer(message);
    response.writeHead(reply.status ?? 200, { "content-type": reply.type ?? "application/json" }).end(reply.body);
  });
  server.on("connection", () => { connections++; });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen, connections: () => connections };
}

const session = (url: string) => new FastMcpSession({ url, fetch, clientName: "test", clientVersion: "1" });
const ok = (message: { id?: number }, result: unknown) => ({ body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) });

test("twenty calls send no initialize and reuse pooled connections", async () => {
  const { server, url, seen, connections } = await relay((message) => ok(message, { content: [{ type: "text", text: "ok" }] }));
  try {
    const mcp = session(url);
    for (let i = 0; i < 20; i++) await mcp.request("tools/call", { name: "list_devices", arguments: {} });
    assert.equal(seen.length, 20);
    assert.ok(seen.every((entry) => entry.method === "tools/call"));
    // Undici may open a second pooled socket while the first is being released; the point is reuse, not one socket per call.
    assert.ok(connections() <= 2, `expected pooled reuse, got ${connections()} connections`);
    assert.match(seen[0]!.accept ?? "", /application\/json/u);
  } finally { server.closeAllConnections(); server.close(); }
});

test("instructions send initialize once, however often they are asked for", async () => {
  const { server, url, seen } = await relay((message) => ok(message, { instructions: "Call list_devices first." }));
  try {
    const mcp = session(url);
    assert.equal(await mcp.instructions(), "Call list_devices first.");
    assert.equal(await mcp.instructions(), "Call list_devices first.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(seen.map((entry) => entry.method), ["initialize", "notifications/initialized"]);
  } finally { server.closeAllConnections(); server.close(); }
});

test("an event-stream answer is read past the notifications that come before it", async () => {
  const { server, url } = await relay((message) => ({
    type: "text/event-stream",
    body: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { done: true } })}\n\n`,
  }));
  try { assert.deepEqual(await session(url).request("tools/call", { name: "x" }), { done: true }); }
  finally { server.closeAllConnections(); server.close(); }
});

test("a JSON-RPC error and a non-2xx answer both surface as McpRequestError", async () => {
  const rpc = await relay((message) => ({ body: JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) }));
  const http = await relay(() => ({ status: 503, body: "busy" }));
  try {
    await assert.rejects(session(rpc.url).request("nope", {}), (error: unknown) => error instanceof McpRequestError && error.code === -32601 && error.message === "Method not found");
    await assert.rejects(session(http.url).request("tools/list", {}), (error: unknown) => error instanceof McpRequestError && /HTTP 503: busy/u.test(error.message));
  } finally { for (const { server } of [rpc, http]) { server.closeAllConnections(); server.close(); } }
});
