import assert from "node:assert/strict";
import test from "node:test";
import { doctor, formatDoctor } from "./diagnostics.js";
import { McpConfigInvalidError, type McpMetadata } from "./mcp-authorization.js";
import type { DeviceBinding } from "./device/state.js";
import { HEARTBEAT_MAX_AGE_MS, type ConnectionStatus } from "./device/connection-status.js";

function fixture() {
  const binding: DeviceBinding = { version: 2, relayUrl: "https://test.invalid", userId: "user_test",
    deviceId: "drd_" + "a".repeat(32), publicKeySpki: "synthetic", keyThumbprint: "synthetic", updatedAt: new Date().toISOString() };
  const metadata: McpMetadata = { version: 1, relayUrl: binding.relayUrl, userId: binding.userId,
    mcpResource: "https://mcp.test.invalid/mcp",
    grant: { id: "mca_" + "b".repeat(32), deviceId: binding.deviceId, keyThumbprint: "synthetic",
      workspace: "/test/workspace", days: 1, approvalDeadline: new Date().toISOString(),
      approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), status: "active" } };
  const connection: ConnectionStatus = { version: 1, pid: process.pid, relayUrl: binding.relayUrl, userId: binding.userId,
    deviceId: binding.deviceId, workspace: metadata.grant.workspace, authorizationId: metadata.grant.id,
    state: "connected", mcpEnabled: true, updatedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() };
  const calls = { session: 0, mcp: 0, storage: 0 };
  const dependencies: NonNullable<Parameters<typeof doctor>[1]> = {
    inspectUpdate: async () => ({ currentVersion: "0.6.2", latestVersion: "0.6.2", state: "current" as const, message: "Up to date.", installation: { method: "npm" as const, entry: "/test/npm/frely", platform: process.platform } }),
    inspectAuth: async () => ({ configured: true, credentialStored: true, relayUrl: binding.relayUrl,
      user: { id: binding.userId, email: "user@example.com" }, configPath: "/test/config.json" }),
    inspectMcpMetadata: async () => metadata, readDeviceBinding: async () => binding,
    readConnectionStatus: async () => connection,
    serviceStatus: async () => ({ installed: true, active: true, platform: process.platform }),
    sandboxUnavailableReason: () => undefined,
    probeCredentialStore: async () => { calls.storage++; },
    whoami: async () => { calls.session++; return { id: binding.userId, email: "user@example.com" }; },
    requireMcpAuthorization: async () => { calls.mcp++; return { ...metadata, mcpUrl: metadata.mcpResource, sign: () => "unused" }; },
    desktopState: async () => ({ supported: true, installed: true, enabled: true, screenCapture: true, accessibility: true }),
  };
  return { binding, metadata, connection, calls, dependencies };
}

test("doctor summary is concise and performs no account, keyring or write probes", async () => {
  const f = fixture(), report = await doctor({}, f.dependencies);
  assert.equal(report.ok, true);
  assert.deepEqual(f.calls, { session: 0, mcp: 0, storage: 0 });
  assert.equal(report.details, undefined);
  assert.match(report.summary.connection, /recent heartbeat/);
  const output = formatDoctor(report);
  // The desktop takeover line shows only on macOS.
  assert.equal(output.trim().split("\n").length, process.platform === "darwin" ? 9 : 8);
  assert.doesNotMatch(output, /\/test\/config|\/test\/workspace|mca_/);
  assert.match(output, /frely doctor -v/);
});

test("doctor verbose validates configured capabilities and reports failures without secrets", async () => {
  const f = fixture();
  f.dependencies.requireMcpAuthorization = async () => { f.calls.mcp++; throw new Error("token=synthetic-secret"); };
  const report = await doctor({ verbose: true }, f.dependencies);
  assert.equal(report.ok, false);
  assert.deepEqual(f.calls, { session: 1, mcp: 1, storage: 1 });
  assert.equal(report.details?.configPath, "/test/config.json");
  assert.equal(report.details?.connection.live, true);
  assert.doesNotMatch(JSON.stringify(report), /synthetic-secret/);
  assert.match(formatDoctor(report), /mcp_authorization/);
});

test("doctor never treats a running service or stale/future heartbeat as a live connection", async () => {
  for (const heartbeatAt of [undefined, new Date(Date.now() - HEARTBEAT_MAX_AGE_MS - 1000).toISOString(),
    new Date(Date.now() + 60_000).toISOString()]) {
    const f = fixture(); f.connection.heartbeatAt = heartbeatAt;
    const report = await doctor({ verbose: true }, f.dependencies);
    assert.equal(report.ok, false);
    assert.equal(report.details?.service?.active, true);
    assert.equal(report.details?.connection.live, false);
    assert.equal(report.details?.connection.state, "unknown");
  }
});

test("doctor distinguishes transport health from MCP authorization and workspace readiness", async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.connection.mcpEnabled = false; },
    (f: ReturnType<typeof fixture>) => { f.connection.workspace = "/other"; },
    (f: ReturnType<typeof fixture>) => { f.connection.authorizationId = "mca_" + "c".repeat(32); },
    (f: ReturnType<typeof fixture>) => { f.metadata.grant.expiresAt = new Date(Date.now() - 1).toISOString(); },
  ]) {
    const f = fixture(); change(f);
    const report = await doctor({ verbose: true }, f.dependencies);
    assert.equal(report.ok, false);
    assert.equal(report.details?.connection.live, true);
    assert.equal(report.details?.connection.mcpReady, false);
  }
  const f = fixture(); f.binding.userId = "other";
  assert.equal((await doctor({}, f.dependencies)).ok, false);
});

test("doctor distinguishes disconnected and stopped, and accepts a healthy foreground relay", async () => {
  const f = fixture();
  f.dependencies.serviceStatus = async () => ({ installed: false, active: false, platform: process.platform });
  assert.equal((await doctor({}, f.dependencies)).ok, true);
  for (const state of ["disconnected", "stopped"] as const) {
    f.connection.state = state;
    const report = await doctor({ verbose: true }, f.dependencies);
    assert.equal(report.ok, false);
    assert.equal(report.details?.connection.state, state);
  }
});

test("a stopped record beside an active service is stale, not a final stop", async () => {
  const f = fixture();
  f.connection.state = "stopped";
  f.connection.heartbeatAt = undefined;
  const report = await doctor({ verbose: true }, f.dependencies);
  const check = report.checks.find((check) => check.name === "connection")!;
  assert.equal(check.status, "info");
  assert.match(check.detail, /Stale status record/);
  assert.doesNotMatch(check.detail, /Run frely link on\./);
  assert.match(report.summary.connection, /stale record; service running/);
  assert.equal(report.details?.connection.state, "stopped");
});

test("unconfigured MCP is optional", async () => {
  const f = fixture();
  f.dependencies.inspectAuth = async () => ({ configured: false, credentialStored: false, configPath: "/test/config.json" });
  f.dependencies.inspectMcpMetadata = async () => null;
  f.dependencies.readDeviceBinding = async () => null;
  const report = await doctor({}, f.dependencies);
  assert.equal(report.ok, true);
  assert.match(report.summary.mcp, /Not enabled/);
});

test("invalid MCP metadata is a failure, not silently treated as optional", async () => {
  const f = fixture();
  f.dependencies.inspectMcpMetadata = async () => { throw new Error("invalid config with synthetic-secret"); };
  const report = await doctor({}, f.dependencies);
  assert.equal(report.ok, false);
  assert.doesNotMatch(JSON.stringify(report), /synthetic-secret/);
  assert.match(report.summary.mcp, /Configuration unreadable/);
});

test("doctor names invalid MCP configuration and points to frely link on", async () => {
  for (const [reason, expected] of [["legacy_url", /older CLI\. Run frely link on to repair/], ["malformed", /invalid\. Run frely link on to repair/]] as const) {
    const f = fixture();
    f.dependencies.inspectMcpMetadata = async () => { throw new McpConfigInvalidError(reason); };
    const report = await doctor({}, f.dependencies);
    assert.equal(report.ok, false);
    assert.match(report.summary.mcp, expected);
    assert.match(report.checks.find((check) => check.name === "mcp")!.detail, expected);
  }
});


test("doctor exposes version checks as informational when an update is available or the registry is offline", async () => {
  for (const state of ["available", "unavailable"] as const) {
    const f = fixture();
    f.dependencies.inspectUpdate = async () => ({ currentVersion: "0.6.2", state,
      message: state === "available" ? "0.6.2 → 0.7.0. Run frely self update." : "Version lookup unavailable.",
      installation: { method: "npm", entry: "/test/npm/frely", platform: process.platform } });
    const result = await doctor({}, f.dependencies);
    assert.equal(result.ok, true);
    assert.equal(result.update.state, state);
    assert.equal(result.checks.find((check) => check.name === "update")?.status, "info");
    assert.equal(result.summary.installation, "npm: /test/npm/frely");
  }
});

test("doctor distinguishes automatic activation from legacy service maintenance without accepting another process", async () => {
  const f = fixture();
  f.connection.cliVersion = "0.0.1";
  f.dependencies.serviceStatus = async () => ({ installed: true, active: true, platform: process.platform, pid: process.pid });
  f.connection.autoRefresh = true;
  const automatic = await doctor({}, f.dependencies);
  assert.match(automatic.summary.service, /will switch after active work/);
  assert.doesNotMatch(automatic.summary.service, /restart.*local terminal/i);
  f.connection.autoRefresh = false;
  assert.match((await doctor({}, f.dependencies)).summary.service, /restart.*local terminal/i);
  f.connection.autoRefresh = true;
  f.dependencies.serviceStatus = async () => ({ installed: true, active: true, platform: process.platform, pid: process.pid + 1 });
  const other = await doctor({}, f.dependencies);
  assert.equal(other.checks.some((check) => check.name === "service_version"), false);
});

test("doctor fails the sandbox check when device MCP is on and the sandbox cannot run", async () => {
  const previous = process.env.FRELY_SANDBOX;
  delete process.env.FRELY_SANDBOX; // test-preload turns the sandbox off for every test
  try {
  const f = fixture();
  f.dependencies.sandboxUnavailableReason = () => "missing dependencies: bubblewrap (bwrap) not installed";
  const enabled = (await doctor({}, f.dependencies)).checks.find((check) => check.name === "sandbox");
  assert.equal(enabled?.status, "fail");
  assert.match(enabled?.detail ?? "", /bubblewrap/u);
  f.dependencies.inspectMcpMetadata = async () => null;
  assert.equal((await doctor({}, f.dependencies)).checks.find((check) => check.name === "sandbox")?.status, "info");
  } finally {
    if (previous === undefined) delete process.env.FRELY_SANDBOX; else process.env.FRELY_SANDBOX = previous;
  }
});

test("doctor nudges a disconnected same-version service once, after reading state", async () => {
  const { VERSION } = await import("./version.js");
  const f = fixture();
  f.connection.state = "disconnected"; f.connection.heartbeatAt = new Date(Date.now() - HEARTBEAT_MAX_AGE_MS - 1000).toISOString();
  f.connection.cliVersion = VERSION;
  f.dependencies.serviceStatus = async () => ({ installed: true, active: true, pid: f.connection.pid, platform: process.platform });
  const pids: number[] = [];
  f.dependencies.requestReconnect = (pid) => { pids.push(pid); return true; };
  const report = await doctor({}, f.dependencies);
  assert.deepEqual(pids, [process.pid]);
  assert.match(report.summary.connection, /Disconnected/);
  // Connected, other-version or pid-less services are never signalled.
  for (const change of [(c: typeof f.connection) => { c.state = "connected"; c.heartbeatAt = new Date().toISOString(); }, (c: typeof f.connection) => { c.cliVersion = "0.0.0"; }]) {
    const g = fixture(); g.connection.state = "disconnected"; g.connection.cliVersion = VERSION; change(g.connection);
    g.dependencies.serviceStatus = async () => ({ installed: true, active: true, pid: g.connection.pid, platform: process.platform });
    g.dependencies.requestReconnect = () => { throw new Error("must not signal"); };
    await doctor({}, g.dependencies);
  }
});

test("doctor also nudges a disconnected standby service (null state, no MCP lease)", async () => {
  const { VERSION } = await import("./version.js");
  const f = fixture();
  f.connection.state = "disconnected"; f.connection.mcpEnabled = false; f.connection.cliVersion = VERSION;
  f.connection.heartbeatAt = new Date(Date.now() - HEARTBEAT_MAX_AGE_MS - 1000).toISOString();
  f.dependencies.inspectMcpMetadata = async () => null;
  f.dependencies.serviceStatus = async () => ({ installed: true, active: true, pid: f.connection.pid, platform: process.platform });
  const pids: number[] = [];
  f.dependencies.requestReconnect = (pid) => { pids.push(pid); return true; };
  const report = await doctor({}, f.dependencies);
  assert.deepEqual(pids, [process.pid]);
  assert.match(report.summary.connection, /Disconnected/);
});

test("a Mac without Frely Desktop Helper gets a yellow warning, never a failure", { skip: process.platform !== "darwin" }, async () => {
  const f = fixture();
  f.dependencies.desktopState = async () => ({ supported: true, installed: false, enabled: false });
  const report = await doctor({}, f.dependencies);
  assert.equal(report.ok, true);
  assert.equal(report.checks.find((check) => check.name === "desktop_takeover")?.status, "warn");
  const plain = formatDoctor(report, false);
  assert.match(plain, /^Desktop takeover: Not set up .*frely link desktop on\)$/mu);
  assert.doesNotMatch(plain, /\u001b/u);
  assert.match(formatDoctor(report, true), /\u001b\[33mDesktop takeover: Not set up[^\n]*\u001b\[39m/u);
  f.dependencies.desktopState = async () => ({ supported: true, installed: true, enabled: true, screenCapture: true, accessibility: false });
  assert.match(formatDoctor(await doctor({}, f.dependencies), false), /Needs permission: 1 of 2 on \(Screen Recording on, Accessibility off; run frely link desktop on\)/u);
});

test("a ready Mac shows both permissions on in the summary and passes the verbose check", { skip: process.platform !== "darwin" }, async () => {
  const f = fixture();
  const summary = formatDoctor(await doctor({}, f.dependencies), true);
  assert.match(summary, /^Desktop takeover: Ready \(Screen Recording on, Accessibility on\)$/mu);
  assert.doesNotMatch(summary, /\u001b\[33mDesktop takeover/u);
  const verbose = await doctor({ verbose: true }, f.dependencies);
  assert.equal(verbose.checks.find((check) => check.name === "desktop_takeover")?.status, "pass");
  assert.match(formatDoctor(verbose, false), /PASS desktop_takeover: Ready \(Screen Recording on, Accessibility on\)/u);
});
