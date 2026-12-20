import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LocalModelsHub } from "../provider/local-models.js";
import { ShareApprovalError, type ShareControl, type ShareCreateInput } from "./control.js";
import type { ShareGrant } from "./frpc-config.js";
import { reservePendingPageShare, savePageShare } from "./page-state.js";
import { createPortShareHub } from "./port-share.js";
import type { ServiceControl } from "./service-control.js";
import { listLocalServices, saveLocalService } from "./service-state.js";

const signal = new AbortController().signal;

function grantFor(n: number, folder = false): ShareGrant {
  const id = `frps_${n.toString(16).padStart(24, "0")}`;
  const subdomain = `s${n.toString(16).padStart(14, "0")}`;
  return {
    id, url: `https://${subdomain}.share.example.test/`, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    node: "n", bandwidthBytesPerSecond: 1048576, remainingBytes: 5 * 1048576,
    ...(folder ? { folder: { code: "AbC123xYz9", url: "https://frely.cloud/f/AbC123xYz9", visibility: "team" } } : { share: { visibility: "team" } }),
    frpc: { serverAddr: "frps.example.com", serverPort: 7000, user: id, token: `frs_${"T".repeat(43)}`, proxyName: "share", subdomain },
  };
}

type Mode = "approve" | "deny" | "expire" | "direct" | "hold" | "fail";

class FakeShareControl implements ShareControl {
  created: ShareCreateInput[] = [];
  revoked: string[] = [];
  gates: Array<() => void> = [];
  mode: Mode = "approve";
  private counter = 0;
  async create(input: ShareCreateInput): Promise<ShareGrant> {
    this.created.push(input);
    const n = ++this.counter;
    if (this.mode === "direct") return grantFor(n, input.folderPath !== undefined);
    if (this.mode === "fail") throw new Error("Frely could not open the share (quota).");
    await input.onApproval?.({
      approvalUrl: "https://frely.cloud/device?g=CDEFGHJK", approvalCode: "CDEFGHJK",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    if (this.mode === "hold") await new Promise<void>((done) => { this.gates.push(done); });
    if (this.mode === "deny") throw new ShareApprovalError("denied", "The share was not approved (denied).");
    if (this.mode === "expire") throw new ShareApprovalError("expired", "The share approval expired before the owner approved it. The share was not created.");
    return grantFor(n, input.folderPath !== undefined);
  }
  async heartbeat() { return { active: true, remainingBytes: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() }; }
  async revoke(id: string) { this.revoked.push(id); }
}

interface Fixture {
  hub: ReturnType<typeof createPortShareHub>;
  share: FakeShareControl;
  workspace: string;
  setListening: (value: boolean) => void;
}

async function withAgent<T>(body: (f: Fixture) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "frely-agent-share-"));
  const workspace = await mkdtemp(join(tmpdir(), "frely-agent-workspace-"));
  await mkdir(join(workspace, "docs"));
  await writeFile(join(workspace, "docs", "a.txt"), "hello");
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    const share = new FakeShareControl();
    const models: LocalModelsHub = {
      async list(url) { return { servers: [{ url, models: ["m"] }], shared: [] }; },
      async share(input) { return { providerId: "prv_x", ...input }; },
    };
    const control: ServiceControl = {
      async register(input) { return { id: `svcs_${"ab".repeat(12)}`, deviceId: "dev", type: input.type, label: input.label, createdAt: "" }; },
      async list() { return []; }, async remove() { return undefined; },
      async session() { throw new Error("unused"); }, async heartbeat() { throw new Error("unused"); }, async revoke() { return undefined; },
    };
    let listening = true;
    const hub = createPortShareHub({
      models, control: async () => control, shareControl: async () => share,
      probe: async () => listening, probePort: async () => listening,
      workspaceRoot: workspace, approvalWaitMs: 2000,
      providers: async () => [{
        providerId: `prv_${"d".repeat(24)}`, name: "Local: m", driver: "openai-compatible" as const,
        baseUrl: "http://127.0.0.1:1234/v1", providerBaseUrl: "https://app.frely.cloud/local-provider/v1",
        models: ["m"], createdAt: new Date().toISOString(), origin: "owner" as const,
      }],
      configureUrl: async (id) => `https://frely.cloud/user/create/providers?provider=${id}`,
    });
    return await body({ hub, share, workspace, setListening: (value) => { listening = value; } });
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
}

type Row = Record<string, unknown>;
async function listRows(f: Fixture, type?: string): Promise<Row[]> {
  const result = await f.hub.handle({ action: "list", ...(type ? { type } : {}) }, undefined, signal) as { shares: Row[] };
  return result.shares;
}
async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 25) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("agent http share: probe, pending_approval with the link, dedup, active in list, stop revokes", () => withAgent(async (f) => {
  assert.deepEqual(await f.hub.handle({ action: "probe", type: "http", port: 3000 }, undefined, signal),
    { type: "http", target: "127.0.0.1:3000", port: 3000, reachable: true });
  f.share.mode = "hold";
  const pending = await f.hub.handle({ action: "share", type: "http", port: 3000, label: "preview", visibility: "team", ttlHours: 2 }, undefined, signal) as Row;
  assert.equal(pending.status, "pending_approval");
  assert.equal(pending.approvalUrl, "https://frely.cloud/device?g=CDEFGHJK");
  assert.equal(pending.approvalCode, "CDEFGHJK");
  assert.equal(pending.target, "127.0.0.1:3000");
  assert.equal(pending.origin, "agent");
  // The approval label is built by the daemon around the exact target; the agent label is only a suffix.
  assert.equal(f.share.created.length, 1);
  assert.equal(f.share.created[0]!.label, "127.0.0.1:3000 — preview");
  assert.equal(f.share.created[0]!.visibility, "team");
  assert.equal(f.share.created[0]!.ttlSeconds, 7200);
  // Same target and parameters: the existing pending share, no second approval.
  const again = await f.hub.handle({ action: "share", type: "http", port: 3000, label: "preview", visibility: "team", ttlHours: 2 }, undefined, signal) as Row;
  assert.equal(again.id, pending.id);
  assert.equal(f.share.created.length, 1);
  let rows = await listRows(f, "http");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "inactive");
  assert.equal(rows[0]!.reason, "pending_approval");
  assert.ok(!JSON.stringify(rows).includes("frs_"), "list never carries the frps token");
  // The owner approves: the daemon lands the grant and the share is active.
  await waitFor(async () => f.share.gates.length === 1, "the approval wait to start");
  f.share.gates.shift()!();
  await waitFor(async () => (await listRows(f, "http"))[0]?.status === "active", "the share to become active");
  rows = await listRows(f, "http");
  assert.equal(rows[0]!.url, "https://s00000000000001.share.example.test/");
  assert.equal(rows[0]!.visibility, "team");
  assert.ok(!JSON.stringify(rows).includes("frs_"));
  // Dedup against the active share too.
  const activeAgain = await f.hub.handle({ action: "share", type: "http", port: 3000, label: "preview", visibility: "team", ttlHours: 2 }, undefined, signal) as Row;
  assert.equal(activeAgain.id, rows[0]!.id);
  assert.equal(f.share.created.length, 1);
  // Stop revokes and removes it.
  const stopped = await f.hub.handle({ action: "stop", id: rows[0]!.id }, undefined, signal) as Row;
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(f.share.revoked, [rows[0]!.id]);
  assert.equal((await listRows(f, "http")).length, 0);
}));

test("agent http share with nothing listening, bad parameters, or a direct grant", () => withAgent(async (f) => {
  f.setListening(false);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3000 }, undefined, signal), /Nothing is listening on 127\.0\.0\.1:3000/u);
  assert.equal(f.share.created.length, 0, "no approval is asked for a dead port");
  assert.equal((await listRows(f, "http")).length, 0);
  f.setListening(true);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3000, ttlHours: 25 }, undefined, signal), /ttlHours/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3000, visibility: "everyone" }, undefined, signal), /visibility must be/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 0 }, undefined, signal), /port must be/u);
  await assert.rejects(f.hub.handle({ action: "list", port: 3000 }, undefined, signal), /port is not used for list/u);
  await assert.rejects(f.hub.handle({ action: "stop" }, undefined, signal), /id is required/u);
  f.share.mode = "direct";
  const active = await f.hub.handle({ action: "share", type: "http", port: 3000 }, undefined, signal) as Row;
  assert.equal(active.status, "active");
  assert.equal(active.visibility, "team"); // as the grant reports it
  assert.equal(f.share.created[0]!.label, "127.0.0.1:3000");
  assert.equal(f.share.created[0]!.ttlSeconds, 8 * 3600);
}));

test("denied and expired approvals are visible in list and do not block a new share", () => withAgent(async (f) => {
  f.share.mode = "deny";
  const denied = await f.hub.handle({ action: "share", type: "http", port: 3000 }, undefined, signal) as Row;
  assert.equal(denied.status, "pending_approval", "the link is returned at once; the outcome is read from list");
  await waitFor(async () => (await listRows(f, "http")).some((row) => row.id === denied.id && row.status === "inactive" && row.reason === "denied"), "the denial to be recorded in list");
  f.share.mode = "expire";
  const expiring = await f.hub.handle({ action: "share", type: "http", port: 3000 }, undefined, signal) as Row;
  assert.equal(expiring.status, "pending_approval", "the link is returned at once; the outcome is read from list");
  await waitFor(async () => (await listRows(f, "http")).some((row) => row.id === expiring.id && row.status === "inactive" && row.reason === "expired"), "the expiry to be recorded in list");
  const rows = await listRows(f, "http");
  assert.deepEqual(rows.map((row) => row.reason).sort(), ["denied", "expired"]);
  assert.ok(rows.every((row) => row.status === "inactive"));
  f.share.mode = "direct";
  const active = await f.hub.handle({ action: "share", type: "http", port: 3000 }, undefined, signal) as Row;
  assert.equal(active.status, "active");
}));

test("pending limit, and stopping a pending share revokes the grant that lands later", () => withAgent(async (f) => {
  f.share.mode = "hold";
  const pendings: Row[] = [];
  for (let port = 3100; port < 3108; port++) {
    pendings.push(await f.hub.handle({ action: "share", type: "http", port }, undefined, signal) as Row);
  }
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3200 }, undefined, signal), /Too many shares are already waiting/u);
  await waitFor(async () => f.share.gates.length === 8, "all approval waits to start");
  const stopped = await f.hub.handle({ action: "stop", id: pendings[0]!.id }, undefined, signal) as Row;
  assert.equal(stopped.status, "cancelled");
  assert.ok(!(await listRows(f, "http")).some((row) => row.id === pendings[0]!.id), "a cancelled pending share leaves the list");
  // The owner approves the stopped one anyway: its grant is revoked and nothing goes live.
  f.share.gates.shift()!();
  await waitFor(async () => f.share.revoked.length === 1, "the late grant to be revoked");
  assert.ok(!(await listRows(f, "http")).some((row) => row.status === "active"));
  // Let the rest land so nothing writes after the fixture's state directory is gone.
  for (const gate of f.share.gates.splice(0)) gate();
  await waitFor(async () => (await listRows(f, "http")).filter((row) => row.status === "active").length === 7, "the remaining shares to activate");
}));

test("a pending share persisted before a restart resumes from its approval code", () => withAgent(async (f) => {
  const now = new Date().toISOString();
  await reservePendingPageShare({
    id: `pend_${"a".repeat(24)}`, kind: "http", port: 3000, origin: "agent", visibility: "self", ttlHours: 8,
    dedupKey: JSON.stringify(["http", 3000, "self", 8, false, ""]), status: "pending_approval",
    approvalCode: "CDEFGHJK", approvalUrl: "https://frely.cloud/device?g=CDEFGHJK",
    createdAt: now, updatedAt: now,
  });
  await f.hub.resumePending(signal);
  assert.equal(f.share.created.length, 1);
  assert.equal(f.share.created[0]!.approvalCode, "CDEFGHJK");
  assert.equal(f.share.created[0]!.label, "127.0.0.1:3000");
  const rows = await listRows(f, "http");
  assert.deepEqual(rows.map((row) => [row.status, row.origin]), [["active", "agent"]]);
}));

test("agent folder share: workspace-relative only, approval shows the absolute path", () => withAgent(async (f) => {
  const docs = await realpath(join(f.workspace, "docs"));
  assert.deepEqual(await f.hub.handle({ action: "probe", type: "folder", path: "docs" }, undefined, signal),
    { type: "folder", target: docs, path: docs, reachable: true });
  const root = await f.hub.handle({ action: "probe", type: "folder", path: "." }, undefined, signal) as Row;
  assert.equal(root.target, await realpath(f.workspace));
  await assert.rejects(f.hub.handle({ action: "probe", type: "folder", path: "../outside" }, undefined, signal), /outside the workspace/u);
  await assert.rejects(f.hub.handle({ action: "probe", type: "folder", path: "/etc" }, undefined, signal), /relative to the workspace/u);
  await assert.rejects(f.hub.handle({ action: "probe", type: "folder", path: "docs/a.txt" }, undefined, signal), /not a folder/u);
  await mkdir(join(f.workspace, ".hidden"));
  await assert.rejects(f.hub.handle({ action: "probe", type: "folder", path: ".hidden" }, undefined, signal), /Hidden folders/u);
  const outside = await mkdtemp(join(tmpdir(), "frely-agent-outside-"));
  try {
    await symlink(outside, join(f.workspace, "escape"));
    await assert.rejects(f.hub.handle({ action: "share", type: "folder", path: "escape" }, undefined, signal), /outside the workspace/u);
    assert.equal(f.share.created.length, 0, "no approval is asked for an escaping folder");
  } finally { await rm(outside, { recursive: true, force: true }); }
  await assert.rejects(f.hub.handle({ action: "share", type: "folder", path: "docs", ttlHours: 8, ttlDays: 3 }, undefined, signal), /either ttlHours/u);
  await assert.rejects(f.hub.handle({ action: "share", type: "folder", path: "docs", ttlDays: 31 }, undefined, signal), /ttlDays/u);
  f.share.mode = "hold";
  const pending = await f.hub.handle({ action: "share", type: "folder", path: "docs", label: "Docs", visibility: "team", ttlDays: 3 }, undefined, signal) as Row;
  assert.equal(pending.status, "pending_approval");
  assert.equal(pending.target, docs);
  assert.equal(f.share.created[0]!.folderPath, docs);
  assert.equal(f.share.created[0]!.folderLabel, "Docs");
  assert.equal(f.share.created[0]!.folderVisibility, "team");
  assert.equal(f.share.created[0]!.folderDays, 3);
  await waitFor(async () => f.share.gates.length === 1, "the approval wait to start");
  f.share.gates.shift()!();
  await waitFor(async () => (await listRows(f, "folder"))[0]?.status === "active", "the folder share to activate");
  const rows = await listRows(f, "folder");
  assert.equal(rows[0]!.url, "https://frely.cloud/f/AbC123xYz9");
  assert.equal(rows[0]!.origin, "agent");
}));

test("list aggregates every type with origins and no secrets; stop routes per type and origin", () => withAgent(async (f) => {
  await saveLocalService({
    serviceShareId: `svcs_${"cd".repeat(12)}`, type: "mcp", label: "docs-mcp", port: 8123,
    createdAt: new Date().toISOString(), background: true, origin: "owner",
  });
  const cliGrant = grantFor(9);
  await savePageShare({ port: 4000, rewriteHost: false, grant: cliGrant, kind: "http", label: "cli-preview", origin: "cli", visibility: "self" });
  const rows = await listRows(f);
  assert.deepEqual(rows.map((row) => [row.type, row.origin, row.status]).sort(), [
    ["http", "cli", "active"], ["mcp", "owner", "active"], ["model", "owner", "active"],
  ]);
  assert.ok(!JSON.stringify(rows).includes("frs_"), "list never carries the frps token");
  assert.ok(!JSON.stringify(rows).includes("frpc"), "list never carries grant internals");
  // An agent may stop shares of any origin.
  const stoppedHttp = await f.hub.handle({ action: "stop", id: cliGrant.id }, undefined, signal) as Row;
  assert.deepEqual([stoppedHttp.status, stoppedHttp.origin], ["stopped", "cli"]);
  assert.deepEqual(f.share.revoked, [cliGrant.id]);
  const stoppedMcp = await f.hub.handle({ action: "stop", id: `svcs_${"cd".repeat(12)}` }, undefined, signal) as Row;
  assert.equal(stoppedMcp.status, "stopped");
  const services = await listLocalServices();
  assert.deepEqual(services.map((service) => [service.label, service.background]), [["docs-mcp", false]], "registration is kept");
  const modelId = `prv_${"d".repeat(24)}`;
  const stoppedModel = await f.hub.handle({ action: "stop", id: modelId }, undefined, signal) as Row;
  assert.equal(stoppedModel.status, "not_stopped");
  assert.equal(stoppedModel.configureUrl, `https://frely.cloud/user/create/providers?provider=${modelId}`);
  assert.ok((await listRows(f, "model")).length === 1, "the Provider is not deleted");
  await assert.rejects(f.hub.handle({ action: "stop", id: "nope" }, undefined, signal), /No share/u);
  await assert.rejects(f.hub.handle({ action: "stop", id: modelId, type: "http" }, undefined, signal), /is a model share, not http/u);
}));

test("agent http share with ttlHours=1 asks Frely for ttlSeconds=3600 and lists the grant expiry", () => withAgent(async (f) => {
  f.share.mode = "direct";
  const active = await f.hub.handle({ action: "share", type: "http", port: 3000, ttlHours: 1 }, undefined, signal) as Row;
  assert.equal(active.status, "active");
  assert.equal(f.share.created.length, 1);
  assert.equal(f.share.created[0]!.ttlSeconds, 3600);
  const rows = await listRows(f, "http");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, active.id);
  assert.equal(rows[0]!.expiresAt, active.expiresAt);
  const lifetimeMs = Date.parse(rows[0]!.expiresAt as string) - Date.now();
  assert.ok(lifetimeMs > 3_500_000 && lifetimeMs <= 3_600_000, `the listed expiry is the one-hour grant expiry, got ${lifetimeMs}ms`);
  // Stopping by the active frps_ id works and revokes it.
  const stopped = await f.hub.handle({ action: "stop", id: rows[0]!.id }, undefined, signal) as Row;
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(f.share.revoked, [rows[0]!.id]);
  assert.equal((await listRows(f, "http")).length, 0);
}));
