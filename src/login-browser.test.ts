import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { loginDevice } from "./auth.js";
import { useMemoryCredentialStore } from "./test-support.js";

const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");

test("device login honors browser selection without changing account authorization", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-login-browser-"));
  const oldFetch = globalThis.fetch;
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, FRELY_NO_BROWSER: process.env.FRELY_NO_BROWSER };
  const restore = useMemoryCredentialStore();
  process.env.XDG_CONFIG_HOME = directory;
  let launches = 0;
  t.mock.method(childProcess, "spawn", () => {
    launches++;
    return Object.assign(new EventEmitter(), { unref() {} });
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports(); restore(); globalThis.fetch = oldFetch;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/auth/device/code") return Response.json({
      device_code: "synthetic-code", user_code: "SYNTH",
      verification_uri: "https://test.invalid/device",
      verification_uri_complete: "https://test.invalid/device?g=SYNTH",
      expires_in: 300, interval: 1,
    });
    if (path === "/api/auth/oauth2/token") return Response.json({ access_token: "synthetic-basic", expires_in: 3600 });
    if (path === "/api/auth/me") return Response.json({ user: { id: "synthetic-user", email: "user@example.com" } });
    throw new Error("Unexpected synthetic endpoint");
  };
  for (const scenario of [
    { options: { openBrowser: false }, env: undefined, launches: 0 },
    { options: {}, env: "1", launches: 0 },
    { options: {}, env: undefined, launches: 1 },
  ]) {
    if (scenario.env === undefined) delete process.env.FRELY_NO_BROWSER;
    else process.env.FRELY_NO_BROWSER = scenario.env;
    launches = 0;
    let notified = false;
    const result = await loginDevice("https://test.invalid", ({ verificationUri, verificationPage }) => {
      assert.equal(verificationPage, "https://test.invalid/device");
      notified = true;
      assert.equal(verificationUri, "https://test.invalid/device?g=SYNTH");
    }, scenario.options);
    assert.equal(launches, scenario.launches);
    assert.equal(notified, true);
    assert.equal(result.user.id, "synthetic-user");
  }
});

test("frely login pairs on another device, and the installer can retain a valid sign-in", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "frely-login-cli-"));
  const token = "synthetic-device-credential";
  let issued = 0;
  let polled = 0;
  let pendingClaims = 0;
  let prepared: Record<string, unknown> = {};
  const prefill = "fpc_synthetic_testing_only";
  const server = createServer(async (req, res) => {
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/device/code" && req.method === "POST") {
      issued++;
      res.end(JSON.stringify({ device_code: "private-synthetic-code", user_code: "ABCDEFGH",
        verification_uri: origin + "/device", verification_uri_complete: origin + "/device?g=ABCDEFGH", expires_in: 60, interval: 1 }));
    } else if (req.url === "/api/auth/device/install/redeem" && req.method === "POST") {
      let body = "";
      for await (const part of req) body += part;
      prepared = JSON.parse(body) as Record<string, unknown>;
      const fresh = prepared.pairingCode === prefill && pendingClaims === 0;
      if (fresh) pendingClaims++;
      res.statusCode = fresh ? 202 : 409;
      res.end(JSON.stringify({ state: fresh ? "pending" : "used" }));
    } else if (req.url === "/api/auth/oauth2/token" && req.method === "POST") {
      let body = "";
      for await (const part of req) body += part;
      if (new URLSearchParams(body).get("device_code") !== "private-synthetic-code") { res.statusCode = 400; res.end("{}"); return; }
      polled++;
      if (polled % 2 === 1) res.statusCode = 400;
      res.end(JSON.stringify(polled % 2 === 1 ? { error: "authorization_pending" } : { access_token: token, expires_in: 3600 }));
    } else if (req.url === "/api/auth/me") {
      if (req.headers.authorization !== "Bearer " + token) { res.statusCode = 401; res.end("{}"); return; }
      res.end(JSON.stringify({ user: { id: "synthetic-user", email: "user@example.com" } }));
    } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const run = promisify(childProcess.execFile);
  const invoke = (...args: string[]) => run(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "login", "--relay", origin, ...args], {
    timeout: 15_000, env: { ...process.env, HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
      XDG_CONFIG_HOME: directory, XDG_RUNTIME_DIR: directory, FRELY_NO_SERVICE: "1", FRELY_NO_BROWSER: "0", FRELY_CREDENTIAL_STORE: "encrypted-file", FRELY_CREDENTIAL_KEY: "a".repeat(64) },
  });
  const result = await invoke();
  assert.match(result.stdout, /Device code: ABCD-EFGH/u);
  assert.ok(result.stdout.includes(origin + "/device and enter the code."));
  assert.match(result.stdout, /Logged in as user@example.com/u);
  assert.doesNotMatch(result.stdout + result.stderr, /private-synthetic-code|synthetic-device-credential|\?g=/u);
  assert.equal(issued, 1);
  assert.equal(polled, 2);
  const repeat = await invoke("--if-needed");
  assert.match(repeat.stdout, /Already signed in as user@example.com/u);
  assert.equal(issued, 1);

  const invited = await invoke("--pairing-code", prefill);
  assert.match(invited.stdout, /Device code: ABCD-EFGH/u);
  assert.deepEqual(prepared, { pairingCode: prefill, userCode: "ABCDEFGH", deviceCode: "private-synthetic-code" });
  assert.equal(pendingClaims, 1);
  assert.equal(polled, 4, "registration still waits for OAuth approval");
  assert.equal(invited.stdout.includes(prefill), false);
  await assert.rejects(invoke("--pairing-code", prefill), /could not register this device/u);
  assert.equal(polled, 4, "a used pairing code cannot fall back to ordinary login");

});
