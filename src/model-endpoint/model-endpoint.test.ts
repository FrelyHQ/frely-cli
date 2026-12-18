import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import test from "node:test";
import { parsePeriod, runModelCommand, type ModelCommandIo } from "./command.js";
import { startModelEndpoint, superviseModelEndpoints } from "./serve.js";
import type { EndpointSecrets, ModelEndpoint } from "./state.js";

const NOW = Date.parse("2026-12-18T10:00:00Z");
const ORIGIN = "https://api.frely.example";

function memorySecrets(): EndpointSecrets & { values: Map<string, { key: string; token?: string }> } {
  const values = new Map<string, { key: string; token?: string }>();
  const id = (endpoint: Pick<ModelEndpoint, "origin" | "name">) => `${endpoint.origin}#${endpoint.name}`;
  return {
    values,
    key: async (endpoint) => values.get(id(endpoint))?.key ?? null,
    token: async (endpoint) => values.get(id(endpoint))?.token ?? null,
    save: async (endpoint, value) => { values.set(id(endpoint), value); },
    clear: async (endpoint) => { values.delete(id(endpoint)); },
  };
}

function harness(options: { busy?: number[]; approve?: boolean } = {}) {
  const endpoints: ModelEndpoint[] = [];
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const secrets = memorySecrets();
  let output = "";
  let daemon = 0;
  let next = 1;
  const io: ModelCommandIo = {
    out: (text) => { output += text; },
    call: async (name, input) => {
      calls.push({ name, input });
      if (options.approve === false) throw new Error("The owner has not approved this yet.");
      if (name === "keys.create") { const id = `key_${next++}`; return { rawKey: `fr-secret-${id}`, apiKey: { id, prefix: `fr_${id}` } }; }
      return { ok: true };
    },
    origin: async () => ORIGIN,
    ensureDaemon: async () => { daemon += 1; },
    portInUse: async (port) => (options.busy ?? []).includes(port),
    secrets,
    list: async () => [...endpoints],
    save: async (endpoint) => { const index = endpoints.findIndex((item) => item.name === endpoint.name); if (index === -1) endpoints.push(endpoint); else endpoints[index] = endpoint; },
    remove: async (name) => { const index = endpoints.findIndex((item) => item.name === name); if (index !== -1) endpoints.splice(index, 1); },
    now: () => NOW,
    hostName: "mbp",
  };
  return { io, endpoints, calls, secrets, output: () => output, daemon: () => daemon };
}

test("--period takes USD per window", () => {
  assert.deepEqual(parsePeriod("5/1d"), { amount: 5, windowSeconds: 86_400 });
  assert.deepEqual(parsePeriod("0.5/h"), { amount: 0.5, windowSeconds: 3600 });
  assert.deepEqual(parsePeriod("20/2w"), { amount: 20, windowSeconds: 1_209_600 });
  assert.throws(() => parsePeriod("5"));
  assert.throws(() => parsePeriod("0/1d"));
});

test("serve asks for one key with its expiry and limits, keeps it in secure storage and opens nothing before approval", async () => {
  const refused = harness({ approve: false });
  await assert.rejects(runModelCommand(["serve", "--hours", "2"], refused.io), /not approved/);
  assert.equal(refused.endpoints.length, 0);
  assert.equal(refused.daemon(), 0);

  const h = harness();
  assert.equal(await runModelCommand(["serve", "--hours", "2", "--limit", "5", "--period", "1/1d"], h.io), 0);
  assert.deepEqual(h.calls, [{ name: "keys.create", input: { name: "frely model default on mbp", expiresAt: "2026-12-18T12:00:00.000Z", lifetimeAmount: 5, periodicAmount: { amount: 1, windowSeconds: 86_400 } } }]);
  assert.equal(h.endpoints.length, 1);
  assert.equal(h.endpoints[0]!.port, 4141);
  assert.equal(h.endpoints[0]!.keyId, "key_1");
  assert.equal(h.endpoints[0]!.localToken, false);
  assert.equal(await h.secrets.key(h.endpoints[0]!), "fr-secret-key_1");
  assert.equal(h.daemon(), 1);
  assert.match(h.output(), /OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:4141\/v1/);
  assert.match(h.output(), /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:4141\n/);
  assert.ok(!h.output().includes("fr-secret"), "the key is never printed");
  assert.ok(!JSON.stringify(h.endpoints).includes("fr-secret"), "the key is not in the state file");

  await assert.rejects(runModelCommand(["serve"], h.io), /active until .*frely model stop/);
});

test("named authorizations get their own key and the next free port from 4142", async () => {
  const h = harness({ busy: [4142] });
  await runModelCommand(["serve"], h.io);
  await runModelCommand(["serve", "--name", "app-a"], h.io);
  await runModelCommand(["serve", "--name", "app-b", "--local-token"], h.io);
  assert.deepEqual(h.endpoints.map((endpoint) => [endpoint.name, endpoint.port, endpoint.keyId]), [["default", 4141, "key_1"], ["app-a", 4143, "key_2"], ["app-b", 4144, "key_3"]]);
  const token = await h.secrets.token(h.endpoints[2]!);
  assert.match(token ?? "", /^frely-local-/u);
  assert.ok(h.output().includes(token!));
  await assert.rejects(runModelCommand(["serve", "--name", "app-c", "--port", "4141"], h.io), /used by another model endpoint/);
  await assert.rejects(runModelCommand(["serve", "--name", "Bad Name"], h.io), /--name/);
});

test("stop revokes the key and forgets the endpoint; an expired key is dropped without an approval", async () => {
  const h = harness();
  await runModelCommand(["serve"], h.io);
  await runModelCommand(["serve", "--name", "old"], h.io);
  h.endpoints[1] = { ...h.endpoints[1]!, expiresAt: "2026-12-01T00:00:00.000Z" };
  await runModelCommand(["stop", "--all"], h.io);
  assert.deepEqual(h.calls.filter((call) => call.name === "keys.revoke"), [{ name: "keys.revoke", input: { keyId: "key_1" } }]);
  assert.equal(h.endpoints.length, 0);
  assert.equal(h.secrets.values.size, 0);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  await new Promise<void>((done) => server.close(() => done()));
  return typeof address === "object" && address ? address.port : 0;
}

function call(port: number, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

test("the endpoint serves programs on this computer, adds the key and tells them how to authorize again", async () => {
  const port = await freePort();
  const secrets = memorySecrets();
  const endpoint: ModelEndpoint = { name: "default", port, origin: ORIGIN, keyId: "key_1", prefix: "fr_1", expiresAt: null, localToken: false, createdAt: "" };
  await secrets.save(endpoint, { key: "fr-secret" });
  const seen: { url: string; authorization: string | null }[] = [];
  let answer = () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  const fetchFn = (async (url: URL | string, init?: RequestInit) => { seen.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") }); return answer(); }) as typeof fetch;
  const proxy = await startModelEndpoint(endpoint, secrets, fetchFn);
  try {
    const host = { host: `127.0.0.1:${port}` };
    const ok = await call(port, "/v1/chat/completions", { ...host, authorization: "Bearer placeholder" }, '{"model":"m"}');
    assert.equal(ok.status, 200);
    assert.deepEqual(seen, [{ url: `${ORIGIN}/v1/chat/completions`, authorization: "Bearer fr-secret" }]);
    assert.equal((await call(port, "/v1/models", { host: `localhost:${port}` })).status, 200);

    assert.equal((await call(port, "/v1/models", { ...host, origin: "https://evil.example" })).status, 403);
    assert.equal((await call(port, "/v1/models", { host: `evil.example:${port}` })).status, 403);
    assert.equal(seen.length, 2, "refused requests reach nothing");

    answer = () => new Response('{"error":{"message":"API key expired"}}', { status: 401, headers: { "content-type": "application/json" } });
    const expired = await call(port, "/v1/messages", host, '{"model":"m"}');
    assert.equal(expired.status, 401);
    assert.match(expired.body, /API key expired\. .*Run `frely model serve` to authorize again/u);
    answer = () => new Response('{"error":{"message":"Spend limit reached"}}', { status: 402 });
    assert.equal((await call(port, "/v1/messages", host, '{"model":"m"}')).status, 402);
    answer = () => new Response('{"error":{"message":"bad model"}}', { status: 400 });
    assert.equal((await call(port, "/v1/messages", host, '{"model":"m"}')).body, '{"error":{"message":"bad model"}}');
  } finally { await proxy.close(); }
});

test("with a local token, only requests that carry it are served", async () => {
  const port = await freePort();
  const secrets = memorySecrets();
  const endpoint: ModelEndpoint = { name: "app", port, origin: ORIGIN, keyId: "key_1", prefix: null, expiresAt: null, localToken: true, createdAt: "" };
  await secrets.save(endpoint, { key: "fr-secret", token: "frely-local-abc" });
  const fetchFn = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
  const proxy = await startModelEndpoint(endpoint, secrets, fetchFn);
  try {
    const host = { host: `127.0.0.1:${port}` };
    assert.equal((await call(port, "/v1/models", host)).status, 401);
    assert.equal((await call(port, "/v1/models", { ...host, authorization: "Bearer wrong" })).status, 401);
    assert.equal((await call(port, "/v1/models", { ...host, authorization: "Bearer frely-local-abc" })).status, 200);
    assert.equal((await call(port, "/v1/models", { ...host, "x-api-key": "frely-local-abc" })).status, 200);
  } finally { await proxy.close(); }
});

test("the daemon opens a listener per endpoint and closes the ones that were stopped", async () => {
  const a: ModelEndpoint = { name: "default", port: 4141, origin: ORIGIN, keyId: "k1", prefix: null, expiresAt: null, localToken: false, createdAt: "" };
  const b: ModelEndpoint = { ...a, name: "app", port: 4142, keyId: "k2" };
  let current = [a, b];
  const open = new Set<string>();
  const controller = new AbortController();
  const logs: string[] = [];
  let passes = 0;
  const done = superviseModelEndpoints({
    signal: controller.signal, log: (text) => logs.push(text), pollMs: 5,
    list: async () => { passes += 1; if (passes === 3) current = [a]; if (passes === 5) controller.abort(); return current; },
    start: async (endpoint) => { open.add(endpoint.name); return { close: async () => { open.delete(endpoint.name); } }; },
  });
  await done;
  assert.equal(open.size, 0, "everything closes when the daemon stops");
  assert.ok(logs.includes("Model endpoint app stopped."));
  assert.ok(logs.includes("Model endpoint default on http://127.0.0.1:4141."));
});
