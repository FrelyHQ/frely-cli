import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { describeFrpcExit, httpShareLabel, parseFolderShareArguments, parseShareArguments, runShare, waitForTunnel, type FrpcProcess, type ShareDeps, type ShareEnded } from "./run.js";
import { frpcConfigToml, sandboxProxyUrl, type ShareGrant } from "./frpc-config.js";
import type { ShareControl, ShareHeartbeat } from "./control.js";

const grant = (expiresAt = new Date(Date.now() + 3600_000).toISOString()): ShareGrant => ({
  id: "frps_" + "ab".repeat(12), url: "https://s" + "0a".repeat(7) + ".share.example.test/?t=abc", expiresAt, node: "dmit-la", bandwidthBytesPerSecond: 1048576, remainingBytes: 100 * 1048576,
  frpc: { serverAddr: "203.0.113.7", serverPort: 7000, user: "frps_" + "ab".repeat(12), token: "frs_" + "T".repeat(43), proxyName: "share", subdomain: "s" + "0a".repeat(7) },
});

function fixture(options: { heartbeat?: () => Promise<ShareHeartbeat>; expiresAt?: string; probe?: boolean } = {}) {
  const log: string[] = [];
  const calls = { create: 0, revoke: [] as string[], killed: 0, configs: [] as string[], configAtStart: "", modeAtStart: 0 };
  const controller = new AbortController();
  let finishFrpc: (value: { code: number | null; stderr: string }) => void = () => undefined;
  const control: ShareControl = {
    async create() { calls.create += 1; return grant(options.expiresAt); },
    heartbeat: options.heartbeat ?? (async () => ({ active: true, remainingBytes: 1, expiresAt: "x" })),
    async revoke(id) { calls.revoke.push(id); },
  };
  const deps: ShareDeps = {
    control: async () => control,
    ensureFrpc: async () => "/fake/frpc",
    startGateway: async (gatewayOptions) => ({ server: undefined as never, port: 45678, close: async () => { log.push(`gateway closed for ${gatewayOptions.targetPort}`); } }),
    spawnFrpc: (_binary, configPath) => {
      calls.configs.push(configPath);
      // The fake child consumes the config as it starts, before its removal timer is armed.
      calls.configAtStart = readFileSync(configPath, "utf8");
      calls.modeAtStart = statSync(configPath).mode & 0o777;
      const done = new Promise<{ code: number | null; stderr: string }>((resolve) => { finishFrpc = resolve; });
      return { done, kill: () => { calls.killed += 1; finishFrpc({ code: 0, stderr: "" }); } } satisfies FrpcProcess;
    },
    probe: async () => options.probe ?? true,
    write: (text) => { log.push(text); },
    signal: controller.signal,
    heartbeatMs: 20,
    configLifetimeMs: 30,
  };
  return { deps, calls, log, controller, finish: (value: { code: number | null; stderr: string }) => finishFrpc(value) };
}

test("arguments: a port, hours up to 24, and the flags", () => {
  assert.deepEqual(parseShareArguments(["3000"]), { port: 3000, rewriteHost: false, json: false });
  assert.deepEqual(parseShareArguments(["8080", "--ttl", "2", "--rewrite-host", "--json"]), { port: 8080, ttlHours: 2, rewriteHost: true, json: true });
  // A web page share lasts up to 30 days, like a folder share: hours or days.
  assert.equal(parseShareArguments(["8080", "--ttl", "25"]).ttlHours, 25);
  assert.equal(parseShareArguments(["8080", "--ttl=8h"]).ttlHours, 8);
  assert.equal(parseShareArguments(["8080", "--ttl", "7d"]).ttlHours, 168);
  assert.equal(parseShareArguments(["8080", "--ttl", "30d"]).ttlHours, 720);
  for (const bad of [[], ["0"], ["70000"], ["abc"], ["3000", "4000"], ["3000", "--ttl", "721"], ["3000", "--ttl", "31d"], ["3000", "--ttl", "7w"], ["3000", "--ttl", "0"], ["3000", "--unknown"], ["3000", "--yes"]]) assert.throws(() => parseShareArguments(bad));
});

test("arguments: --visibility chooses who may open a web share, and anything else is refused", () => {
  assert.deepEqual(parseShareArguments(["3000", "--visibility", "team"]), { port: 3000, folderVisibility: "team", rewriteHost: false, json: false });
  assert.deepEqual(parseShareArguments(["3000", "--visibility=link"]), { port: 3000, folderVisibility: "link", rewriteHost: false, json: false });
  assert.throws(() => parseShareArguments(["3000", "--visibility", "everyone"]), /--visibility must be/u);
  assert.throws(() => parseShareArguments(["3000", "--visibility"]), /--visibility must be/u);
});

test("nothing listening is an error before anything is created", async () => {
  const closed = fixture({ probe: false });
  await assert.rejects(runShare({ port: 3000 }, closed.deps), /Nothing is listening on 127\.0\.0\.1:3000/u);
  assert.equal(closed.calls.create, 0);
});

test("aborting while the tunnel is still being set up never spawns frpc", async () => {
  const f = fixture();
  let releaseGateway!: () => void;
  let gatewayStarted!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGateway = resolve; });
  const started = new Promise<void>((resolve) => { gatewayStarted = resolve; });
  const deps: ShareDeps = { ...f.deps, startGateway: (async () => {
    gatewayStarted();
    await gate; // the stop lands here, while setup is still in flight (the slow-runner retry race)
    return { server: undefined as never, port: 45678, close: async () => undefined };
  }) as ShareDeps["startGateway"] };
  const running = runShare({ port: 3000 }, deps);
  await started;
  f.controller.abort();
  releaseGateway();
  assert.equal(await running, 0, "a stop during setup ends as stopped, not as a setup error");
  assert.deepEqual(f.calls.configs, [], "no frpc is spawned after the stop");
});

test("a share prints its link, gives frpc a short-lived 0600 config, and on Ctrl+C stops frpc, closes the gateway and revokes the session", async () => {
  const f = fixture();
  const running = runShare({ port: 3000 }, f.deps);
  try {
    // Await observed tunnel output, rather than assuming drive I/O completes in 100 ms on a busy runner.
    const startDeadline = Date.now() + 5000;
    while (!f.log.some((line) => line.includes("Sharing http://")) && Date.now() < startDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(f.log.join(""), /Sharing http:\/\/127\.0\.0\.1:3000\n  https:\/\/s[0-9a-f]{14}\.share\.example\.test\/\?t=abc/u);
    assert.match(f.calls.configAtStart, /localPort = 45678/u);
    if (process.platform !== "win32") assert.equal(f.calls.modeAtStart, 0o600);
    // The removal is a 30 ms timer plus an async rm.
    const gone = async () => access(f.calls.configs[0]!).then(() => false, () => true);
    const cleanupDeadline = Date.now() + 5000;
    while (!await gone() && Date.now() < cleanupDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(await gone(), "the config with the token is removed shortly after frpc started");
  } finally {
    f.controller.abort();
    await running;
  }
  assert.equal(await running, 0);
  assert.equal(f.calls.killed, 1);
  assert.deepEqual(f.calls.revoke, [grant().id]);
  assert.ok(f.log.some((line) => line.includes("gateway closed for 3000")));
});

test("Frely ending the share (allowance used up) stops it with a message and a non-zero exit", async () => {
  const f = fixture({ heartbeat: async () => ({ active: false, reason: "quota_exhausted", remainingBytes: 0, expiresAt: "x" }) });
  assert.equal(await runShare({ port: 3000 }, f.deps), 1);
  assert.match(f.log.join(""), /allowance is used up; it renews on Monday \(UTC\)/u);
  assert.equal(f.calls.killed, 1);
});

test("frpc exiting, the link expiring and Frely being unreachable all end the share", async () => {
  const exited = fixture();
  const run = runShare({ port: 3000 }, exited.deps);
  await new Promise((resolve) => setTimeout(resolve, 50));
  exited.finish({ code: 1, stderr: "login to server failed: invalid session token" });
  assert.equal(await run, 1);
  assert.match(exited.log.join(""), /frpc exited with code 1: login to server failed/u);
  const expired = fixture({ expiresAt: new Date(Date.now() + 40).toISOString() });
  assert.equal(await runShare({ port: 3000 }, expired.deps), 1);
  assert.match(expired.log.join(""), /expired/u);
  const offline = fixture({ heartbeat: async () => { throw new Error("offline"); } });
  assert.equal(await runShare({ port: 3000 }, offline.deps), 1);
  assert.match(offline.log.join(""), /could not be reached/u);
});

test("--json prints one line with the link and no token", async () => {
  const f = fixture();
  const run = runShare({ port: 3000, json: true }, f.deps);
  await new Promise((resolve) => setTimeout(resolve, 60));
  f.controller.abort();
  await run;
  const line = JSON.parse(f.log.find((entry) => entry.startsWith("{"))!.trim());
  assert.equal(line.id, grant().id);
  assert.match(line.url, /^https:\/\//u);
  assert.ok(!JSON.stringify(line).includes("frs_"));
});

test("a folder share that lasts days is one session, sends who may open it, and prints the share address", async () => {
  const f = fixture();
  const folder = { code: "Abcdefghij", url: "https://s0a0a0a0a0a0a0a.share.test/", visibility: "team", expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() };
  const only = { ...grant(new Date(Date.now() + 7 * 86_400_000).toISOString()), folder };
  const created: unknown[] = [];
  const control: ShareControl = {
    async create(input) { created.push(input); return only; },
    async heartbeat() { return { active: true, remainingBytes: 1, expiresAt: "x" }; },
    async revoke(id) { f.calls.revoke.push(id); },
  };
  const root = process.cwd();
  const deps: ShareDeps = { ...f.deps, control: async () => control, startFolderServer: async () => ({ port: 4567, root, close: async () => undefined }) };
  const running = runShare({ port: 0, folder: root, folderDays: 7, folderVisibility: "team" }, deps);
  await new Promise((resolve) => setTimeout(resolve, 100));
  f.controller.abort();
  assert.equal(await running, 0);
  assert.equal((created[0] as { folderDays?: number }).folderDays, 7);
  assert.equal((created[0] as { folderVisibility?: string }).folderVisibility, "team");
  assert.equal(f.calls.configs.length, 1);
  assert.deepEqual(f.calls.revoke, [only.id]);
  const text = f.log.join("");
  assert.ok(text.includes("https://s0a0a0a0a0a0a0a.share.test/") && text.includes("Members of your Teams"));
});

test("folder visibility argument: self, team or link", async () => {
  const { parseFolderShareArguments } = await import("./run.js");
  assert.equal(parseFolderShareArguments(["/x"]).folderVisibility, undefined);
  assert.equal(parseFolderShareArguments(["/x", "--visibility", "link"]).folderVisibility, "link");
  assert.equal(parseFolderShareArguments(["/x", "--visibility=team"]).folderVisibility, "team");
  assert.throws(() => parseFolderShareArguments(["/x", "--visibility", "everyone"]), /--visibility must be/u);
});

test("folder arguments: 2d to 30d keep a link for days, 24h and 1d stay one session", async () => {
  const { parseFolderShareArguments } = await import("./run.js");
  assert.equal(parseFolderShareArguments(["/x", "--ttl", "30d"]).folderDays, 30);
  assert.equal(parseFolderShareArguments(["/x", "--ttl", "7d"]).folderDays, 7);
  assert.equal(parseFolderShareArguments(["/x", "--ttl", "2d"]).folderDays, 2);
  assert.equal(parseFolderShareArguments(["/x", "--ttl", "24h"]).folderDays, undefined);
  assert.equal(parseFolderShareArguments(["/x", "--ttl", "1d"]).ttlHours, 24);
  for (const bad of ["31d", "1.5d", "0h", "25h"]) assert.throws(() => parseFolderShareArguments(["/x", "--ttl", bad]));
});

/** A frpc stand-in that logs the given lines and then, optionally, exits. */
function loggingFrpc(lines: string[], exit?: { code: number }): FrpcProcess {
  let listener: (text: string) => void = () => undefined;
  let finish: (value: { code: number | null; stderr: string }) => void = () => undefined;
  const done = new Promise<{ code: number | null; stderr: string }>((resolve) => { finish = resolve; });
  setTimeout(() => { for (const line of lines) listener(line + "\n"); if (exit) finish({ code: exit.code, stderr: lines.join("\n") }); }, 5);
  return { done, kill: () => finish({ code: 0, stderr: "" }), onOutput: (l) => { listener = l; } };
}

test("a link is only printed once frpc has registered its proxy", async () => {
  const g = fixture();
  const deps: ShareDeps = { ...g.deps, spawnFrpc: () => loggingFrpc(["[I] login to server success", "[I] [share] start proxy success"]) };
  const running = runShare({ port: 3000 }, deps);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match(g.log.join(""), /Sharing http/u);
  g.controller.abort();
  assert.equal(await running, 0);
});

test("a sandboxed frpc that cannot dial the relay fails with the real reason and never prints the link", async () => {
  const g = fixture();
  const deps: ShareDeps = { ...g.deps, spawnFrpc: () => loggingFrpc(["\u001b[1;33m[W] connect to server error: dial tcp 203.0.113.7:7000: i/o timeout"], { code: 1 }) };
  await assert.rejects(runShare({ port: 3000 }, deps), /frpc exited with code 1: .*dial tcp 203\.0\.113\.7:7000: i\/o timeout/u);
  assert.doesNotMatch(g.log.join(""), /Sharing http/u);
  assert.equal(g.calls.revoke.length, 1);
});

test("a frpc that never connects fails after the wait instead of printing a dead link", async () => {
  const g = fixture();
  const deps: ShareDeps = { ...g.deps, readyMs: 30, spawnFrpc: () => ({ done: new Promise(() => undefined), kill: () => undefined, onOutput: () => undefined }) };
  await assert.rejects(runShare({ port: 3000 }, deps), /did not connect to the relay within/u);
  assert.doesNotMatch(g.log.join(""), /Sharing http/u);
});

test("waitForTunnel: a refused proxy registration and an exit are reported with frpc's own words", async () => {
  const refused = await waitForTunnel(loggingFrpc(["[W] [share] start error: subdomain is not supported"]), 1000);
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.reason, /start error: subdomain is not supported/u);
  assert.match(describeFrpcExit(1, ""), /without a message/u);
  assert.match(describeFrpcExit(1, "dial tcp x: i/o timeout", { SANDBOX_RUNTIME: "1" }), /Frely sandbox/u);
  assert.doesNotMatch(describeFrpcExit(1, "dial tcp x: i/o timeout", {}), /sandbox/u);
});

test("inside the sandbox frpc is sent through the sandbox proxy; outside nothing changes", () => {
  const env = { SANDBOX_RUNTIME: "1", HTTPS_PROXY: "http://u:p@localhost:51234" };
  assert.equal(sandboxProxyUrl(env), "http://u:p@localhost:51234");
  assert.equal(sandboxProxyUrl({ HTTPS_PROXY: "http://localhost:1" }), undefined);
  assert.equal(sandboxProxyUrl({ SANDBOX_RUNTIME: "1", HTTPS_PROXY: "not a url", ALL_PROXY: "socks5h://localhost:9" }), "socks5h://localhost:9");
  assert.match(frpcConfigToml(grant(), 45678, env), /transport\.proxyURL = "http:\/\/u:p@localhost:51234"/u);
  assert.doesNotMatch(frpcConfigToml(grant(), 45678, {}), /proxyURL/u);
});

test("arguments: --label and folder --background", () => {
  assert.deepEqual(parseShareArguments(["3000", "--label", " preview "]), { port: 3000, label: "preview", rewriteHost: false, json: false });
  assert.equal(parseShareArguments(["3000", "--label=preview"]).label, "preview");
  assert.throws(() => parseShareArguments(["3000", "--label", ""]), /--label/u);
  assert.throws(() => parseShareArguments(["3000", "--label", "x".repeat(61)]), /--label/u);
  assert.equal(httpShareLabel(3000, "preview"), "127.0.0.1:3000 — preview");
  assert.equal(httpShareLabel(3000), "127.0.0.1:3000");
  const folder = parseFolderShareArguments(["docs", "--background", "--label", "Docs", "--visibility", "team", "--ttl", "3d", "--json"]);
  assert.deepEqual([folder.folder, folder.background, folder.label, folder.folderVisibility, folder.folderDays, folder.json], ["docs", true, "Docs", "team", 3, true]);
  assert.equal(parseFolderShareArguments(["docs"]).background, undefined);
  assert.throws(() => parseFolderShareArguments(["docs", "--label"]), /--label/u);
});

test("onEnded classifies terminal and transient ends; a supervised transient failure does not revoke the grant", async () => {
  // frpc login timeout before the proxy registers: transient frpc-exit, and keepGrantOnAbort leaves the grant for the supervisor.
  const supervised = fixture();
  const supervisedEnded: ShareEnded[] = [];
  const supervisedDeps: ShareDeps = {
    ...supervised.deps,
    spawnFrpc: () => loggingFrpc(["[W] login to server failed: connection write timeout"], { code: 1 }),
    onEnded: (ended) => { supervisedEnded.push(ended); },
  };
  await assert.rejects(runShare({ port: 3000, grant: grant(), keepGrantOnAbort: true, json: true }, supervisedDeps), /connection write timeout/u);
  assert.deepEqual(supervisedEnded.map((ended) => ended.reason), ["frpc-exit"]);
  assert.deepEqual(supervised.calls.revoke, [], "a supervised share's grant survives a transient failure");

  // The same failure in the foreground still revokes, exactly as before.
  const foreground = fixture();
  const foregroundEnded: ShareEnded[] = [];
  await assert.rejects(runShare({ port: 3000 }, {
    ...foreground.deps,
    spawnFrpc: () => loggingFrpc(["[W] login to server failed: connection write timeout"], { code: 1 }),
    onEnded: (ended) => { foregroundEnded.push(ended); },
  }), /connection write timeout/u);
  assert.deepEqual(foregroundEnded.map((ended) => ended.reason), ["frpc-exit"]);
  assert.equal(foreground.calls.revoke.length, 1);

  // Heartbeat ends are terminal and classified; unreachable Frely is transient.
  for (const [heartbeat, reason] of [
    [async () => ({ active: false, reason: "expired", remainingBytes: 0, expiresAt: "x" }), "expired"],
    [async () => ({ active: false, reason: "revoked", remainingBytes: 0, expiresAt: "x" }), "revoked"],
    [async () => ({ active: false, reason: "quota_exhausted", remainingBytes: 0, expiresAt: "x" }), "quota"],
  ] as const) {
    const f = fixture({ heartbeat });
    const seen: ShareEnded[] = [];
    assert.equal(await runShare({ port: 3000, grant: grant(), keepGrantOnAbort: true, json: true }, { ...f.deps, onEnded: (ended) => { seen.push(ended); } }), 1);
    assert.deepEqual(seen.map((ended) => ended.reason), [reason]);
    assert.deepEqual(f.calls.revoke, [], "a supervised share is never revoked by runShare");
  }
  const offline = fixture({ heartbeat: async () => { throw new Error("offline"); } });
  const offlineSeen: ShareEnded[] = [];
  assert.equal(await runShare({ port: 3000, grant: grant(), keepGrantOnAbort: true, json: true }, { ...offline.deps, onEnded: (ended) => { offlineSeen.push(ended); } }), 1);
  assert.deepEqual(offlineSeen.map((ended) => ended.reason), ["unreachable"]);
});
