import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpStartLogin, type McpStartLoginDeps } from "./mcp-command.js";
import { assertSystemdUserManager, ensureLinger } from "./service.js";

test("Linux service setup enables lingering and explains a missing systemd user manager", async () => {
  const calls: string[][] = [];
  const linger = (value: string) => async (file: string, args: string[]) => {
    calls.push([file, ...args]);
    if (args[0] === "enable-linger") throw new Error("not allowed");
    return { stdout: `Linger=${value}\n` };
  };
  assert.equal(await ensureLinger(linger("yes"), "alice"), null);
  assert.deepEqual(calls, [["loginctl", "enable-linger", "alice"], ["loginctl", "show-user", "alice", "-p", "Linger"]]);
  assert.match(await ensureLinger(linger("no"), "alice") ?? "", /sudo loginctl enable-linger alice/);
  await assertSystemdUserManager(async () => ({ stdout: "" }));
  await assert.rejects(assertSystemdUserManager(async () => { throw new Error("Failed to connect to bus"); }), /frely mcp serve/);
});

test("one pairing approval signs in and preapproves device MCP", async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "frely-device-mcp-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const messages: string[] = [];
  let attached: { userCode: string; mcp: { keyThumbprint: string; workspace: string; days: number } } | undefined;
  const loginDevice: McpStartLoginDeps["loginDevice"] = async (_relay, notify, options) => {
    assert.equal(options?.openBrowser, false);
    await options?.beforeNotify?.({ relayUrl: "https://test.invalid", userCode: "SYNTH-CODE", deviceCode: "synthetic-device" });
    notify?.({ verificationUri: "https://test.invalid/device?g=SYNTH-CODE", verificationPage: "https://test.invalid/device", userCode: "SYNTH-CODE" });
    return { user: { id: "user_test", email: "user@example.com" } as never, verificationUri: "", userCode: "SYNTH-CODE", sessionBound: false };
  };
  const result = await mcpStartLogin({ workspace, days: "30", notify: (message) => { messages.push(message); } }, {
    requireLogin: async () => { throw new Error("Run `frely login`"); },
    loginDevice,
    attachDeviceCodeMcp: async (_relay, userCode, mcp) => { attached = { userCode, mcp }; return true; },
    takeDeviceCodeMcpPreapproval: async (userCode) => userCode === "SYNTH-CODE" ? "synthetic-preapproval" : null,
  });
  assert.equal(attached?.userCode, "SYNTH-CODE");
  assert.deepEqual({ workspace: attached?.mcp.workspace, days: attached?.mcp.days }, { workspace, days: 30 });
  assert.equal(result.workspace, workspace);
  assert.equal(result.days, "30");
  assert.equal(result.preset?.preapproval, "synthetic-preapproval");
  assert.match(result.preset?.privateKeyPem ?? "", /PRIVATE KEY/);
  assert.match(messages.join(""), /Approving also enables device MCP for/);
  assert.match(messages.join(""), /https:\/\/test\.invalid\/device and enter the code/);
  assert.doesNotMatch(messages.join(""), /\?g=/);
});

test("when the server cannot attach the request, sign-in keeps the separate MCP approval", async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "frely-device-mcp-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const messages: string[] = [];
  const result = await mcpStartLogin({ workspace, notify: (message) => { messages.push(message); } }, {
    requireLogin: async () => { throw new Error("Run `frely login`"); },
    loginDevice: async (_relay, notify, options) => {
      await options?.beforeNotify?.({ relayUrl: "https://test.invalid", userCode: "SYNTH-CODE", deviceCode: "synthetic-device" });
      notify?.({ verificationUri: "https://test.invalid/device", verificationPage: "https://test.invalid/device", userCode: "SYNTH-CODE" });
      return { user: { id: "user_test", email: "user@example.com" } as never, verificationUri: "", userCode: "SYNTH-CODE", sessionBound: false };
    },
    attachDeviceCodeMcp: async () => false,
    takeDeviceCodeMcpPreapproval: async () => { throw new Error("must not take"); },
  });
  assert.deepEqual(result, {});
  assert.doesNotMatch(messages.join(""), /Approving also enables/);
});

test("link on proceeds on a valid device authorization when the account login cannot be renewed", async () => {
  const now = Date.now();
  const metadata = {
    version: 1, relayUrl: "https://test.invalid", mcpResource: "https://mcp.test.invalid/mcp", userId: "user_test",
    grant: { id: `mca_${"1".repeat(32)}`, deviceId: `drd_${"1".repeat(32)}`, keyThumbprint: "A".repeat(43),
      workspace: tmpdir(), days: 90, approvalDeadline: new Date(now).toISOString(),
      approvedAt: new Date(now).toISOString(), expiresAt: new Date(now + 90 * 86_400_000).toISOString(), status: "active" },
  } as never;
  for (const failure of [
    new Error("Frely login expired (reauthorization_required). Run `frely login`."),
    new Error("Frely login refresh is temporarily unavailable; retrying later."),
  ]) {
    const messages: string[] = [];
    const result = await mcpStartLogin({ notify: (message) => { messages.push(message); } }, {
      requireLogin: async () => { throw failure; },
      loginDevice: async () => { throw new Error("must not start a browser sign-in"); },
      inspectMetadata: async () => metadata,
    });
    assert.deepEqual(result, {});
    assert.match(messages.join(""), /Device MCP keeps working on its own authorization/);
    assert.match(messages.join(""), /frely login/);
  }
  // Renewing the grant still needs a working account login: the sign-in flow runs.
  let signIns = 0;
  await assert.rejects(mcpStartLogin({ days: "30", workspace: tmpdir(), notify: () => {} }, {
    requireLogin: async () => { throw new Error("Frely login expired (reauthorization_required). Run `frely login`."); },
    loginDevice: async () => { signIns += 1; throw new Error("sign-in attempted"); },
    inspectMetadata: async () => metadata,
  }), /sign-in attempted/);
  assert.equal(signIns, 1);
});
