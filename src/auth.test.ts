import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { authConfigPath, currentInstance, frelyMcpUrl, inspectAuth, LOGIN_REFRESH_UNAVAILABLE, login, refreshLockTiming, loginDevice, logout, normalizeRelayUrl, readConfig, requireLogin } from "./auth.js";
import { credentialStore } from "./credential-store.js";
import { basicCredentialStore } from "./credential-basic.js";
import { useMemoryCredentialStore } from "./test-support.js";

test("only a missing config is reported as not logged in", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-config-read-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  await assert.rejects(readConfig(), /No Frely login is configured/);
  await mkdir(authConfigPath(), { recursive: true });
  await assert.rejects(readConfig(), /could not read its login configuration/);
  await rm(authConfigPath(), { recursive: true });
  await writeFile(authConfigPath(), "");
  await assert.rejects(readConfig(), /configuration is invalid/);
});

test("basic OAuth login and refresh do not require the MCP secure store", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-basic-auth-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  for (const name of ["getPassword", "setPassword", "deletePassword"] as const) credentialStore[name] = async () => { throw new Error("MCP keychain locked"); };
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  let requestedScope = "";
  let requestedClient = "";
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") {
      const form = new URLSearchParams(String(options?.body));
      requestedScope = form.get("scope") ?? ""; requestedClient = form.get("client_id") ?? "";
      return Response.json({ device_code: "synthetic-code", user_code: "SYNTH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=SYNTH", expires_in: 300, interval: 1 });
    }
    if (path === "/api/auth/oauth2/token") return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600 });
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    if (path === "/api/auth/oauth2/revoke") return Response.json({});
    throw new Error("Unexpected synthetic endpoint");
  };
  assert.deepEqual(await login("https://test.invalid"), { id: "user_test", email: "user@example.com" });
  assert.equal(requestedClient, "frely-cli-basic");
  assert.equal(requestedScope.includes("device-relay:enroll"), false);
  assert.equal(requestedScope.includes("device-relay:connect"), false);
  assert.equal((await inspectAuth()).credentialStored, true);
  const stored = await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid");
  assert.equal(JSON.parse(stored!).type, "basic-oauth");
  assert.equal((await readFile(authConfigPath(), "utf8")).includes("synthetic-basic"), false);
  await logout();
  assert.equal(await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid"), null);
});

test("legacy password login cannot copy an account cookie into basic storage", async () => {
  await assert.rejects(login("user@example.com", "synthetic-password", "https://test.invalid"), /Password\/cookie login is not supported/);
});

test("login binds the session to the local device id when the Relay returns a session id", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-session-bind-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  let tokenBody = "";
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") {
      return Response.json({ device_code: "synthetic-code", user_code: "SYNTH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=SYNTH", expires_in: 300, interval: 1 });
    }
    if (path === "/api/auth/oauth2/token") {
      tokenBody = String(options?.body);
      return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600, frely_cli_session_id: "cli_sess_abc123" });
    }
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  const result = await loginDevice("https://test.invalid");
  assert.equal(result.sessionBound, true);
  assert.match(tokenBody, /session_binding_device_id=frd_local_/);
  assert.equal(new URLSearchParams(tokenBody).get("session_binding_device_name"), hostname().trim().slice(0, 64));
  const stored = await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid");
  assert.equal(JSON.parse(stored!).sessionBindingId, "cli_sess_abc123");
  const config = JSON.parse(await readFile(authConfigPath(), "utf8"));
  assert.match(config.deviceId, /frd_local_/);
  await logout();
});

test("login stores the machine's FreyMCP side token and logout revokes this machine's binding", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-mcp-side-token-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  let codeBody = "", tokenBody = "";
  const revokeBodies: string[] = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") {
      codeBody = String(options?.body);
      return Response.json({ device_code: "synthetic-code", user_code: "SYNTH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=SYNTH", expires_in: 300, interval: 1 });
    }
    if (path === "/api/auth/oauth2/token") {
      tokenBody = String(options?.body);
      return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600, frely_mcp_token: "fmcp_at_first" });
    }
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    if (path === "/api/auth/oauth2/revoke") { revokeBodies.push(String(options?.body)); return Response.json({}); }
    throw new Error("Unexpected synthetic endpoint");
  };
  await loginDevice("https://test.invalid");
  assert.match(codeBody, /scope=[^&]*mcp%3Ainvoke/u);
  assert.match(tokenBody, /resource=https%3A%2F%2Ftest.invalid%2Fmcp%2Fdevices/u);
  assert.match(tokenBody, /session_binding_device_id=frd_local_/u);
  const raw = await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid");
  const stored = JSON.parse(raw!);
  assert.equal(stored.mcpToken, "fmcp_at_first");
  // A near-expiry login refreshes and the new side token replaces the old one beside it.
  await basicCredentialStore.setPassword("frely-cli-basic-v1", "https://test.invalid", JSON.stringify({ ...stored, expiresAt: Date.now() + 5_000 }));
  const { credential } = await requireLogin();
  assert.equal(credential.mcpToken, "fmcp_at_first");
  await logout();
  assert.ok(revokeBodies.some((body) => /session_binding_device_id=frd_local_/u.test(body)));
});

test("login with no free controller slot still succeeds, says why, and stores no controller credential", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-slots-full-"));
  const oldFetch = globalThis.fetch;
  const oldWrite = process.stderr.write.bind(process.stderr);
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch; process.stderr.write = oldWrite;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") return Response.json({ device_code: "synthetic-code", user_code: "SYNTH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=SYNTH", expires_in: 300, interval: 1 });
    if (path === "/api/auth/oauth2/token") return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600, frely_controller_status: "slots_full" });
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  let warned = "";
  process.stderr.write = ((chunk: string | Uint8Array) => { warned += String(chunk); return true; }) as typeof process.stderr.write;
  await loginDevice("https://test.invalid");
  process.stderr.write = oldWrite;
  assert.match(warned, /no free slot/u);
  const stored = JSON.parse((await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid"))!);
  assert.equal(stored.accessToken, "synthetic-basic");
  assert.equal(stored.mcpToken, undefined);
});

test("login without a session id from an older Relay stays backward compatible", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-session-legacy-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") {
      return Response.json({ device_code: "synthetic-code", user_code: "SYNTH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=SYNTH", expires_in: 300, interval: 1 });
    }
    if (path === "/api/auth/oauth2/token") return Response.json({ access_token: "synthetic-basic", token_type: "bearer", expires_in: 3600 });
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  const result = await loginDevice("https://test.invalid");
  assert.equal(result.sessionBound, false);
  const stored = await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid");
  assert.equal(JSON.parse(stored!).sessionBindingId, undefined);
  await logout();
});

test("defaults to frely.cloud and asks retired-host logins without a stored credential to log in again", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-retired-relay-"));
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_RELAY_URL: process.env.FRELY_RELAY_URL };
  process.env.XDG_CONFIG_HOME = directory;
  delete process.env.FRELY_RELAY_URL;
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(normalizeRelayUrl(), "https://frely.cloud");
  await mkdir(dirname(authConfigPath()), { recursive: true });
  await writeFile(authConfigPath(), JSON.stringify({ version: 3, relayUrl: "https://app.frely.cloud", user: { id: "user_test", email: "user@example.com" } }));
  await assert.rejects(requireLogin(), /Frely moved to https:\/\/frely\.cloud/);
});

test("moves a login saved on app.frely.cloud to frely.cloud", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-retired-migrate-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_RELAY_URL: process.env.FRELY_RELAY_URL };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  delete process.env.FRELY_RELAY_URL;
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  const stored = JSON.stringify({ version: 1, type: "basic-oauth", accessToken: "synthetic-old", expiresAt: Date.now() + 3_600_000 });
  await basicCredentialStore.setPassword("frely-cli-basic-v1", "https://app.frely.cloud", stored);
  await mkdir(dirname(authConfigPath()), { recursive: true });
  await writeFile(authConfigPath(), JSON.stringify({ version: 3, relayUrl: "https://app.frely.cloud", user: { id: "user_test", email: "user@example.com" } }));
  const urls: string[] = [];
  globalThis.fetch = async (input) => { urls.push(String(input)); return Response.json({ user: { id: "user_test", email: "user@example.com" } }); };
  const result = await requireLogin();
  assert.equal(result.config.relayUrl, "https://frely.cloud");
  assert.deepEqual(urls, ["https://frely.cloud/api/auth/me"]);
  assert.equal(JSON.parse(await readFile(authConfigPath(), "utf8")).relayUrl, "https://frely.cloud");
  assert.equal(await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://frely.cloud"), stored);
  assert.equal(await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://app.frely.cloud"), null);
});

async function withExpiredLogin(t: import("node:test").TestContext, refresh: () => Response | Promise<Response>): Promise<{ refreshCalls: () => number }> {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-refresh-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  let loggedIn = false;
  let refreshCalls = 0;
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") {
      return Response.json({ device_code: "synthetic-code", user_code: "SYNTH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=SYNTH", expires_in: 300, interval: 1 });
    }
    if (path === "/api/auth/oauth2/token") {
      if (!loggedIn) return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600 });
      assert.equal(new URLSearchParams(String(options?.body)).get("grant_type"), "refresh_token");
      refreshCalls += 1;
      return refresh();
    }
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  await loginDevice("https://test.invalid");
  loggedIn = true;
  const stored = JSON.parse((await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid"))!);
  await basicCredentialStore.setPassword("frely-cli-basic-v1", "https://test.invalid", JSON.stringify({ ...stored, expiresAt: Date.now() - 1_000 }));
  return { refreshCalls: () => refreshCalls };
}

test("a network failure while refreshing is retried and never reported as a missing login", async (t) => {
  const login = await withExpiredLogin(t, () => { throw new TypeError("fetch failed"); });
  await assert.rejects(requireLogin(), (error: Error) => {
    assert.equal(error.message, LOGIN_REFRESH_UNAVAILABLE);
    return true;
  });
  assert.equal(login.refreshCalls(), 3);
  assert.equal((await inspectAuth()).credentialStored, true);
});

test("a transient 5xx while refreshing recovers on a short retry", async (t) => {
  let calls = 0;
  const login = await withExpiredLogin(t, () => {
    calls += 1;
    return calls === 1 ? new Response("bad gateway", { status: 502 }) : Response.json({ access_token: "synthetic-next", refresh_token: "synthetic-refresh-2", token_type: "bearer", expires_in: 3600 });
  });
  const auth = await requireLogin();
  assert.equal(auth.credential.value, "synthetic-next");
  assert.equal(login.refreshCalls(), 2);
  const stored = JSON.parse((await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid"))!);
  assert.equal(stored.refreshToken, "synthetic-refresh-2");
});

test("a rejected refresh token reports an expired login without retrying", async (t) => {
  const login = await withExpiredLogin(t, () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  await assert.rejects(requireLogin(), /reauthorization_required.*Run `frely login`/);
  assert.equal(login.refreshCalls(), 1);
});

test("a dead refresh token is reauthorization_required in every OAuth refusal shape, never temporarily unavailable", async (t) => {
  for (const response of [
    () => Response.json({ error: { code: "invalid_grant", message: "session not found" } }, { status: 400 }),
    () => Response.json({ error_description: "invalid_grant: session not found" }, { status: 401 }),
  ]) {
    const login = await withExpiredLogin(t, response);
    await assert.rejects(requireLogin(), (error: Error) => {
      assert.match(error.message, /reauthorization_required/);
      assert.match(error.message, /Run `frely login`/);
      assert.doesNotMatch(error.message, /temporarily unavailable/);
      return true;
    });
    assert.equal(login.refreshCalls(), 1);
  }
});

test("a refresh answered by a proxy or captive portal is retried later, never reported as an expired login", async (t) => {
  for (const response of [() => new Response("<html>blocked</html>", { status: 403 }), () => new Response("<html>login</html>", { status: 200 }), () => new Response("auth required", { status: 407 })]) {
    const login = await withExpiredLogin(t, response);
    await assert.rejects(requireLogin(), (error: Error) => error.message === LOGIN_REFRESH_UNAVAILABLE);
    assert.equal(login.refreshCalls(), 3);
  }
});

test("a refresh response cut off while its body is read is retried later, not an expired login", async (t) => {
  const login = await withExpiredLogin(t, () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("connection reset")); } }), { status: 200 }));
  await assert.rejects(requireLogin(), (error: Error) => error.message === LOGIN_REFRESH_UNAVAILABLE);
  assert.equal(login.refreshCalls(), 3);
});

test("a 401 with an OAuth error code means the login is gone", async (t) => {
  const login = await withExpiredLogin(t, () => Response.json({ error: "invalid_token" }, { status: 401 }));
  await assert.rejects(requireLogin(), /reauthorization_required.*Run `frely login`/);
  assert.equal(login.refreshCalls(), 1);
});

test("concurrent callers share one refresh and the lock is released afterwards", async (t) => {
  let calls = 0;
  const login = await withExpiredLogin(t, async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return Response.json({ access_token: `synthetic-next-${calls}`, refresh_token: `synthetic-refresh-${calls + 1}`, token_type: "bearer", expires_in: 3600 });
  });
  const [first, second] = await Promise.all([requireLogin(), requireLogin()]);
  assert.equal(login.refreshCalls(), 1);
  assert.equal(first.credential.value, "synthetic-next-1");
  assert.equal(second.credential.value, "synthetic-next-1");
  await assert.rejects(readFile(join(dirname(authConfigPath()), "refresh.lock")), /ENOENT/);
});

test("a refreshed login the credential store refuses is kept in memory, so the rotated-away token is never sent again", async (t) => {
  const sent: string[] = [];
  let calls = 0;
  const login = await withExpiredLogin(t, () => { calls += 1; return Response.json({ access_token: `synthetic-next-${calls}`, refresh_token: `synthetic-refresh-${calls + 1}`, token_type: "bearer", expires_in: 3600 }); });
  const originalSet = basicCredentialStore.setPassword.bind(basicCredentialStore);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, options?: RequestInit) => {
    const body = new URLSearchParams(String(options?.body));
    if (body.get("grant_type") === "refresh_token") sent.push(body.get("refresh_token")!);
    return originalFetch(url, options);
  }) as typeof fetch;
  basicCredentialStore.setPassword = async () => { throw new Error("store is read-only"); };
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  t.after(() => { basicCredentialStore.setPassword = originalSet; process.stderr.write = stderr; globalThis.fetch = originalFetch; });
  const { refreshLoginCredential } = await import("./auth.js");
  assert.equal((await requireLogin()).credential.value, "synthetic-next-1");
  // The store still holds the first refresh token; a forced refresh must send the rotated one.
  await refreshLoginCredential();
  assert.equal(login.refreshCalls(), 2);
  assert.deepEqual(sent, ["synthetic-refresh", "synthetic-refresh-2"]);
});

test("a login another process refreshes while this one waits on the lock is reused, not refreshed again", async (t) => {
  const login = await withExpiredLogin(t, () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  const lock = join(dirname(authConfigPath()), "refresh.lock");
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, "other-process");
  const waiting = requireLogin();
  await new Promise((resolve) => setTimeout(resolve, 250));
  // The other process finished: it saved rotated tokens, then released the lock.
  const stored = JSON.parse((await basicCredentialStore.getPassword("frely-cli-basic-v1", "https://test.invalid"))!);
  await basicCredentialStore.setPassword("frely-cli-basic-v1", "https://test.invalid", JSON.stringify({ ...stored, accessToken: "from-other-process", refreshToken: "rotated-by-other", expiresAt: Date.now() + 3_600_000 }));
  await rm(lock);
  assert.equal((await waiting).credential.value, "from-other-process");
  assert.equal(login.refreshCalls(), 0);
});

test("a refresh that cannot get the lock fails as temporary and never refreshes without it", async (t) => {
  const login = await withExpiredLogin(t, () => Response.json({ access_token: "must-not-happen", refresh_token: "x", token_type: "bearer", expires_in: 3600 }));
  const lock = join(dirname(authConfigPath()), "refresh.lock");
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, "other-process");
  const wait = refreshLockTiming.waitMs;
  refreshLockTiming.waitMs = 300;
  t.after(async () => { refreshLockTiming.waitMs = wait; await rm(lock, { force: true }); });
  await assert.rejects(requireLogin(), (error: Error) => error.message === LOGIN_REFRESH_UNAVAILABLE);
  assert.equal(login.refreshCalls(), 0);
  // The other process's lock is left alone.
  assert.equal(await readFile(lock, "utf8"), "other-process");
});

test("an email sign-in that names an install sends it when the code is sent and again when it is entered", async (t) => {
  const { initEmailDeviceLogin, completeEmailDeviceLogin } = await import("./auth.js");
  const restore = useMemoryCredentialStore();
  const oldFetch = globalThis.fetch;
  const bodies: Record<string, Record<string, unknown>> = {};
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/auth/device/code")) return Response.json({ device_code: "dev", user_code: "ABCDEFGH", verification_uri: "https://frely.cloud/device", verification_uri_complete: "https://frely.cloud/device?g=ABCDEFGH", expires_in: 600, interval: 5 });
    bodies[new URL(url).pathname] = JSON.parse(String(init?.body));
    return url.endsWith("/email/start") ? Response.json({ state: "code_sent", email: "t***@x.test", challengeId: "c1", reference: "K7" }) : Response.json({ state: "signed_in", user: { id: "u1", email: "t@x.test" } });
  }) as typeof fetch;
  t.after(() => { restore(); globalThis.fetch = oldFetch; });
  const install = { name: "frely/gpt800", gift: `fsl_${"a".repeat(32)}` };
  const challenge = await initEmailDeviceLogin("https://frely.cloud", "t@x.test", undefined, install);
  assert.deepEqual(challenge.install, install);
  assert.deepEqual(bodies["/api/auth/device/email/start"]?.install, install);
  await completeEmailDeviceLogin("https://frely.cloud", challenge, "123456");
  assert.deepEqual(bodies["/api/auth/device/email/verify"]?.install, install);
  const plain = await initEmailDeviceLogin("https://frely.cloud", "t@x.test");
  assert.equal("install" in plain, false);
  assert.equal("install" in (bodies["/api/auth/device/email/start"] ?? {}), false);
});

test("an install sign-in resumes a live challenge without a second email, and finishes once the device code is approved by the link", async (t) => {
  const { startOrResumeEmailLogin, waitEmailDeviceLogin, readPendingEmailChallenge } = await import("./auth.js");
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-email-wait-"));
  const restore = useMemoryCredentialStore();
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  process.env.XDG_CONFIG_HOME = directory; process.env.XDG_RUNTIME_DIR = directory;
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  let mails = 0; let approved = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/auth/device/code") return Response.json({ device_code: "dev", user_code: "ABCDEFGH", verification_uri: "https://test.invalid/device", verification_uri_complete: "https://test.invalid/device?g=ABCDEFGH", expires_in: 900, interval: 1 });
    if (path === "/api/auth/device/email/start") { mails++; return Response.json({ state: "code_sent", email: "t***@x.test", challengeId: "c1" }); }
    if (path === "/api/auth/oauth2/token") return approved ? Response.json({ access_token: "tok", token_type: "bearer", expires_in: 3600 }) : Response.json({ error: "authorization_pending" }, { status: 400 });
    if (path === "/api/auth/me") return Response.json({ user: { id: "u1", email: "t@x.test" } });
    throw new Error(`Unexpected ${path}`);
  }) as typeof fetch;
  const install = { name: "frely/gpt800" };
  const first = await startOrResumeEmailLogin("https://test.invalid", "T@x.test", undefined, install);
  assert.equal(first.resumed, false);
  assert.equal((await startOrResumeEmailLogin("https://test.invalid", "t@x.test", undefined, install)).resumed, true);
  assert.equal(mails, 1);
  // Another address or install is a different sign-in and sends its own mail (the local send brake is cleared here).
  await rm(join(directory, "frely", "email-send-log.json"), { force: true });
  assert.equal((await startOrResumeEmailLogin("https://test.invalid", "other@x.test", undefined, install)).resumed, false);
  assert.equal(mails, 2);
  approved = true;
  const { user } = await waitEmailDeviceLogin("https://test.invalid", (await readPendingEmailChallenge("https://test.invalid"))!);
  assert.equal(user.email, "t@x.test");
  assert.equal(await readPendingEmailChallenge("https://test.invalid"), null);
});

test("waiting for an email sign-in whose time ran out says to run the command again", async () => {
  const { waitEmailDeviceLogin, EmailLoginTimeout } = await import("./auth.js");
  await assert.rejects(waitEmailDeviceLogin("https://test.invalid", { challengeId: "c", userCode: "U", deviceCode: "d", email: "t***@x.test", expiresIn: 600, savedAt: Date.now() - 700_000 }), EmailLoginTimeout);
});

test("code mails are throttled locally and need a plain address", async () => {
  const { takeEmailSendSlot, assertPlainEmail, EMAIL_SEND_MAX_PER_HOUR } = await import("./auth.js");
  const dir = await mkdtemp(join(tmpdir(), "frely-throttle-"));
  const saved = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = dir;
  try {
    const start = Date.now();
    await takeEmailSendSlot(start);
    await assert.rejects(takeEmailSendSlot(start + 1000), /just sent/u);
    for (let i = 1; i < EMAIL_SEND_MAX_PER_HOUR; i += 1) await takeEmailSendSlot(start + i * 61_000);
    await assert.rejects(takeEmailSendSlot(start + EMAIL_SEND_MAX_PER_HOUR * 61_000), /Too many/u);
    await takeEmailSendSlot(start + 3_700_000 + 61_000);
    assert.doesNotThrow(() => assertPlainEmail("a.b+c@x.example"));
    for (const bad of ["a@b", "a@b.c,d@e.f", "a b@c.d", "<a@b.c>"]) assert.throws(() => assertPlainEmail(bad));
  } finally {
    if (saved === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved;
  }
});

test("the emailed code can ask for device MCP in the same step and returns the preapproval", async (t) => {
  const { completeEmailDeviceLogin } = await import("./auth.js");
  const oldFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = oldFetch; });
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ state: "signed_in", user: { id: "u1", email: "t@x.test" }, mcpPreapproval: "pre.token" });
  }) as typeof fetch;
  const challenge = { challengeId: "c1", userCode: "ABCDEFGH", deviceCode: "dev", email: "t***@x.test", expiresIn: 600 };
  const mcp = { keyThumbprint: "thumb", workspace: "/home/u/Frely", days: 90 };
  const withMcp = await completeEmailDeviceLogin("https://test.invalid", challenge, "123456", mcp);
  assert.equal(withMcp.mcpPreapproval, "pre.token");
  assert.deepEqual(bodies[0]!.mcp, mcp);
  await completeEmailDeviceLogin("https://test.invalid", challenge, "123456");
  assert.equal("mcp" in bodies[1]!, false);
});

test("a login refused because every endpoint slot is taken says so instead of a bare denial", async (t) => {
  const { pollDeviceToken } = await import("./auth.js");
  const oldFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = oldFetch; });
  const message = "Endpoint limit reached (10 of 10 used: 6 computers, 0 with computer use, 0 browsers, 4 controllers). Disconnect or revoke one in the Frely web console.";
  globalThis.fetch = async () => Response.json({ error: "access_denied", error_description: message }, { status: 403 });
  await assert.rejects(pollDeviceToken("https://frely.cloud", { device_code: "d", user_code: "U", verification_uri: "https://frely.cloud/device", verification_uri_complete: "https://frely.cloud/device?g=U", expires_in: 60, interval: 1 }),
    (error: Error) => error.message.startsWith("Endpoint limit reached (10 of 10") && error.message.endsWith("Then run `frely login` again."));
  globalThis.fetch = async () => Response.json({ error: "access_denied" }, { status: 400 });
  await assert.rejects(pollDeviceToken("https://frely.cloud", { device_code: "d", user_code: "U", verification_uri: "https://frely.cloud/device", verification_uri_complete: "https://frely.cloud/device?g=U", expires_in: 60, interval: 1 }), /authorization was denied/u);
});

test("a refused login shows the reason Frely sent", async (t) => {
  const { pollDeviceToken } = await import("./auth.js");
  const oldFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = oldFetch; });
  globalThis.fetch = async () => Response.json({ error: "access_denied", error_description: "This account is frozen." }, { status: 403 });
  await assert.rejects(pollDeviceToken("https://frely.cloud", { device_code: "d", user_code: "U", verification_uri: "https://frely.cloud/device", verification_uri_complete: "https://frely.cloud/device?g=U", expires_in: 60, interval: 1 }), /was denied: This account is frozen\./u);
});


test("a private relay's discovery document is read at login, kept with the login and used for its addresses", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-discovery-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER, FRELY_RELAY_URL: process.env.FRELY_RELAY_URL, FRELY_MCP_URL: process.env.FRELY_MCP_URL };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  delete process.env.FRELY_RELAY_URL; delete process.env.FRELY_MCP_URL;
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  const relay = "https://discovery-login.example";
  let discoveryCalls = 0;
  const resources: string[] = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/.well-known/frely") { discoveryCalls++; return Response.json({ gatewayBaseUrl: "https://gw.discovery-login.example", mcpBaseUrl: "https://mcp.discovery-login.example/mcp", approvalOrigin: "https://approve.discovery-login.example", passkeyRpId: "discovery-login.example", future: 1 }); }
    if (path === "/api/auth/device/code") { resources.push(...new URLSearchParams(String(options?.body)).getAll("resource")); return Response.json({ device_code: "c", user_code: "SYNTH", verification_uri: `${relay}/device`, verification_uri_complete: `${relay}/device?g=SYNTH`, expires_in: 300, interval: 1 }); }
    if (path === "/api/auth/oauth2/token") return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600 });
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  await login(relay);
  assert.deepEqual(resources, [`${relay}/api`, `${relay}/mcp`, "https://mcp.discovery-login.example/mcp"]);
  const saved = JSON.parse(await readFile(authConfigPath(), "utf8"));
  assert.deepEqual(saved.instance.discovery, { gatewayBaseUrl: "https://gw.discovery-login.example", mcpBaseUrl: "https://mcp.discovery-login.example/mcp", approvalOrigin: "https://approve.discovery-login.example", passkeyRpId: "discovery-login.example" });
  const callsAtLogin = discoveryCalls;
  const { config } = await requireLogin();
  assert.equal(config.instance.gatewayUrl, "https://gw.discovery-login.example");
  assert.equal(config.instance.rpId, "discovery-login.example");
  assert.equal(frelyMcpUrl(config.instance, {}), "https://mcp.discovery-login.example/mcp");
  assert.equal(frelyMcpUrl(config.instance, { FRELY_MCP_URL: "https://override.example/mcp" }), "https://override.example/mcp");
  assert.equal((await currentInstance()).approvalOrigin, "https://approve.discovery-login.example");
  assert.equal(discoveryCalls, callsAtLogin, "the stored document is used, the relay is not asked again");
});

test("a private relay that publishes no discovery document keeps working with its own addresses", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-nodiscovery-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER, FRELY_RELAY_URL: process.env.FRELY_RELAY_URL, FRELY_MCP_URL: process.env.FRELY_MCP_URL };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  process.env.FRELY_NO_BROWSER = "1";
  delete process.env.FRELY_RELAY_URL; delete process.env.FRELY_MCP_URL;
  t.after(async () => {
    restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  const relay = "https://no-discovery.example";
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/.well-known/frely") return new Response("not found", { status: 404 });
    if (path === "/api/auth/device/code") return Response.json({ device_code: "c", user_code: "SYNTH", verification_uri: `${relay}/device`, verification_uri_complete: `${relay}/device?g=SYNTH`, expires_in: 300, interval: 1 });
    if (path === "/api/auth/oauth2/token") return Response.json({ access_token: "synthetic-basic", refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600 });
    if (path === "/api/auth/me") return Response.json({ user: { id: "user_test", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  await login(relay);
  assert.equal(JSON.parse(await readFile(authConfigPath(), "utf8")).instance, undefined);
  const { config } = await requireLogin();
  assert.equal(config.instance.mcpUrl, `${relay}/mcp/devices`);
  assert.equal(config.instance.gatewayUrl, relay);
  assert.equal(config.instance.approvalOrigin, relay);
});

test("the hosted relay is never asked for a discovery document", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-cli-hosted-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_RELAY_URL: process.env.FRELY_RELAY_URL };
  process.env.XDG_CONFIG_HOME = directory;
  delete process.env.FRELY_RELAY_URL;
  t.after(async () => {
    globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(directory, { recursive: true, force: true });
  });
  globalThis.fetch = async () => { throw new Error("no network expected"); };
  const instance = await currentInstance();
  assert.equal(instance.gatewayUrl, "https://api.frely.cloud");
  assert.equal(frelyMcpUrl(instance, {}), "https://mcp.frely.cloud/mcp");
});
