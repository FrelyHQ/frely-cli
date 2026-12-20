import assert from "node:assert/strict";
import test from "node:test";
import { createShareViaApproval, isShareInactive, ShareApprovalError } from "./control.js";

const grant = {
  id: "frps_" + "ab".repeat(12), url: "https://s" + "0a".repeat(7) + ".share.example.test/?t=abc", expiresAt: new Date(Date.now() + 3600_000).toISOString(), node: "dmit-la",
  bandwidthBytesPerSecond: 1048576, remainingBytes: 100 * 1048576,
  frpc: { serverAddr: "203.0.113.7", serverPort: 7000, user: "frps_" + "ab".repeat(12), token: "frs_" + "T".repeat(43), proxyName: "share", subdomain: "s" + "0a".repeat(7) },
};
const failure = (error: object) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] });
const needsApproval = failure({ code: "confirmation_required", approvalCode: "CDEFGHJK", url: "https://frely.cloud/device?g=CDEFGHJK", expiresAt: new Date(Date.now() + 60_000).toISOString(), summary: "Open a public link" });

test("the first call asks for the owner's approval, the share is created once after it, with the same approval code", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const controller = {
    async call(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return (args.arguments as Record<string, unknown>).approvalCode === undefined ? needsApproval : { structuredContent: grant, content: [] };
    },
  };
  const written: string[] = [];
  const result = await createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600 }, (text) => { written.push(text); });
  assert.equal((result as { id: string }).id, grant.id);
  assert.deepEqual(calls.map((call) => call.name), ["frely_api_call", "permission_status", "frely_api_call"]);
  assert.deepEqual(calls[0]!.args, { tool: "shares.create", arguments: { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600 } });
  assert.deepEqual(calls[2]!.args, { tool: "shares.create", arguments: { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600, approvalCode: "CDEFGHJK" } });
  assert.match(written.join(""), /https:\/\/frely\.cloud\/device\?g=CDEFGHJK/u);
});

test("a denied approval creates nothing", async () => {
  let created = 0;
  const controller = {
    async call(name: string) {
      if (name === "permission_status") return { structuredContent: { status: "denied" }, content: [] };
      created += 1;
      return needsApproval;
    },
  };
  await assert.rejects(createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32) }, () => undefined), /not approved/u);
  assert.equal(created, 1);
});

test("label is passed through and onApproval hears the link before the wait", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const controller = {
    async call(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return (args.arguments as Record<string, unknown>).approvalCode === undefined ? needsApproval : { structuredContent: grant, content: [] };
    },
  };
  const approvals: unknown[] = [];
  const result = await createShareViaApproval(controller, {
    deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600, label: "127.0.0.1:3000 — preview", visibility: "team",
    onApproval: (info) => { approvals.push(info); },
  }, () => undefined);
  assert.equal((result as { id: string }).id, grant.id);
  assert.deepEqual(calls[0]!.args, { tool: "shares.create", arguments: { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600, label: "127.0.0.1:3000 — preview", visibility: "team" } });
  assert.equal(approvals.length, 1);
  const info = approvals[0] as { approvalUrl: string; approvalCode: string };
  assert.equal(info.approvalUrl, "https://frely.cloud/device?g=CDEFGHJK");
  assert.equal(info.approvalCode, "CDEFGHJK");
});

test("a resumed approval code waits first, then repeats shares.create with the code", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const controller = {
    async call(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return { structuredContent: grant, content: [] };
    },
  };
  const result = await createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32), label: "127.0.0.1:3000", approvalCode: "CDEFGHJK" }, () => undefined);
  assert.equal((result as { id: string }).id, grant.id);
  assert.deepEqual(calls.map((call) => call.name), ["permission_status", "frely_api_call"]);
  assert.deepEqual(calls[1]!.args, { tool: "shares.create", arguments: { deviceId: "drd_" + "a".repeat(32), label: "127.0.0.1:3000", approvalCode: "CDEFGHJK" } });
});

test("a denied or expired approval is a structured ShareApprovalError", async () => {
  for (const status of ["denied", "expired"] as const) {
    const controller = {
      async call(name: string) {
        if (name === "permission_status") return { structuredContent: { status }, content: [] };
        return needsApproval;
      },
    };
    await assert.rejects(
      createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32) }, () => undefined),
      (error: unknown) => error instanceof ShareApprovalError && error.status === status,
    );
  }
});

test("a failure Frely answers in plain text is shown, not hidden behind a generic message", async () => {
  const controller = { async call() { return { isError: true, content: [{ type: "text", text: "Unknown tool: frely_call" }] }; } };
  await assert.rejects(createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32) }, () => undefined), /Frely could not open the share: Unknown tool: frely_call/u);
});

const invalidToken = (requestId: string) => failure({ code: "invalid_token", message: "OAuth access token is invalid, expired or revoked", requestId });

test("a side token that expired during the approval wait is refreshed and the same approval code repeated once", async () => {
  const calls: Array<{ who: string; name: string; args: Record<string, unknown> }> = [];
  let reopens = 0;
  let freshClosed = 0;
  const stale = {
    async call(name: string, args: Record<string, unknown>) {
      calls.push({ who: "stale", name, args });
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      // The first call asks for approval; the repeat after the wait meets the expired side token.
      return (args.arguments as Record<string, unknown>).approvalCode === undefined ? needsApproval : invalidToken("req_stale1");
    },
  };
  const fresh = {
    async call(name: string, args: Record<string, unknown>) {
      calls.push({ who: "fresh", name, args });
      return { structuredContent: grant, content: [] };
    },
    async close() { freshClosed += 1; },
  };
  const result = await createShareViaApproval(stale, { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600 }, () => undefined, {
    reopen: async () => { reopens += 1; return fresh; },
  });
  assert.ok(!isShareInactive(result));
  assert.deepEqual(result, grant);
  assert.equal(reopens, 1);
  assert.equal(freshClosed, 1);
  assert.deepEqual(calls.map((call) => `${call.who}:${call.name}`), ["stale:frely_api_call", "stale:permission_status", "stale:frely_api_call", "fresh:frely_api_call"]);
  // The retry repeats the refused call exactly: same approval code, which the refusal never consumed.
  assert.deepEqual(calls[3]!.args, calls[2]!.args);
  assert.deepEqual(calls[3]!.args, { tool: "shares.create", arguments: { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600, approvalCode: "CDEFGHJK" } });
});

test("a resumed share whose refreshed token is still refused fails with the code and request ID", async () => {
  let reopens = 0;
  const stale = {
    async call(name: string) {
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return invalidToken("req_stale2");
    },
  };
  const fresh = { async call() { return invalidToken("req_fresh2"); }, async close() { /* closed by the caller under test */ } };
  await assert.rejects(
    createShareViaApproval(stale, { deviceId: "drd_" + "a".repeat(32), approvalCode: "CDEFGHJK" }, () => undefined, {
      reopen: async () => { reopens += 1; return fresh; },
    }),
    /invalid_token \(request req_fresh2\): OAuth access token is invalid, expired or revoked/u,
  );
  assert.equal(reopens, 1);
});

test("an approval check refused as invalid_token is retried on a refreshed login", async () => {
  let waits = 0;
  const stale = {
    async call(name: string) {
      if (name === "permission_status") { waits += 1; return invalidToken("req_wait1"); }
      return needsApproval;
    },
  };
  const fresh = {
    async call(name: string) {
      if (name === "permission_status") { waits += 1; return { structuredContent: { status: "approved" }, content: [] }; }
      return { structuredContent: grant, content: [] };
    },
    async close() { /* closed by the caller under test */ },
  };
  const result = await createShareViaApproval(stale, { deviceId: "drd_" + "a".repeat(32) }, () => undefined, { reopen: async () => fresh });
  assert.ok(!isShareInactive(result));
  assert.deepEqual(result, grant);
  assert.equal(waits, 2);
});

test("a coded failure keeps its code and request ID for the share list", async () => {
  const controller = { async call() { return failure({ code: "share_public_disabled", message: "Public shares are turned off.", requestId: "req_pub1" }); } };
  await assert.rejects(
    createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32) }, () => undefined),
    /share_public_disabled \(request req_pub1\): Public shares are turned off\./u,
  );
});

test("an approved share that hits the relay session limit comes back inactive, not as a failure", async () => {
  const controller = { async call(name: string, args: Record<string, unknown>) { if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] }; return (args.arguments as Record<string, unknown>).approvalCode === undefined ? needsApproval : { structuredContent: { status: "inactive", reason: "session_limit", limit: 2, activeSessions: 2, ttlSeconds: 28800 }, content: [] }; } };
  const result = await createShareViaApproval(controller, { deviceId: "drd_" + "a".repeat(32), ttlSeconds: 3600 }, () => undefined);
  assert.deepEqual(result, { status: "inactive", reason: "session_limit", limit: 2, activeSessions: 2, ttlSeconds: 28800 });
});

test("a two-hour approval wait refreshes the side token as often as it expires", async () => {
  let reopens = 0;
  const stale = {
    async call(name: string) {
      if (name === "permission_status") return invalidToken("req_wait_stale");
      return needsApproval;
    },
  };
  const stillStale = {
    async call(name: string) {
      if (name === "permission_status") return invalidToken("req_wait_fresh1");
      return { structuredContent: grant, content: [] };
    },
    async close() { /* closed by the caller under test */ },
  };
  const fresh = {
    async call(name: string) {
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return { structuredContent: grant, content: [] };
    },
    async close() { /* closed by the caller under test */ },
  };
  const sequence = [stillStale, fresh];
  const result = await createShareViaApproval(stale, { deviceId: "drd_" + "a".repeat(32) }, () => undefined, {
    reopen: async () => { reopens += 1; return sequence.shift()!; },
  });
  assert.deepEqual(result, grant);
  assert.equal(reopens, 2);
});
