import { strict as assert } from "node:assert";
import test from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fetchRelayUsageWith, parseRelayUsage } from "./control.js";

async function withServer<T>(handler: (request: IncomingMessage, response: ServerResponse) => void, run: (url: string) => Promise<T>): Promise<T> {
  const server = createServer(handler as Parameters<typeof createServer>[1]);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("relay usage is read with a GET to the usage route using the CLI bearer", async () => {
  const seen: Array<{ method: string | undefined; url: string | undefined; authorization: string | undefined }> = [];
  const usage = await withServer((request, response) => {
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ week: "2026-10-26", allowanceBytes: 2147483648, usedBytes: 1048576, remainingBytes: 2146435072, blocked: false }));
  }, (url) => fetchRelayUsageWith(url, { scheme: "bearer", value: "cli-token" }));
  assert.deepEqual(usage, { allowanceBytes: 2147483648, remainingBytes: 2146435072 });
  assert.deepEqual(seen, [{ method: "GET", url: "/api/user/device-relay/usage", authorization: "Bearer cli-token" }]);
});

test("a failing usage call raises so the caller can fall back to the note", async () => {
  await withServer((_request, response) => {
    response.writeHead(403, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "This operation requires a browser account session." } }));
  }, async (url) => {
    await assert.rejects(fetchRelayUsageWith(url, { scheme: "bearer", value: "t" }), /requires a browser account session/u);
  });
  await withServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end("not json"); }, async (url) => {
    await assert.rejects(fetchRelayUsageWith(url, { scheme: "bearer", value: "t" }), /invalid local Provider response/u);
  });
});

test("an invalid usage payload is refused", () => {
  assert.deepEqual(parseRelayUsage({ allowanceBytes: 10, remainingBytes: 4 }), { allowanceBytes: 10, remainingBytes: 4 });
  for (const payload of [null, [], {}, { allowanceBytes: "10", remainingBytes: 4 }, { allowanceBytes: 10, remainingBytes: -1 }, { allowanceBytes: Number.NaN, remainingBytes: 1 }]) {
    assert.throws(() => parseRelayUsage(payload), /Frely returned an invalid/u, JSON.stringify(payload));
  }
});
