import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseServiceGrant, serviceFrpcConfigToml } from "./service-config.js";
import { parseServiceShareArguments, runServiceCommand, runServiceSession, type ServiceCommandDeps } from "./service-run.js";
import type { ServiceControl } from "./service-control.js";
import { listLocalServices, saveLocalService } from "./service-state.js";

const SID = "frps_" + "ab".repeat(12), SVC = "svcs_" + "cd".repeat(12);
const grantValue = () => ({
  id: SID, serviceShareId: SVC, expiresAt: new Date(Date.now() + 3600_000).toISOString(), node: "dmit-la", bandwidthBytesPerSecond: 1048576, remainingBytes: 5 * 1048576,
  frpc: { serverAddr: "203.0.113.7", serverPort: 7000, user: SID, token: "frs_" + "T".repeat(43), proxyName: "svc", proxyType: "stcp", secretKey: "K".repeat(43), allowUsers: ["frpv_dmit-la"] },
});

test("a valid service grant parses and is copied", () => {
  const grant = parseServiceGrant(grantValue());
  assert.equal(grant.frpc.proxyType, "stcp");
  assert.deepEqual(grant.frpc.allowUsers, ["frpv_dmit-la"]);
});

test("a service grant with anything unexpected is refused", () => {
  const bad: Array<(g: ReturnType<typeof grantValue>) => unknown> = [
    (g) => ({ ...g, id: "x" }), (g) => ({ ...g, serviceShareId: "svcs_1" }), (g) => ({ ...g, expiresAt: "soon" }), (g) => ({ ...g, remainingBytes: -1 }),
    (g) => ({ ...g, frpc: { ...g.frpc, proxyName: "other" } }), (g) => ({ ...g, frpc: { ...g.frpc, proxyType: "http" } }), (g) => ({ ...g, frpc: { ...g.frpc, user: "frps_" + "00".repeat(12) } }),
    (g) => ({ ...g, frpc: { ...g.frpc, serverAddr: "evil.test\"\nx" } }), (g) => ({ ...g, frpc: { ...g.frpc, serverPort: 0 } }), (g) => ({ ...g, frpc: { ...g.frpc, token: "bad" } }),
    (g) => ({ ...g, frpc: { ...g.frpc, secretKey: "short" } }), (g) => ({ ...g, frpc: { ...g.frpc, allowUsers: [] } }), (g) => ({ ...g, frpc: { ...g.frpc, allowUsers: ["*"] } }),
    (g) => ({ ...g, frpc: { ...g.frpc, allowUsers: ["a\nb"] } }), (g) => ({ ...g, frpc: undefined }), () => null, () => [],
  ];
  for (const mutate of bad) assert.throws(() => parseServiceGrant(mutate(grantValue())), /invalid service session/u);
});

test("the config has one stcp proxy named svc on loopback and nothing else", () => {
  const toml = serviceFrpcConfigToml(parseServiceGrant(grantValue()), 8123);
  assert.equal((toml.match(/\[\[proxies\]\]/gu) ?? []).length, 1);
  assert.match(toml, /name = "svc"\ntype = "stcp"\nsecretKey = "K{43}"\nallowUsers = \["frpv_dmit-la"\]\nlocalIP = "127.0.0.1"\nlocalPort = 8123\n/u);
  assert.doesNotMatch(toml, /webServer|plugin|subdomain|customDomains|type = "http|type = "tcp"/u);
  assert.match(toml, /^transport\.useEncryption = true$/mu);
  assert.throws(() => serviceFrpcConfigToml(parseServiceGrant(grantValue()), 0), /Invalid local port/u);
  assert.throws(() => serviceFrpcConfigToml(parseServiceGrant(grantValue()), 70000), /Invalid local port/u);
});

test("service share arguments are validated", () => {
  assert.deepEqual(parseServiceShareArguments(["--type", "mcp", "--port", "8080"]), { type: "mcp", target: { protocol: "http", host: "127.0.0.1", port: 8080 }, label: "local-mcp", background: false, json: false });
  assert.deepEqual(parseServiceShareArguments(["--type=a2a", "--port=9", "--label", " My agent ", "--background", "--json"]), { type: "a2a", target: { protocol: "http", host: "127.0.0.1", port: 9 }, label: "My agent", background: true, json: true });
  for (const args of [[], ["--type", "mcp"], ["--port", "80"], ["--type", "http", "--port", "80"], ["--type", "mcp", "--port", "0"], ["--type", "mcp", "--port", "65536"], ["--type", "mcp", "--port", "8x"],
    ["--type", "mcp", "--port", "80", "--host", "10.0.0.5"], ["--type", "mcp", "--port", "80", "192.168.1.2:80"], ["--type", "mcp", "--port", "80", "--label", ""], ["--type", "mcp", "--port", "80", "--label", "x".repeat(61)], ["--type", "mcp", "--port"]])
    assert.throws(() => parseServiceShareArguments(args), Error, JSON.stringify(args));
});

test("--url names any address this computer can reach; --port and --url are exclusive", () => {
  assert.deepEqual(parseServiceShareArguments(["--type", "mcp", "--url", "http://192.168.1.5:8080/mcp"]).target, { protocol: "http", host: "192.168.1.5", port: 8080 });
  assert.deepEqual(parseServiceShareArguments(["--type", "a2a", "--url=https://agent.example.com"]).target, { protocol: "https", host: "agent.example.com", port: 443 });
  assert.deepEqual(parseServiceShareArguments(["--type", "mcp", "--url", "http://[fd00::5]:9000"]).target, { protocol: "http", host: "fd00::5", port: 9000 });
  for (const args of [["--type", "mcp", "--port", "80", "--url", "http://10.0.0.1:80"], ["--type", "mcp", "--url", "ftp://10.0.0.1"], ["--type", "mcp", "--url", "http://u:p@10.0.0.1:80"], ["--type", "mcp", "--url", "nonsense"]])
    assert.throws(() => parseServiceShareArguments(args), Error, JSON.stringify(args));
});

test("the config forwards to the confirmed host; https goes through the http2https plugin", () => {
  const grant = parseServiceGrant(grantValue());
  const lan = serviceFrpcConfigToml(grant, { protocol: "http", host: "192.168.1.5", port: 8080 });
  assert.match(lan, /type = "stcp"[\s\S]*localIP = "192.168.1.5"\nlocalPort = 8080\n/u);
  assert.doesNotMatch(lan, /plugin/u);
  const secure = serviceFrpcConfigToml(grant, { protocol: "https", host: "agent.example.com", port: 443 });
  assert.match(secure, /\[proxies\.plugin\]\ntype = "http2https"\nlocalAddr = "agent.example.com:443"\nhostHeaderRewrite = "agent.example.com"\n/u);
  assert.doesNotMatch(secure, /localIP|localPort/u);
  assert.match(serviceFrpcConfigToml(grant, { protocol: "http", host: "fd00::5", port: 9000 }), /localIP = "fd00::5"/u);
  assert.throws(() => serviceFrpcConfigToml(grant, { protocol: "http", host: 'a"b', port: 80 }), /Invalid service host/u);
});

function fixture() {
  const calls = { registered: [] as unknown[], revoked: [] as string[], configs: [] as string[], killed: 0, installed: 0, removed: [] as string[] };
  let finish: (v: { code: number | null; stderr: string }) => void = () => undefined;
  const control: ServiceControl = {
    async register(input) { calls.registered.push(input); return { id: SVC, deviceId: "dev", type: input.type, label: input.label, createdAt: "2026-10-28T00:00:00.000Z" }; },
    async list() { return [{ id: SVC, deviceId: "dev", type: "mcp", label: "m", createdAt: "" }]; },
    async remove(id) { calls.removed.push(id); },
    async session() { return parseServiceGrant(grantValue()); },
    async heartbeat() { return { active: true, remainingBytes: 1, expiresAt: "x" }; },
    async revoke(id) { calls.revoked.push(id); },
  };
  const controller = new AbortController();
  const out: string[] = [];
  const deps: ServiceCommandDeps = {
    control: async () => control, probe: async () => true, ensureFrpc: async () => "/fake/frpc", signal: controller.signal,
    spawnFrpc: (_b, path) => { calls.configs.push(path); void readFile(path, "utf8").then((t) => out.push(`CONFIG:${t}`)); return { done: new Promise((r) => { finish = r; }), kill: () => { calls.killed += 1; finish({ code: 0, stderr: "" }); } }; },
    installDaemon: async () => { calls.installed += 1; },
  };
  return { deps, calls, out, controller, io: { write: (t: string) => { out.push(t); } } };
}

async function withHome<T>(run: () => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "frely-svc-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try { return await run(); } finally { if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous; await rm(dir, { recursive: true, force: true }); }
}

test("service share registers only type and label, prints the allowance, and revokes on Ctrl+C", async () => {
  await withHome(async () => {
    const f = fixture();
    const run = runServiceCommand(["share", "--type", "mcp", "--port", "8123", "--label", "docs"], f.io, f.deps);
    // Wait until the share is up (up to 5 s) instead of a fixed delay, which a busy runner misses and then aborts the startup (exit 1).
    for (let waited = 0; !f.out.join("").includes("relay allowance left") && waited < 5000; waited += 25) await new Promise((r) => setTimeout(r, 25));
    f.controller.abort();
    assert.equal(await run, 0);
    assert.deepEqual(f.calls.registered, [{ type: "mcp", label: "docs" }]);
    assert.ok(!JSON.stringify(f.calls.registered).includes("8123"));
    const text = f.out.join("");
    assert.match(text, /5 MiB of relay allowance left this week/u);
    assert.match(text, /counts against your weekly relay allowance/u);
    assert.match(text, /localPort = 8123/u);
    assert.deepEqual(f.calls.revoked, [SID]);
    assert.equal(f.calls.killed, 1);
    const [saved] = await listLocalServices();
    assert.deepEqual([saved?.serviceShareId, saved?.port, saved?.background], [SVC, 8123, false]);
  });
});

test("--background saves the service for the daemon and starts nothing here; a nothing-listening port is refused", async () => {
  await withHome(async () => {
    const f = fixture();
    assert.equal(await runServiceCommand(["share", "--type", "a2a", "--port", "9000", "--background"], f.io, f.deps), 0);
    assert.equal(f.calls.installed, 1);
    assert.equal(f.calls.configs.length, 0);
    assert.equal((await listLocalServices())[0]?.background, true);
    await assert.rejects(runServiceCommand(["share", "--type", "mcp", "--port", "9000"], f.io, f.deps), /already kept connected/u);
    await assert.rejects(runServiceCommand(["share", "--type", "mcp", "--port", "9001"], f.io, { ...f.deps, probe: async () => false }), /Nothing is listening/u);
  });
});

test("a non-loopback --url needs the owner's confirmation and is saved with its host", async () => {
  await withHome(async () => {
    const f = fixture();
    const confirmed: string[] = [];
    const deps = { ...f.deps, model: { share: async () => { throw new Error("unused"); }, confirmLan: async (url: string) => { confirmed.push(url); }, readSecret: async () => "" } };
    assert.equal(await runServiceCommand(["share", "--type", "mcp", "--url", "http://192.168.1.5:8080", "--background"], f.io, deps), 0);
    assert.deepEqual(confirmed, ["http://192.168.1.5:8080"]);
    assert.deepEqual((await listLocalServices()).map((s) => [s.host, s.port, s.protocol]), [["192.168.1.5", 8080, undefined]]);
    await assert.rejects(runServiceCommand(["share", "--type", "mcp", "--url", "http://192.168.1.5:8080"], f.io, { ...f.deps, model: { ...deps.model, confirmLan: async () => { throw new Error("Not registered: the address was not confirmed."); } } }), /not confirmed/u);
    await assert.rejects(runServiceCommand(["share", "--type", "mcp", "--url", "http://192.168.1.6:8080"], f.io, f.deps), /confirmed by the owner/u);
  });
});

test("stop keeps the registration, remove deletes it", async () => {
  await withHome(async () => {
    const f = fixture();
    await saveLocalService({ serviceShareId: SVC, type: "mcp", label: "docs", port: 1234, createdAt: "2026-10-28T00:00:00.000Z", background: true });
    await runServiceCommand(["stop", "docs"], f.io, f.deps);
    assert.equal((await listLocalServices())[0]?.background, false);
    await assert.rejects(runServiceCommand(["stop", "nope"], f.io, f.deps), /No service/u);
    await runServiceCommand(["remove", SVC], f.io, f.deps);
    assert.deepEqual(f.calls.removed, [SVC]);
    assert.equal((await listLocalServices()).length, 0);
  });
});

test("runServiceSession ends when Frely says the allowance is used up, and still revokes", async () => {
  const f = fixture();
  const control = await f.deps.control();
  const result = await runServiceSession({ serviceShareId: SVC, port: 8123 }, {
    control: { ...control, heartbeat: async () => ({ active: false, reason: "quota_exhausted", remainingBytes: 0, expiresAt: "x" }) }, ensureFrpc: f.deps.ensureFrpc, spawnFrpc: f.deps.spawnFrpc, write: f.io.write, signal: f.controller.signal, heartbeatMs: 10, configLifetimeMs: 10,
  });
  assert.match(result.reason, /allowance is used up/u);
  assert.equal(result.stopped, false);
  assert.deepEqual(f.calls.revoked, [SID]);
});

test("service list covers every share type and stop routes by type and origin", async () => {
  await withHome(async () => {
    const f = fixture();
    const { savePageShare, reservePendingPageShare } = await import("./page-state.js");
    const pageGrant = {
      id: "frps_" + "ef".repeat(12), url: "https://s" + "12".repeat(7) + ".share.example.test/",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), node: "n", bandwidthBytesPerSecond: 1048576, remainingBytes: 1048576,
      share: { visibility: "self" },
      frpc: { serverAddr: "frps.example.com", serverPort: 7000, user: "frps_" + "ef".repeat(12), token: "frs_" + "T".repeat(43), proxyName: "share", subdomain: "s" + "12".repeat(7) },
    };
    await saveLocalService({ serviceShareId: SVC, type: "mcp", label: "docs", port: 1234, createdAt: "2026-10-28T00:00:00.000Z", background: true, origin: "owner" });
    await savePageShare({ port: 3000, rewriteHost: false, grant: pageGrant, kind: "http", label: "preview", origin: "agent" });
    const now = new Date().toISOString();
    await reservePendingPageShare({
      id: `pend_${"b".repeat(24)}`, kind: "folder", root: "/tmp/docs", label: "Docs", origin: "agent", visibility: "self", ttlHours: 8,
      dedupKey: "folder-test", status: "pending_approval", approvalCode: "CDEFGHJK", approvalUrl: "https://frely.cloud/device?g=CDEFGHJK",
      createdAt: now, updatedAt: now,
    });
    const revoked: string[] = [];
    const deps: ServiceCommandDeps = {
      ...f.deps,
      shareControl: async () => ({
        create: async () => pageGrant, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: pageGrant.expiresAt }),
        revoke: async (id: string) => { revoked.push(id); },
      }),
      registry: {
        providers: async () => [{
          providerId: `prv_${"d".repeat(24)}`, name: "Local: m", driver: "openai-compatible" as const,
          baseUrl: "http://127.0.0.1:1234/v1", providerBaseUrl: "https://app.frely.cloud/local-provider/v1",
          models: ["m"], createdAt: now, origin: "cli" as const,
        }],
        configureUrl: async (id) => `https://frely.cloud/user/create/providers?provider=${id}`,
      },
    };
    assert.equal(await runServiceCommand(["list", "--json"], f.io, deps), 0);
    const listed = JSON.parse(f.out.join("")) as { services: Array<Record<string, unknown>> };
    assert.deepEqual(listed.services.map((row) => [row.type, row.origin, row.status]).sort(), [
      ["folder", "agent", "inactive"], ["http", "agent", "active"], ["mcp", "owner", "active"], ["model", "cli", "active"],
    ]);
    // List rows are two-state (active/inactive); the finer state rides in `reason`.
    assert.equal(listed.services.find((row) => row.type === "folder")?.reason, "pending_approval");
    assert.ok(!f.out.join("").includes("frs_"), "list never carries the frps token");
    f.out.length = 0;
    // Stop by label: the http share is revoked and removed, whoever created it.
    assert.equal(await runServiceCommand(["stop", "preview"], f.io, deps), 0);
    assert.match(f.out.join(""), /Stopped preview \(http\)/u);
    assert.deepEqual(revoked, [pageGrant.id]);
    // Stop the pending folder share by id: cancelled, nothing to revoke yet.
    assert.equal(await runServiceCommand(["stop", `pend_${"b".repeat(24)}`], f.io, deps), 0);
    assert.match(f.out.join(""), /Cancelled Docs \(folder\)/u);
    // Stop a model share: guidance, not deletion.
    assert.equal(await runServiceCommand(["stop", `prv_${"d".repeat(24)}`], f.io, deps), 0);
    assert.match(f.out.join(""), /Not stopped Local: m \(model\)[\s\S]*providers\?provider=/u);
    await assert.rejects(runServiceCommand(["remove", `prv_${"d".repeat(24)}`], f.io, deps), /not removed here/u);
    // The mcp service is still registered and background until stopped.
    assert.equal((await listLocalServices())[0]?.background, true);
    assert.equal(await runServiceCommand(["stop", "docs"], f.io, deps), 0);
    assert.equal((await listLocalServices())[0]?.background, false);
  });
});
