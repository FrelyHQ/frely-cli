import assert from "node:assert/strict";
import test from "node:test";
import type { LocalModelsHub } from "../provider/local-models.js";
import { createPortShareHub } from "./port-share.js";
import { isLoopbackTarget, parseServiceTarget, PORT_SHARE_META_KEY, requirePortShareProof, serviceTargetUrl } from "./port-target.js";
import type { ServiceControl } from "./service-control.js";
import { listLocalServices } from "./service-state.js";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShareApprovalError, type ShareControl, type ShareCreateInput } from "./control.js";
import type { ShareGrant } from "./frpc-config.js";
import { reservePendingPageShare, savePageShare } from "./page-state.js";
import { saveLocalService } from "./service-state.js";

const proof = (action: string, type: string, url: string) => ({ [PORT_SHARE_META_KEY]: { approvalId: "psh_1", action, type, url } });

test("service targets: any http(s) host, port defaults, no credentials", () => {
  assert.deepEqual(parseServiceTarget(8080), { protocol: "http", host: "127.0.0.1", port: 8080 });
  assert.deepEqual(parseServiceTarget("http://localhost:3000/mcp?x=1"), { protocol: "http", host: "localhost", port: 3000 });
  assert.deepEqual(parseServiceTarget("http://100.101.102.103"), { protocol: "http", host: "100.101.102.103", port: 80 });
  assert.deepEqual(parseServiceTarget("https://box.tail1234.ts.net"), { protocol: "https", host: "box.tail1234.ts.net", port: 443 });
  assert.equal(serviceTargetUrl(parseServiceTarget("http://[fd00::5]:9000/x")), "http://[fd00::5]:9000");
  assert.equal(isLoopbackTarget(parseServiceTarget("http://127.0.0.1:1")), true);
  assert.equal(isLoopbackTarget(parseServiceTarget("http://[::1]:1")), true);
  assert.equal(isLoopbackTarget(parseServiceTarget("http://192.168.1.2:1")), false);
  for (const bad of [0, 65536, 1.5, "ftp://x", "http://u:p@x", "", "http://"]) assert.throws(() => parseServiceTarget(bad as string | number), Error, String(bad));
});

test("the web confirmation is bound to action, type and the exact URL", () => {
  const ok = proof("share", "model", "http://192.168.1.5:1234/v1");
  requirePortShareProof(ok, { action: "share", type: "model", url: "http://192.168.1.5:1234/v1" });
  for (const meta of [undefined, {}, proof("probe", "model", "http://192.168.1.5:1234/v1"), proof("share", "mcp", "http://192.168.1.5:1234/v1"), proof("share", "model", "http://192.168.1.6:1234/v1"), { [PORT_SHARE_META_KEY]: { action: "share", type: "model", url: "http://192.168.1.5:1234/v1" } }]) {
    assert.throws(() => requirePortShareProof(meta, { action: "share", type: "model", url: "http://192.168.1.5:1234/v1" }), /not confirmed/u);
  }
});

function hubFixture() {
  const calls: unknown[] = [];
  const models: LocalModelsHub = {
    async list(url, _signal, options) { calls.push(["list", url, options]); return { servers: [{ url, models: ["m"] }] }; },
    async share(input) { calls.push(["share", input]); return { providerId: "p" }; },
  };
  const registered: unknown[] = [];
  const control: ServiceControl = {
    async register(input) { registered.push(input); return { id: `svcs_${"ab".repeat(12)}`, deviceId: "dev", type: input.type, label: input.label, createdAt: "2026-12-04T00:00:00.000Z" }; },
    async list() { return []; }, async remove() { return undefined; },
    async session() { throw new Error("unused"); }, async heartbeat() { throw new Error("unused"); }, async revoke() { return undefined; },
  };
  let reachable = true;
  const hub = createPortShareHub({ models, control: async () => control, probe: async () => reachable });
  return { hub, calls, registered, setReachable: (value: boolean) => { reachable = value; } };
}
const signal = new AbortController().signal;

test("a model probe and share go to the model hub as confirmed, with the slot choice", async () => {
  const f = hubFixture();
  const url = "https://llm.example.com/v1";
  await f.hub.handle({ action: "probe", type: "model", url }, proof("probe", "model", url), signal);
  await f.hub.handle({ action: "share", type: "model", url, models: [" a ", "b"], name: "N", creator: true }, proof("share", "model", url), signal);
  assert.deepEqual(f.calls, [["list", url, { confirmed: true }], ["share", { url, confirmed: true, origin: "owner", models: ["a", "b"], name: "N", creator: true }]]);
  await assert.rejects(f.hub.handle({ action: "share", type: "model", url, slot: "s", creator: true }, proof("share", "model", url), signal), /either slot or creator/u);
});

test("channel isolation: a wrong proof is refused, and an agent never reaches a non-loopback target", async () => {
  const f = hubFixture();
  for (const [type, url] of [["model", "http://192.168.1.5:1234/v1"], ["mcp", "http://192.168.1.5:8080"]] as const) {
    // No proof: the agent channel refuses non-loopback targets, probe included, before anything connects.
    await assert.rejects(f.hub.handle({ action: "share", type, url }, undefined, signal), /not loopback/u);
    await assert.rejects(f.hub.handle({ action: "probe", type, url }, undefined, signal), /not loopback/u);
    // A proof for another action selects the owner channel and is refused there, never downgraded to the agent channel.
    await assert.rejects(f.hub.handle({ action: "probe", type, url }, proof("share", type, url), signal), /not confirmed/u);
  }
  // An agent cannot name an http host or url at all, and cannot claim an approval code (that is the owner channel only).
  await assert.rejects(f.hub.handle({ action: "share", type: "http", url: "http://192.168.1.5:3000" }, undefined, signal), /url is not used/u);
  await assert.rejects(f.hub.handle({ action: "probe", type: "http", port: 3000, host: "192.168.1.5" }, undefined, signal), /host is not used/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3000, approvalCode: "CDEFGHJK" }, undefined, signal), /approvalCode is not used/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "mcp", port: 8080, approvalCode: "CDEFGHJK" }, undefined, signal), /approvalCode is not used/u);
  // Owner http/folder shares name a port or an absolute path, never a url, and the proof binds exactly that target.
  await assert.rejects(f.hub.handle({ action: "share", type: "http", url: "http://127.0.0.1:3000" }, proof("share", "http", "http://127.0.0.1:3000"), signal), /url is not used/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3000 }, proof("probe", "http", "http://127.0.0.1:3000"), signal), /not confirmed/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3001 }, proof("share", "http", "http://127.0.0.1:3000"), signal), /not confirmed/u);
  assert.deepEqual([f.calls, f.registered], [[], []]);
  // Loopback model share is the agent's, with no slot/creator choice.
  await f.hub.handle({ action: "share", type: "model", port: 1234, models: ["m"] }, undefined, signal);
  assert.deepEqual(f.calls, [["share", { url: "http://127.0.0.1:1234/v1", origin: "agent", models: ["m"] }]]);
  await assert.rejects(f.hub.handle({ action: "share", type: "model", port: 1234, slot: "s" }, undefined, signal), /slot and creator are chosen by the owner/u);
});

test("an MCP or A2A share registers a background service at the confirmed address", async () => {
  const home = await mkdtemp(join(tmpdir(), "frely-port-share-"));
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    const f = hubFixture();
    const url = "http://192.168.1.5:8080";
    assert.deepEqual(await f.hub.handle({ action: "probe", type: "mcp", url }, proof("probe", "mcp", url), signal), { url, reachable: true });
    f.setReachable(false);
    await assert.rejects(f.hub.handle({ action: "share", type: "mcp", url }, proof("share", "mcp", url), signal), /Nothing is listening/u);
    f.setReachable(true);
    const result = await f.hub.handle({ action: "share", type: "a2a", url: "https://agent.example.com:443", label: "Agent" }, proof("share", "a2a", "https://agent.example.com:443"), signal) as { background: boolean };
    assert.equal(result.background, true);
    assert.deepEqual(f.registered, [{ type: "a2a", label: "Agent" }]);
    assert.deepEqual((await listLocalServices()).map((s) => [s.host, s.port, s.protocol, s.background]), [["agent.example.com", 443, "https", true]]);
    // A URL that is not exactly scheme://host:port is refused, so the confirmed string is the stored one.
    await assert.rejects(f.hub.handle({ action: "share", type: "mcp", url: "http://192.168.1.5:8080/mcp" }, proof("share", "mcp", "http://192.168.1.5:8080/mcp"), signal), /exactly/u);
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});
