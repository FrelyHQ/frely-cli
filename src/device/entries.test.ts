import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { parseConnectionTransports, parseEntryAddress } from "./control.js";
import { createServer as createHttpServer } from "node:http";
import { ENTRY_HANDSHAKE_MS, ENTRY_RECOVERY_PROBES, EntryRecovery, EntrySwitch, EntryTracker, handshakeTimeoutFor, probeEntry } from "./entries.js";
import { nextDeviceTransportKey, selectDeviceTransport, transportKey, type DeviceTransportGrant } from "./transport.js";
import { DEVICE_RELAY_PROTOCOL } from "./protocol.js";
import { isTransportFallbackEligible, serveConnection } from "./relay-client.js";

const grant = (entry: string): DeviceTransportGrant => ({ kind: "relay", entry, websocketUrl: `wss://${entry}.example.invalid/device-relay/ws?deviceId=drd_x`, accessToken: "t", expiresAt: "2099-01-01T00:00:00.000Z" });
const list = [grant("dmit-la"), grant("direct")];

test("the relay's entries become ordered transports that share one token; old grants are untouched", () => {
  const parsed = parseConnectionTransports({
    websocketUrl: "wss://direct.example.invalid/device-relay/ws?deviceId=drd_x", accessToken: "tok", expiresAt: "2099-01-01T00:00:00.000Z",
    entries: [
      { id: "dmit-la", websocketUrl: "wss://edge.example.invalid/device-relay/ws?deviceId=drd_x" },
      { id: "bad id", websocketUrl: "wss://x.example.invalid/ws" },
      { id: "plain", websocketUrl: "http://insecure.example.invalid/ws" },
      { id: "direct", websocketUrl: "wss://direct.example.invalid/device-relay/ws?deviceId=drd_x" },
    ],
  });
  assert.deepEqual(parsed.map(transportKey), ["relay:dmit-la", "relay:direct"]);
  assert.ok(parsed.every((transport) => transport.accessToken === "tok"));
  const legacy = parseConnectionTransports({ websocketUrl: "wss://direct.example.invalid/ws", accessToken: "tok", expiresAt: "2099-01-01T00:00:00.000Z" });
  assert.deepEqual(legacy.map(transportKey), ["relay"]);
  // A list with nothing usable falls back to the top-level address.
  const unusable = parseConnectionTransports({ websocketUrl: "wss://direct.example.invalid/ws", accessToken: "tok", expiresAt: "2099-01-01T00:00:00.000Z", entries: [{ id: "x", websocketUrl: "nope" }] });
  assert.deepEqual(unusable.map(transportKey), ["relay"]);
});

test("entry order: dmit-la first, the direct address next, nothing after it", () => {
  assert.equal(transportKey(selectDeviceTransport(list)), "relay:dmit-la");
  assert.equal(nextDeviceTransportKey(list, "relay:dmit-la"), "relay:direct");
  assert.equal(nextDeviceTransportKey(list, "relay:direct"), undefined);
  assert.equal(transportKey(selectDeviceTransport(list, "relay:direct")), "relay:direct");
});

test("a failed entry is skipped by new attempts until its time passes, and the first entry is used when all are down", () => {
  let now = 0;
  const tracker = new EntryTracker(() => now, 1000);
  assert.equal(tracker.pick(list), "relay:dmit-la");
  tracker.markDown("relay:dmit-la");
  assert.equal(tracker.pick(list), "relay:direct");
  tracker.markDown("relay:direct");
  assert.equal(tracker.pick(list), "relay:dmit-la");
  now = 1001;
  assert.equal(tracker.isDown("relay:dmit-la"), false);
  tracker.markDown("relay:dmit-la");
  tracker.markUp("relay:dmit-la");
  assert.equal(tracker.pick(list), "relay:dmit-la");
});

test("only an entry with another behind it gets the short handshake limit", () => {
  assert.equal(handshakeTimeoutFor(list, "relay:dmit-la"), ENTRY_HANDSHAKE_MS);
  assert.equal(handshakeTimeoutFor(list, "relay:direct"), undefined);
});

test("a dead edge is given up within the handshake limit and counts as a fallback-eligible failure", async () => {
  // Accepts the TCP connection and never answers the HTTP upgrade, like an edge that lost its upstream.
  const sockets: Socket[] = [];
  const hang = createServer((socket) => { sockets.push(socket); });
  await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
  const port = (hang.address() as { port: number }).port;
  const abort = new AbortController();
  const started = Date.now();
  try {
    await serveConnection(`ws://127.0.0.1:${port}/device-relay/ws`, "tok", `drd_${"a".repeat(32)}`, null, null, abort.signal, () => undefined, () => undefined,
      undefined, undefined, undefined, undefined, false, undefined, { key: "relay:dmit-la", handshakeTimeoutMs: 300 });
    assert.fail("expected a failure");
  } catch (error) {
    assert.ok(isTransportFallbackEligible(error));
    assert.ok(Date.now() - started < 3000, "gave up quickly");
  } finally { abort.abort(); for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => hang.close(() => resolve())); }
});

test("probeEntry: only a live Device Relay (405 on GET) counts, edge errors and timeouts do not", async () => {
  const seen: string[] = [];
  const answering = (status: number): typeof fetch => (async (input: URL | RequestInfo) => { seen.push(String(input)); return new Response("", { status }); }) as typeof fetch;
  assert.equal(await probeEntry("wss://edge.example.invalid/device-relay/ws?deviceId=drd_x", answering(405)), true);
  assert.deepEqual(seen, ["https://edge.example.invalid/device-relay/connect"]);
  assert.equal(await probeEntry("wss://edge.example.invalid/device-relay/ws", answering(502)), false);
  assert.equal(await probeEntry("wss://edge.example.invalid/device-relay/ws", answering(200)), false);
  assert.equal(await probeEntry("wss://edge.example.invalid/device-relay/ws", (async () => { throw new Error("down"); }) as typeof fetch), false);
});

test("recovery: the entry comes back only after consecutive good probes, then the connection is asked to move", async () => {
  const tracker = new EntryTracker();
  tracker.markDown("relay:dmit-la");
  const results = [true, false, true, true];
  const recovered: string[] = [];
  const recovery = new EntryRecovery({ transports: list, currentKey: "relay:direct", tracker, probe: async () => results.shift() ?? false, onRecovered: (key) => recovered.push(key) });
  await recovery.tick(); // good
  await recovery.tick(); // bad: the streak restarts
  await recovery.tick(); // good
  assert.deepEqual(recovered, []);
  assert.equal(tracker.isDown("relay:dmit-la"), true);
  await recovery.tick(); // good again: ENTRY_RECOVERY_PROBES in a row
  assert.equal(ENTRY_RECOVERY_PROBES, 2);
  assert.deepEqual(recovered, ["relay:dmit-la"]);
  assert.equal(tracker.isDown("relay:dmit-la"), false);
});

test("recovery does nothing while on the best entry, or when the better entry is not marked down", async () => {
  const tracker = new EntryTracker();
  let probes = 0;
  const probe = async () => { probes++; return true; };
  await new EntryRecovery({ transports: list, currentKey: "relay:dmit-la", tracker, probe, onRecovered: () => assert.fail() }).tick();
  await new EntryRecovery({ transports: list, currentKey: "relay:direct", tracker, probe, onRecovered: () => assert.fail() }).tick();
  assert.equal(probes, 0);
});

async function relayAt() {
  const server = new WebSocketServer({ port: 0, handleProtocols: () => DEVICE_RELAY_PROTOCOL });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address() as { port: number };
  const peers: Array<{ peer: WebSocket; closed?: { code: number; reason: string } }> = [];
  server.on("connection", (peer) => { const record: (typeof peers)[number] = { peer }; peer.on("close", (code, reason) => { record.closed = { code, reason: reason.toString() }; }); peers.push(record); });
  return { url: `ws://127.0.0.1:${address.port}`, peers, close: async () => { for (const client of server.clients) client.terminate(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}
const until = async (condition: () => boolean) => { for (let i = 0; i < 300 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(condition(), "condition not reached"); };

test("moving back to a recovered entry reuses migrate: the new connection opens first, then the old one closes as 'migrated' without the device going offline", async () => {
  const direct = await relayAt();
  const edge = await relayAt();
  const abort = new AbortController();
  const events: string[] = [];
  const entrySwitch = new EntrySwitch();
  const asked: Array<string | undefined> = [];
  const done = serveConnection(direct.url, "tok", `drd_${"a".repeat(32)}`, null, null, abort.signal, () => undefined, (event) => events.push(event.type),
    undefined, undefined, undefined,
    async (target) => { asked.push(target); return { websocketUrl: edge.url, accessToken: "tok", key: target ?? "relay:dmit-la" }; },
    false, undefined, { key: "relay:direct", switch: entrySwitch });
  try {
    await until(() => direct.peers.length === 1 && events.includes("connected"));
    entrySwitch.request("relay:direct"); // already there: ignored
    entrySwitch.request("relay:dmit-la");
    await until(() => edge.peers.length === 1);
    await until(() => direct.peers[0]!.closed !== undefined);
    assert.deepEqual(asked, ["relay:dmit-la"]);
    assert.deepEqual(direct.peers[0]!.closed, { code: 1000, reason: "migrated" });
    assert.equal(events.includes("disconnected"), false);
    assert.equal(edge.peers[0]!.closed, undefined);
  } finally { abort.abort(); await done.catch(() => undefined); await direct.close(); await edge.close(); }
});

test("if the entry that came back cannot be opened, the old connection keeps serving and the entry is reported", async () => {
  const direct = await relayAt();
  const abort = new AbortController();
  const events: string[] = [];
  const entrySwitch = new EntrySwitch();
  const failed: string[] = [];
  const done = serveConnection(direct.url, "tok", `drd_${"a".repeat(32)}`, null, null, abort.signal, () => undefined, (event) => events.push(event.type),
    undefined, undefined, undefined,
    async () => { throw new Error("grant refused"); },
    false, undefined, { key: "relay:direct", switch: entrySwitch, onMigrateFailed: (key) => failed.push(key) });
  try {
    await until(() => events.includes("connected"));
    entrySwitch.request("relay:dmit-la");
    await until(() => failed.length === 1);
    assert.deepEqual(failed, ["relay:dmit-la"]);
    assert.equal(direct.peers[0]!.closed, undefined);
  } finally { abort.abort(); await done.catch(() => undefined); await direct.close(); }
});

test("an entry address is parsed; a malformed one drops that entry only", () => {
  const parsed = parseConnectionTransports({
    websocketUrl: "wss://direct.example.invalid/device-relay/ws", accessToken: "tok", expiresAt: "2099-01-01T00:00:00.000Z",
    entries: [
      { id: "dmit-la", websocketUrl: "wss://direct.example.invalid/device-relay/ws", address: "203.0.113.7:8443" },
      { id: "broken", websocketUrl: "wss://direct.example.invalid/device-relay/ws", address: "203.0.113.7" },
      { id: "ctb-eu", websocketUrl: "wss://direct.example.invalid/device-relay/ws" },
    ],
  });
  assert.deepEqual(parsed.map((transport) => [transportKey(transport), transport.address]), [["relay:dmit-la", "203.0.113.7:8443"], ["relay:ctb-eu", undefined]]);
  assert.equal(parseEntryAddress("[2001:db8::1]:443"), "[2001:db8::1]:443");
  assert.equal(parseEntryAddress("host:0"), null);
  assert.equal(parseEntryAddress("host:99999"), null);
});

test("with an address the connection goes there while the URL's host stays the Host header (a plain TCP forwarder needs no name of its own)", async () => {
  const server = new WebSocketServer({ port: 0, handleProtocols: () => DEVICE_RELAY_PROTOCOL });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const hosts: Array<string | undefined> = [];
  server.on("connection", (_peer, request) => { hosts.push(request.headers.host); });
  const abort = new AbortController();
  const events: string[] = [];
  const done = serveConnection("ws://relay.example.invalid/device-relay/ws", "tok", `drd_${"a".repeat(32)}`, null, null, abort.signal, () => undefined, (event) => events.push(event.type),
    undefined, undefined, undefined, undefined, false, undefined, { key: "relay:dmit-la", address: `127.0.0.1:${port}` });
  try {
    await until(() => events.includes("connected"));
    assert.deepEqual(hosts, ["relay.example.invalid"]);
  } finally { abort.abort(); await done.catch(() => undefined); for (const client of server.clients) client.terminate(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("the probe goes through the address too and still asks for the relay's own host", async () => {
  const hosts: Array<string | undefined> = [];
  const server = createHttpServer((request, response) => { hosts.push(request.headers.host); response.writeHead(request.url === "/device-relay/connect" ? 405 : 404); response.end(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    assert.equal(await probeEntry("ws://relay.example.invalid/device-relay/ws", fetch, 2000, `127.0.0.1:${port}`), true);
    assert.equal(hosts[0], "relay.example.invalid");
    assert.equal(await probeEntry("ws://relay.example.invalid/device-relay/ws", fetch, 500, "127.0.0.1:1"), false);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
