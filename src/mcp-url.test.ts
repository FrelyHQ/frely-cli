import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { basicCredentialStore } from "./credential-basic.js";
import { credentialStore } from "./credential-store.js";
import { generateMcpKey, inspectMcpMetadata, McpConfigInvalidError, mcpMetadataPath, mcpVerificationUri, revokeMcpAuthorization, setupMcpAuthorization, type McpAuthorizationView } from "./mcp-authorization.js";
import { ensureMcpAuthorization, startMcp } from "./mcp-command.js";
import { useMemoryCredentialStore } from "./test-support.js";

async function fixture(t: TestContext, denied = false, offeredLink: (id: string) => unknown = () => "https://test.invalid/device?g=ABCDEFGH") {
  const directory = await mkdtemp(join(tmpdir(), "frely-mcp-url-"));
  const restore = useMemoryCredentialStore();
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.XDG_CONFIG_HOME = directory;
  // A device without --workspace shares ~/Frely, which is created on setup: keep that out of the real home directory.
  const home = join(directory, "home");
  await mkdir(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FRELY_NO_BROWSER = "1";
  const originalFetch = globalThis.fetch;
  t.after(async () => {
    restore();
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const relayUrl = "https://test.invalid", userId = "user_test", deviceId = `drd_${"1".repeat(32)}`;
  const mcpResource = "https://mcp.test.invalid/mcp";
  await mkdir(join(directory, "frely"), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "frely", "config.json"), JSON.stringify({
    version: 3, relayUrl, user: { id: userId, email: "user@example.com" },
  }), { mode: 0o600 });
  await basicCredentialStore.setPassword("frely-cli-basic-v1", relayUrl, JSON.stringify({
    version: 1, type: "basic-oauth", accessToken: "synthetic-basic", expiresAt: Date.now() + 3600000,
  }));
  let current: McpAuthorizationView | null = null;
  const state = { requests: 0, installations: [] as string[], messages: [] as string[] };
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/me") return Response.json({ user: { id: userId, email: "user@example.com" } });
    if (path === "/api/user/device-relay/enroll") return Response.json({ deviceId });
    assert.equal(path, "/api/user/device-relay/mcp");
    if (options?.method === "POST") {
      const body = JSON.parse(String(options.body));
      assert.equal(body.action, "request");
      state.requests++;
      current = {
        id: `mca_${state.requests.toString(16).padStart(32, "0")}`, deviceId, workspace: body.workspace,
        keyThumbprint: body.keyThumbprint, days: body.days,
        approvalDeadline: new Date(Date.now() + 900000).toISOString(), approvedAt: null, expiresAt: null, status: "pending",
      };
      return Response.json({ ...current, mcpResource, ...(offeredLink ? { verificationUri: offeredLink(current.id) } : {}) }, { status: 201 });
    }
    assert.ok(current);
    if (current.status === "pending") {
      // Simulate the server's browser decision, never an approval by the basic token.
      const now = Date.now();
      current = denied ? { ...current, status: "revoked" } : {
        ...current, status: "active", approvedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + current.days * 86400000).toISOString(),
      };
    }
    return Response.json(current);
  };
  const notify = (message: string) => { state.messages.push(message); };
  const install = async (workspace: string) => {
    const metadata = await inspectMcpMetadata();
    assert.equal(metadata?.grant.status, "active", "service installation must wait for approval");
    assert.equal(metadata?.grant.workspace, workspace);
    state.installations.push(workspace);
    return { installed: true, active: true, platform: process.platform, workspace };
  };
  return { directory, home, relayUrl, userId, mcpResource, state, notify, install };
}

test("frely mcp sets up an unconfigured device once, then returns the same authorization silently", async (t) => {
  const f = await fixture(t);
  const project = join(f.directory, "project with spaces");
  await mkdir(project);
  const authorization = await ensureMcpAuthorization({ workspace: project, notify: f.notify }, f.install);
  const workspace = await realpath(project);
  assert.equal(authorization.grant.workspace, workspace);
  assert.equal(authorization.grant.days, 90);
  assert.equal(authorization.mcpUrl, f.mcpResource);
  assert.deepEqual(f.state.installations, [workspace]);
  assert.match(f.state.messages.join(""), /Enabling device MCP for .*\nDevice MCP execution authorization: 90 days/);
  assert.match(f.state.messages.join(""), /Approve: https:\/\/test.invalid\/device\?g=ABCDEFGH\nCode: ABCD-EFGH\n/);
  assert.match(f.state.messages.join(""), /Background service: running/);
  const metadata = await readFile(mcpMetadataPath(), "utf8");
  f.state.messages.length = 0;
  for (const input of [{}, { workspace: project }]) {
    const again = await ensureMcpAuthorization({ ...input, notify: f.notify }, f.install);
    assert.equal(again.grant.id, authorization.grant.id);
    assert.equal(again.grant.keyThumbprint, authorization.grant.keyThumbprint);
    assert.equal(again.grant.expiresAt, authorization.grant.expiresAt);
  }
  assert.equal(f.state.requests, 1);
  assert.deepEqual(f.state.installations, [workspace]);
  assert.deepEqual(f.state.messages, []);
  assert.equal(await readFile(mcpMetadataPath(), "utf8"), metadata);
});

test("a new device without --workspace shares ~/Frely, creating it, not the home directory", async (t) => {
  const f = await fixture(t);
  const authorization = await ensureMcpAuthorization({ notify: f.notify }, f.install);
  const expected = join(await realpath(f.home), "Frely");
  assert.equal(authorization.grant.workspace, expected);
  assert.ok((await stat(expected)).isDirectory());
  assert.deepEqual(f.state.installations, [expected]);
});

test("frely link on clears an authorization saved for another account and sets up again", async (t) => {
  const f = await fixture(t);
  const project = join(f.directory, "project");
  await mkdir(project);
  const first = await ensureMcpAuthorization({ workspace: project, notify: f.notify }, f.install);
  const stored = JSON.parse(await readFile(mcpMetadataPath(), "utf8"));
  await writeFile(mcpMetadataPath(), JSON.stringify({ ...stored, userId: "user_before_reset" }) + "\n", { mode: 0o600 });
  f.state.messages.length = 0;
  const again = await ensureMcpAuthorization({ workspace: project, notify: f.notify }, f.install);
  assert.equal(f.state.requests, 2);
  assert.notEqual(again.grant.id, first.grant.id);
  assert.equal(again.userId, f.userId);
  assert.match(f.state.messages.join(""), /belongs to a different account\. Cleared it/);
});

test("frely link off clears an authorization saved for another account without calling the relay", async (t) => {
  const f = await fixture(t);
  const project = join(f.directory, "project");
  await mkdir(project);
  await ensureMcpAuthorization({ workspace: project, notify: f.notify }, f.install);
  const stored = JSON.parse(await readFile(mcpMetadataPath(), "utf8"));
  await writeFile(mcpMetadataPath(), JSON.stringify({ ...stored, userId: "user_before_reset" }) + "\n", { mode: 0o600 });
  f.state.messages.length = 0;
  await revokeMcpAuthorization(f.notify);
  assert.equal(await inspectMcpMetadata(), null);
  assert.match(f.state.messages.join(""), /belongs to a different account\. Cleared it/);
});

test("frely link on configures once, then only starts the service", async (t) => {
  const f = await fixture(t);
  const project = join(f.directory, "project");
  await mkdir(project);
  const workspace = await realpath(project);
  let status = { installed: false, active: false, platform: process.platform };
  const started: string[] = [];
  const deps = {
    installService: f.install,
    serviceStatus: async () => status,
    startService: async () => { started.push("start"); status = { installed: true, active: true, platform: process.platform }; return status; },
  };
  const first = await startMcp({ workspace: project, notify: f.notify }, deps);
  assert.equal(first.mcpUrl, f.mcpResource);
  assert.deepEqual(f.state.installations, [workspace]);
  assert.equal(f.state.requests, 1);
  // Stopped but installed: start without a new approval.
  status = { installed: true, active: false, platform: process.platform };
  const second = await startMcp({ notify: f.notify }, deps);
  assert.equal(second.grant.id, first.grant.id);
  assert.deepEqual(started, ["start"]);
  assert.equal(f.state.requests, 1);
  // Already running: nothing to do.
  await startMcp({ notify: f.notify }, deps);
  assert.deepEqual(started, ["start"]);
  // Running but no longer serving remote commands (its session closed): restart it.
  await startMcp({ notify: f.notify }, { ...deps, serviceStalled: async () => true });
  assert.deepEqual(f.state.installations, [workspace, workspace]);
  assert.deepEqual(started, ["start"]);
  f.state.installations.pop();
  // Already running but the relay connection is stale: link on must not claim success.
  // It asks the service to reconnect, verifies a live heartbeat, and only then reports online.
  const nudges: number[] = [];
  let healthChecks = 0;
  f.state.messages.length = 0;
  await startMcp({ notify: f.notify }, { ...deps,
    connectionHealth: async () => (++healthChecks === 1
      ? { health: "stale" as const, heartbeatAgeMs: 7_200_000, pid: 4242 }
      : { health: "live" as const, heartbeatAgeMs: 1000, pid: 4242 }),
    requestReconnect: (pid: number) => { nudges.push(pid); return true; },
    sleep: async () => undefined });
  assert.deepEqual(nudges, [4242]);
  assert.match(f.state.messages.join(""), /relay connection is stale, last heartbeat 7200s ago/);
  assert.match(f.state.messages.join(""), /verified online after reconnect/);
  assert.doesNotMatch(f.state.messages.join(""), /already running\n/);
  // Stale and the nudge does not recover: restart the service, then verify again.
  healthChecks = 0;
  f.state.messages.length = 0;
  await startMcp({ notify: f.notify }, { ...deps,
    connectionHealth: async () => (++healthChecks <= 11
      ? { health: "disconnected" as const, pid: 4242 }
      : { health: "live" as const, heartbeatAgeMs: 500, pid: 4243 }),
    requestReconnect: () => true,
    sleep: async () => undefined });
  assert.match(f.state.messages.join(""), /restarting the background service/);
  assert.match(f.state.messages.join(""), /verified online after restart/);
  f.state.installations.pop();
  // Authorized but service removed: reinstall without a new approval.
  status = { installed: false, active: false, platform: process.platform };
  await startMcp({ notify: f.notify }, deps);
  assert.deepEqual(f.state.installations, [workspace, workspace]);
  assert.equal(f.state.requests, 1);
});

test("link on starts the service on the device authorization when the account refresh token is dead", async (t) => {
  const f = await fixture(t);
  const project = join(f.directory, "project");
  await mkdir(project);
  const workspace = await realpath(project);
  let status = { installed: true, active: false, platform: process.platform };
  const started: string[] = [];
  const deps = {
    installService: f.install,
    serviceStatus: async () => status,
    startService: async () => { started.push("start"); status = { installed: true, active: true, platform: process.platform }; return status; },
  };
  const first = await startMcp({ workspace: project, notify: f.notify }, deps);
  // The account access token expires and its refresh token is refused (invalid_grant), while the
  // device MCP authorization above stays valid: link on must warn, not block before starting.
  const stored = JSON.parse((await basicCredentialStore.getPassword("frely-cli-basic-v1", f.relayUrl))!);
  await basicCredentialStore.setPassword("frely-cli-basic-v1", f.relayUrl,
    JSON.stringify({ ...stored, refreshToken: "synthetic-dead-refresh", expiresAt: Date.now() - 1_000 }));
  const innerFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (new URL(String(url)).pathname === "/api/auth/oauth2/token") {
      return Response.json({ error: "invalid_grant", error_description: "session not found" }, { status: 400 });
    }
    return innerFetch(url, options);
  };
  f.state.messages.length = 0;
  status = { installed: true, active: false, platform: process.platform };
  const again = await startMcp({ notify: f.notify }, deps);
  assert.equal(again.grant.id, first.grant.id);
  assert.equal(again.grant.workspace, workspace);
  assert.deepEqual(started, ["start"]);
  assert.match(f.state.messages.join(""), /reauthorization_required/);
  assert.match(f.state.messages.join(""), /Background service: running/);
  assert.doesNotMatch(f.state.messages.join(""), /temporarily unavailable/);
});

test("frely mcp refuses to switch the primary workspace and points to workspace add", async (t) => {
  const f = await fixture(t);
  const original = await setupMcpAuthorization(f.directory, 30);
  const other = join(f.directory, "other");
  await mkdir(other);
  await assert.rejects(ensureMcpAuthorization({ workspace: other, notify: f.notify }, f.install), /frely link workspace add/);
  assert.equal((await inspectMcpMetadata())?.grant.id, original.grant.id);
  assert.equal(f.state.requests, 1);
  assert.deepEqual(f.state.installations, []);
});

test("frely mcp renews an expired grant or an explicit --days for the same workspace", async (t) => {
  for (const scenario of ["expired", "days"] as const) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t);
      const original = await setupMcpAuthorization(f.directory, 30);
      if (scenario === "expired") t.mock.timers.enable({ apis: ["Date"], now: Date.parse(original.grant.expiresAt!) + 1 });
      const renewed = await ensureMcpAuthorization({ ...(scenario === "days" ? { days: "365" } : {}), notify: f.notify }, f.install);
      assert.notEqual(renewed.grant.id, original.grant.id);
      assert.equal(renewed.grant.workspace, original.grant.workspace);
      assert.equal(renewed.grant.days, scenario === "days" ? 365 : 90);
      assert.equal(renewed.mcpUrl, original.mcpUrl);
      assert.equal(f.state.requests, 2);
      assert.deepEqual(f.state.installations, [original.grant.workspace]);
      assert.match(f.state.messages.join(""), /Renewing device MCP authorization/);
    });
  }
});

test("frely mcp does not silently replace a missing key", async (t) => {
  const f = await fixture(t);
  const original = await setupMcpAuthorization(f.directory);
  await credentialStore.deletePassword("frely-cli-mcp-authorization-v1", `${f.relayUrl}|${f.userId}|${original.grant.id}`);
  const metadata = await readFile(mcpMetadataPath(), "utf8");
  await assert.rejects(ensureMcpAuthorization({ notify: f.notify }, f.install), /secure credential is unavailable.*--days/);
  assert.equal(f.state.requests, 1);
  assert.deepEqual(f.state.installations, []);
  assert.deepEqual(f.state.messages, []);
  assert.equal(await readFile(mcpMetadataPath(), "utf8"), metadata);
});

test("frely mcp moves invalid or legacy configuration aside and sets up again", async (t) => {
  for (const scenario of ["malformed", "legacy-url"] as const) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t);
      const original = await setupMcpAuthorization(f.directory);
      const stored = JSON.parse(await readFile(mcpMetadataPath(), "utf8"));
      const content = scenario === "malformed" ? "{not json\n"
        : JSON.stringify({ ...stored, mcpResource: `https://mcp.test.invalid/mcp/${original.grant.deviceId}` }) + "\n";
      await writeFile(mcpMetadataPath(), content, { mode: 0o600 });
      await assert.rejects(inspectMcpMetadata(), (error: unknown) => error instanceof McpConfigInvalidError
        && error.reason === (scenario === "malformed" ? "malformed" : "legacy_url"));
      const workspace = await realpath(f.directory);
      const repaired = await ensureMcpAuthorization({ workspace, notify: f.notify }, f.install);
      assert.notEqual(repaired.grant.id, original.grant.id);
      assert.equal(repaired.mcpUrl, f.mcpResource);
      assert.equal(f.state.requests, 2);
      assert.deepEqual(f.state.installations, [workspace]);
      assert.match(f.state.messages.join(""), /Moved it to .*authorization\.json\.invalid-.*\nEnabling device MCP/);
      const backups = (await readdir(dirname(mcpMetadataPath()))).filter((name) => name.startsWith("authorization.json.invalid-"));
      assert.equal(backups.length, 1);
      assert.equal(await readFile(join(dirname(mcpMetadataPath()), backups[0]!), "utf8"), content);
    });
  }
});

test("frely mcp keeps a configuration written with the previous /mcp/devices URL", async (t) => {
  const f = await fixture(t);
  await setupMcpAuthorization(f.directory);
  const stored = JSON.parse(await readFile(mcpMetadataPath(), "utf8"));
  const previous = "https://mcp.test.invalid/mcp/devices";
  await writeFile(mcpMetadataPath(), JSON.stringify({ ...stored, mcpResource: previous }) + "\n", { mode: 0o600 });
  assert.equal((await inspectMcpMetadata())?.mcpResource, previous);
});

test("frely mcp follows the address the relay reports and keeps the stored one when it reports none", async (t) => {
  const f = await fixture(t);
  const original = await setupMcpAuthorization(f.directory, 30);
  assert.equal((await ensureMcpAuthorization({ notify: f.notify }, f.install)).mcpUrl, f.mcpResource);
  const relayFetch = globalThis.fetch;
  const reported = "https://mcp.moved.invalid/mcp";
  globalThis.fetch = async (url, options) => {
    const response = await relayFetch(url, options);
    if (options?.method !== "GET" || new URL(String(url)).pathname !== "/api/user/device-relay/mcp") return response;
    return Response.json({ ...await response.json(), mcpResource: reported });
  };
  const moved = await ensureMcpAuthorization({ notify: f.notify }, f.install);
  assert.equal(moved.mcpUrl, reported);
  assert.equal(moved.grant.id, original.grant.id);
  assert.equal((await inspectMcpMetadata())?.mcpResource, reported);
  globalThis.fetch = relayFetch;
  assert.equal((await ensureMcpAuthorization({ notify: f.notify }, f.install)).mcpUrl, reported);
  assert.equal(f.state.requests, 1);
});

test("frely mcp leaves unreadable configuration untouched", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  await setupMcpAuthorization(f.directory);
  await chmod(mcpMetadataPath(), 0o644);
  await assert.rejects(ensureMcpAuthorization({ notify: f.notify }, f.install), /permissions are unsafe/);
  assert.equal(f.state.requests, 1);
  assert.ok(await inspectMcpMetadata().then(() => false, () => true));
  assert.deepEqual((await readdir(dirname(mcpMetadataPath()))).filter((name) => name.includes(".invalid-")), []);
});

test("frely mcp fails without installing a service when browser approval is denied", async (t) => {
  const f = await fixture(t, true);
  await assert.rejects(ensureMcpAuthorization({ workspace: f.directory, notify: f.notify }, f.install), /approval was denied or expired/);
  assert.deepEqual(f.state.installations, []);
  assert.equal(await inspectMcpMetadata(), null);
  assert.doesNotMatch(f.state.messages.join(""), /Background service/);
});

test("frely mcp propagates service installation failure instead of returning a successful connection", async (t) => {
  const f = await fixture(t);
  await assert.rejects(ensureMcpAuthorization({ workspace: f.directory, notify: f.notify }, async () => {
    throw new Error("synthetic service failure");
  }), /synthetic service failure/);
  assert.equal((await inspectMcpMetadata())?.grant.workspace, await realpath(f.directory));
  assert.doesNotMatch(f.state.messages.join(""), /Background service/);
});

test("frely link on without a login signs in first and keeps prompts off stdout, including JSON mode", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-mcp-url-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("./index.js", import.meta.url));
  for (const args of [["link", "on"], ["link", "on", "--json"]]) {
    await assert.rejects(promisify(execFile)(process.execPath, [entry, ...args], {
      cwd: directory,
      // An unreachable loopback relay: the sign-in request fails at once instead of waiting for a browser approval.
      env: { ...process.env, HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory, FRELY_NO_BROWSER: "1", FRELY_RELAY_URL: "http://127.0.0.1:9" },
      timeout: 20000,
    }), (error: unknown) => {
      const result = error as Error & { code: number; stdout: string; stderr: string };
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /Enabling device MCP for/u, "MCP setup must not start before a login exists");
      assert.notEqual(result.stderr.trim(), "");
      return true;
    });
  }
});

test("frely mcp enables a preapproved device with its pregenerated key and no browser approval", async (t) => {
  const f = await fixture(t);
  const inner = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (url, options) => {
    if (new URL(String(url)).pathname === "/api/user/device-relay/mcp" && options?.method === "POST") {
      const body = JSON.parse(String(options.body));
      bodies.push(body);
      const now = Date.now();
      return Response.json({
        id: `mca_${"a".repeat(32)}`, deviceId: `drd_${"1".repeat(32)}`, workspace: body.workspace, keyThumbprint: body.keyThumbprint, days: body.days,
        approvalDeadline: new Date(now + 900000).toISOString(), approvedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + body.days * 86400000).toISOString(), status: "active", mcpResource: f.mcpResource,
      }, { status: 201 });
    }
    return inner(url, options);
  };
  const key = generateMcpKey();
  const project = join(f.directory, "project");
  await mkdir(project);
  const authorization = await ensureMcpAuthorization({ workspace: project, days: "30", notify: f.notify, preset: { privateKeyPem: key.privateKeyPem, preapproval: "signed-token" } }, f.install);
  assert.equal(authorization.grant.status, "active");
  assert.equal(authorization.grant.keyThumbprint, key.keyThumbprint);
  assert.equal(authorization.grant.days, 30);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.preapproval, "signed-token");
  assert.doesNotMatch(f.state.messages.join(""), /Approve:/);
  assert.deepEqual(f.state.installations, [await realpath(project)]);
});

test("frely mcp prints the short approval link the relay offers and falls back to the long link otherwise", async (t) => {
  // Other origins, other pages, other parameters and a malformed code are not trusted: the relay is not one this CLI works with.
  for (const offered of ["https://attacker.invalid/device?g=ABCDEFGH", "https://test.invalid/login?g=ABCDEFGH", "https://test.invalid/device?g=ABC", "https://test.invalid/device?g=ABCDEFGH&next=x",
    "https://test.invalid/device?m=ABCDEFGH", `https://test.invalid/device?mcp_request=mca_${"2".repeat(32)}`, "javascript:alert(1)", 42, undefined]) {
    assert.throws(() => mcpVerificationUri("https://test.invalid", offered), /usable approval link/);
  }
  assert.equal(mcpVerificationUri("https://test.invalid", "https://test.invalid/device?g=ABCDEFGH"), "https://test.invalid/device?g=ABCDEFGH");
});

test("frely link on sets up again when Frely no longer knows the saved authorization", async (t) => {
  const f = await fixture(t);
  const project = join(f.directory, "project");
  await mkdir(project);
  const workspace = await realpath(project);
  const first = await ensureMcpAuthorization({ workspace: project, notify: f.notify }, f.install);
  const fixtureFetch = globalThis.fetch;
  let forgotten = true;
  globalThis.fetch = async (url, options) => {
    const target = new URL(String(url));
    // The relay answers 404 "MCP authorization not found." for the old grant only; every other call reaches the fixture.
    if (forgotten && target.pathname === "/api/user/device-relay/mcp" && options?.method === "GET" && target.searchParams.get("requestId") === first.grant.id) {
      forgotten = false;
      return Response.json({ error: { code: "mcp_authorization_invalid", message: "MCP authorization not found." } }, { status: 404 });
    }
    return fixtureFetch(url, options);
  };
  const status = { installed: true, active: true, platform: process.platform };
  const deps = { installService: f.install, serviceStatus: async () => status, startService: async () => status };
  f.state.messages.length = 0;
  const again = await startMcp({ notify: f.notify }, deps);
  assert.notEqual(again.grant.id, first.grant.id);
  assert.equal(again.grant.workspace, workspace);
  assert.equal(f.state.requests, 2);
  assert.match(f.state.messages.join(""), /no longer has this computer's saved MCP authorization/);
});
