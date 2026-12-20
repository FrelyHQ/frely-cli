import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LocalModelsHub } from "../provider/local-models.js";
import { ShareApprovalError, type ShareControl, type ShareCreateInput } from "./control.js";
import type { ShareGrant } from "./frpc-config.js";
import { reservePendingPageShare, savePageShare } from "./page-state.js";
import { PORT_SHARE_META_KEY } from "./port-target.js";
import { createPortShareHub } from "./port-share.js";
import { registerServiceViaApproval, type AgentServiceRegisterControl, type AgentServiceRegisterInput } from "./service-control.js";
import type { ServiceControl } from "./service-control.js";
import { listLocalServices, saveLocalService } from "./service-state.js";

const signal = new AbortController().signal;
const proof = (action: string, type: string, url: string) => ({ [PORT_SHARE_META_KEY]: { approvalId: "psh_1", action, type, url } });
/** A proof in the relay's own shape: `{ approvalId, action, type?, url? | port? | path? | id? }`. */
const proofWith = (fields: Record<string, unknown>) => ({ [PORT_SHARE_META_KEY]: { approvalId: "psh_1", ...fields } });

function grantFor(n: number, folder = false): ShareGrant {
  const id = `frps_${n.toString(16).padStart(24, "0")}`;
  const subdomain = `s${n.toString(16).padStart(14, "0")}`;
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  return {
    id, url: `https://${subdomain}.share.example.test/`, expiresAt,
    node: "n", bandwidthBytesPerSecond: 1048576, remainingBytes: 5 * 1048576,
    ...(folder
      ? { folder: { code: "AbC123xYz9", url: "https://frely.cloud/f/AbC123xYz9", visibility: "team", expiresAt } }
      : { share: { code: "AbC123xYz9", url: "https://frely.cloud/s/AbC123xYz9", visibility: "team", expiresAt } }),
    frpc: { serverAddr: "frps.example.com", serverPort: 7000, user: id, token: `frs_${"T".repeat(43)}`, proxyName: "share", subdomain },
  };
}

/** The grant as the relay's claim path hands it to the device: the `shares.create` result, a frps session plus `share{code,url,visibility,expiresAt}` for http and folder alike. */
function relayGrantFor(n: number): Record<string, unknown> {
  const grant = grantFor(n);
  return { ...grant, share: { code: "AbC123xYz9", url: "https://frely.cloud/s/AbC123xYz9", visibility: "team", expiresAt: grant.expiresAt } };
}

type Mode = "approve" | "deny" | "expire" | "direct" | "hold" | "inactive";

class FakeShareControl implements ShareControl {
  created: ShareCreateInput[] = [];
  revoked: string[] = [];
  gates: Array<() => void> = [];
  mode: Mode = "approve";
  private counter = 0;
  async create(input: ShareCreateInput): Promise<ShareGrant | { status: "inactive"; reason: "session_limit"; limit: number; activeSessions: number; ttlSeconds: number }> {
    this.created.push(input);
    const n = ++this.counter;
    // A claimed approval: the owner already decided on the web page, so no new link is issued.
    if (input.approvalCode) {
      if (this.mode === "deny") throw new ShareApprovalError("denied", "The share was not approved (denied).");
      if (this.mode === "expire") throw new ShareApprovalError("expired", "The share approval expired before the owner approved it. The share was not created.");
      return grantFor(n, input.folderPath !== undefined);
    }
    if (this.mode === "direct") return grantFor(n, input.folderPath !== undefined);
    await input.onApproval?.({
      approvalUrl: "https://frely.cloud/device?g=CDEFGHJK", approvalCode: "CDEFGHJK",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    if (this.mode === "hold") await new Promise<void>((done) => { this.gates.push(done); });
    if (this.mode === "deny") throw new ShareApprovalError("denied", "The share was not approved (denied).");
    if (this.mode === "expire") throw new ShareApprovalError("expired", "The share approval expired before the owner approved it. The share was not created.");
    if (this.mode === "inactive") return { status: "inactive", reason: "session_limit", limit: 2, activeSessions: 2, ttlSeconds: 28800 };
    return grantFor(n, input.folderPath !== undefined);
  }
  async heartbeat() { return { active: true, remainingBytes: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() }; }
  async revoke(id: string) { this.revoked.push(id); }
}

class FakeAgentRegister implements AgentServiceRegisterControl {
  calls: AgentServiceRegisterInput[] = [];
  removed: string[] = [];
  gates: Array<() => void> = [];
  mode: Mode = "approve";
  private counter = 0;
  async register(input: AgentServiceRegisterInput) {
    this.calls.push(input);
    const n = ++this.counter;
    // The relay's record: `serviceShareId`, with the approved url echoed back once.
    const record = { id: `svcs_${n.toString(16).padStart(24, "0")}`, deviceId: "dev", type: input.type, label: input.label, url: `${input.url}/`, createdAt: new Date().toISOString() };
    if (input.approvalCode) {
      if (this.mode === "deny") throw new ShareApprovalError("denied", "The service registration was not approved (denied).");
      return record;
    }
    if (this.mode === "direct") return record;
    await input.onApproval?.({
      approvalUrl: "https://frely.cloud/device?g=JKLMNPQR", approvalCode: "JKLMNPQR",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    if (this.mode === "hold") await new Promise<void>((done) => { this.gates.push(done); });
    if (this.mode === "deny") throw new ShareApprovalError("denied", "The service registration was not approved (denied). Share it again and approve it in your browser.");
    if (this.mode === "expire") throw new ShareApprovalError("expired", "The service registration approval expired before the owner approved it. The service was not registered.");
    return record;
  }
  async remove(id: string) { this.removed.push(id); }
}

interface Fixture {
  hub: ReturnType<typeof createPortShareHub>;
  share: FakeShareControl;
  agentRegister: FakeAgentRegister;
  bearerRegisters: unknown[];
  workspace: string;
  outside: string;
  setListening: (value: boolean) => void;
}

async function withHub<T>(body: (f: Fixture) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "frely-phase2-home-"));
  const workspace = await mkdtemp(join(tmpdir(), "frely-phase2-workspace-"));
  const outside = await mkdtemp(join(tmpdir(), "frely-phase2-outside-"));
  await mkdir(join(workspace, "docs"));
  await writeFile(join(outside, "note.txt"), "hello");
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    const share = new FakeShareControl();
    const agentRegister = new FakeAgentRegister();
    const bearerRegisters: unknown[] = [];
    const models: LocalModelsHub = {
      async list(url) { return { servers: [{ url, models: ["m"] }], shared: [] }; },
      async share(input) { return { providerId: "prv_x", ...input }; },
    };
    const control: ServiceControl = {
      async register(input) { bearerRegisters.push(input); return { id: `svcs_${"ab".repeat(12)}`, deviceId: "dev", type: input.type, label: input.label, createdAt: "" }; },
      async list() { return []; }, async remove() { return undefined; },
      async session() { throw new Error("unused"); }, async heartbeat() { throw new Error("unused"); }, async revoke() { return undefined; },
    };
    let listening = true;
    const hub = createPortShareHub({
      models, control: async () => control, shareControl: async () => share,
      agentServiceControl: async () => agentRegister,
      probe: async () => listening, probePort: async () => listening,
      workspaceRoot: workspace, approvalWaitMs: 2000,
      providers: async () => [{
        providerId: `prv_${"d".repeat(24)}`, name: "Local: m", driver: "openai-compatible" as const,
        baseUrl: "http://127.0.0.1:1234/v1", providerBaseUrl: "https://app.frely.cloud/local-provider/v1",
        models: ["m"], createdAt: new Date().toISOString(), origin: "owner" as const,
      }],
      configureUrl: async (id) => `https://frely.cloud/user/create/providers?provider=${id}`,
    });
    return await body({ hub, share, agentRegister, bearerRegisters, workspace, outside, setListening: (value) => { listening = value; } });
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
}

type Row = Record<string, unknown>;
async function listRows(f: Fixture, type?: string): Promise<Row[]> {
  const result = await f.hub.handle({ action: "list", ...(type ? { type } : {}) }, undefined, signal) as { shares: Row[] };
  return result.shares;
}
async function ownerList(f: Fixture, type?: string): Promise<{ shares: Row[]; pending: Row[] }> {
  return await f.hub.handle({ action: "list", ...(type ? { type } : {}) }, proofWith({ action: "list" }), signal) as { shares: Row[]; pending: Row[] };
}
async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 25) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("services.register protocol: exact url/type/label, confirmation, repeat with the code, serviceShareId; denied registers nothing", async () => {
  const failure = (error: object) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] });
  const needsApproval = failure({ code: "confirmation_required", approvalCode: "JKLMNPQR", url: "https://frely.cloud/device?g=JKLMNPQR", expiresAt: new Date(Date.now() + 60_000).toISOString(), summary: "Register MCP service docs-mcp at http://127.0.0.1:8123" });
  // The relay's return: `serviceShareId` (not `id`), with the approved url echoed back.
  const record = { serviceShareId: `svcs_${"ab".repeat(12)}`, deviceId: "drd_x", type: "mcp", label: "docs-mcp", url: "http://127.0.0.1:8123", createdAt: "2026-12-20T00:00:00.000Z" };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const controller = {
    async call(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return (args.arguments as Record<string, unknown>).approvalCode === undefined ? needsApproval : { structuredContent: record, content: [] };
    },
  };
  const approvals: unknown[] = [];
  const result = await registerServiceViaApproval(controller, {
    deviceId: "drd_x", type: "mcp", label: "docs-mcp", url: "http://127.0.0.1:8123",
    onApproval: (info) => { approvals.push(info); },
  });
  assert.deepEqual(result, {
    id: record.serviceShareId, deviceId: "drd_x", type: "mcp", label: "docs-mcp",
    url: "http://127.0.0.1:8123", createdAt: "2026-12-20T00:00:00.000Z",
  });
  assert.deepEqual(calls.map((call) => call.name), ["frely_api_call", "permission_status", "frely_api_call"]);
  assert.deepEqual(calls[0]!.args, { tool: "services.register", arguments: { deviceId: "drd_x", type: "mcp", label: "docs-mcp", url: "http://127.0.0.1:8123" } });
  assert.deepEqual(calls[2]!.args, { tool: "services.register", arguments: { deviceId: "drd_x", type: "mcp", label: "docs-mcp", url: "http://127.0.0.1:8123", approvalCode: "JKLMNPQR" } });
  assert.equal(approvals.length, 1);
  // A record that names the id `id` instead (the account route's shape) is read the same way.
  const legacy = {
    async call(name: string) {
      if (name === "permission_status") return { structuredContent: { status: "approved" }, content: [] };
      return { structuredContent: { id: record.serviceShareId, deviceId: "drd_x", type: "mcp", label: "docs-mcp", createdAt: record.createdAt }, content: [] };
    },
  };
  assert.equal((await registerServiceViaApproval(legacy, {
    deviceId: "drd_x", type: "mcp", label: "docs-mcp", url: "http://127.0.0.1:8123", approvalCode: "JKLMNPQR",
  })).id, record.serviceShareId);

  let registers = 0;
  const denying = {
    async call(name: string) {
      if (name === "permission_status") return { structuredContent: { status: "denied" }, content: [] };
      registers += 1;
      return needsApproval;
    },
  };
  await assert.rejects(
    registerServiceViaApproval(denying, { deviceId: "drd_x", type: "a2a", label: "agent", url: "http://127.0.0.1:9000" }),
    (error: unknown) => error instanceof ShareApprovalError && error.status === "denied",
  );
  assert.equal(registers, 1, "the registration is never repeated after a denial");
});

test("agent mcp share: pending_approval with the link, dedup, active after approval, stop keeps the registration", () => withHub(async (f) => {
  assert.deepEqual(await f.hub.handle({ action: "probe", type: "mcp", port: 8123 }, undefined, signal),
    { type: "mcp", target: "http://127.0.0.1:8123", url: "http://127.0.0.1:8123", reachable: true });
  f.agentRegister.mode = "hold";
  const pending = await f.hub.handle({ action: "share", type: "mcp", port: 8123, label: "docs-mcp" }, undefined, signal) as Row;
  assert.equal(pending.status, "pending_approval");
  assert.equal(pending.type, "mcp");
  assert.equal(pending.target, "http://127.0.0.1:8123");
  assert.equal(pending.label, "docs-mcp");
  assert.equal(pending.origin, "agent");
  assert.equal(pending.approvalUrl, "https://frely.cloud/device?g=JKLMNPQR");
  assert.equal(pending.background, true);
  assert.ok(typeof pending.createdAt === "string");
  assert.equal(pending.visibility, undefined, "a service registration has no link visibility");
  // The approval request carries the exact target, type and label, and never the bearer register route.
  assert.equal(f.agentRegister.calls.length, 1);
  assert.deepEqual(
    { type: f.agentRegister.calls[0]!.type, label: f.agentRegister.calls[0]!.label, url: f.agentRegister.calls[0]!.url },
    { type: "mcp", label: "docs-mcp", url: "http://127.0.0.1:8123" },
  );
  assert.deepEqual(f.bearerRegisters, []);
  // Same target and label: the existing pending share, no second approval.
  const again = await f.hub.handle({ action: "share", type: "mcp", port: 8123, label: "docs-mcp" }, undefined, signal) as Row;
  assert.equal(again.id, pending.id);
  assert.equal(f.agentRegister.calls.length, 1);
  let rows = await listRows(f, "mcp");
  assert.deepEqual(rows.map((row) => [row.id, row.status, row.reason, row.origin]), [[pending.id, "inactive", "pending_approval", "agent"]]);
  // The owner approves: the daemon registers and saves the background service.
  await waitFor(async () => f.agentRegister.gates.length === 1, "the approval wait to start");
  f.agentRegister.gates.shift()!();
  await waitFor(async () => (await listRows(f, "mcp"))[0]?.status === "active", "the service to become active");
  rows = await listRows(f, "mcp");
  assert.equal(rows[0]!.target, "http://127.0.0.1:8123");
  assert.equal(rows[0]!.label, "docs-mcp");
  assert.equal(rows[0]!.background, true);
  assert.ok(typeof rows[0]!.createdAt === "string");
  assert.deepEqual((await listLocalServices()).map((s) => [s.type, s.label, s.port, s.background, s.origin]),
    [["mcp", "docs-mcp", 8123, true, "agent"]]);
  // The landed record is keyed by the registration's serviceShareId and kept connected in the background, the same landing as an
  // owner registration: the daemon opens its services session (stcp) from exactly this record.
  assert.match(rows[0]!.id as string, /^svcs_[0-9a-f]{24}$/u);
  assert.equal((await listLocalServices())[0]!.serviceShareId, rows[0]!.id);
  // Dedup against the active service too.
  const activeAgain = await f.hub.handle({ action: "share", type: "mcp", url: "http://127.0.0.1:8123", label: "docs-mcp" }, undefined, signal) as Row;
  assert.equal(activeAgain.id, rows[0]!.id);
  assert.equal(f.agentRegister.calls.length, 1);
  // Stop disconnects but keeps the registration.
  const stopped = await f.hub.handle({ action: "stop", id: rows[0]!.id, type: "mcp" }, undefined, signal) as Row;
  assert.equal(stopped.status, "stopped");
  assert.deepEqual((await listLocalServices()).map((s) => s.background), [false]);
}));

test("agent mcp/a2a: non-loopback refused unread, dead port asks for no approval, https loopback registers", () => withHub(async (f) => {
  await assert.rejects(f.hub.handle({ action: "share", type: "a2a", url: "http://192.168.1.5:9000" }, undefined, signal), /not loopback/u);
  await assert.rejects(f.hub.handle({ action: "probe", type: "mcp", url: "https://agent.example.com:443" }, undefined, signal), /not loopback/u);
  assert.equal(f.agentRegister.calls.length, 0);
  f.setListening(false);
  await assert.rejects(f.hub.handle({ action: "share", type: "mcp", port: 8123 }, undefined, signal), /Nothing is listening on http:\/\/127\.0\.0\.1:8123/u);
  assert.equal(f.agentRegister.calls.length, 0, "no approval is asked for a dead port");
  assert.equal((await listRows(f, "mcp")).length, 0);
  f.setListening(true);
  f.agentRegister.mode = "direct";
  const active = await f.hub.handle({ action: "share", type: "a2a", url: "https://127.0.0.1:9443", label: "local-agent" }, undefined, signal) as Row;
  assert.equal(active.status, "active");
  assert.equal(active.target, "https://127.0.0.1:9443");
  assert.equal(f.agentRegister.calls[0]!.url, "https://127.0.0.1:9443");
  assert.deepEqual((await listLocalServices()).map((s) => [s.host, s.port, s.protocol]), [[undefined, 9443, "https"]]);
}));

test("denied and expired agent registrations are visible in list and do not block a new share", () => withHub(async (f) => {
  f.agentRegister.mode = "deny";
  const denied = await f.hub.handle({ action: "share", type: "mcp", port: 8123 }, undefined, signal) as Row;
  assert.equal(denied.status, "pending_approval", "the link is returned at once; the outcome is read from list");
  await waitFor(async () => (await listRows(f, "mcp")).some((row) => row.id === denied.id && row.status === "inactive" && row.reason === "denied"), "the denial to be recorded");
  f.agentRegister.mode = "expire";
  const expiring = await f.hub.handle({ action: "share", type: "mcp", port: 8123 }, undefined, signal) as Row;
  assert.equal(expiring.status, "pending_approval");
  await waitFor(async () => (await listRows(f, "mcp")).some((row) => row.id === expiring.id && row.status === "inactive" && row.reason === "expired"), "the expiry to be recorded");
  assert.equal((await listLocalServices()).length, 0, "nothing was registered");
  f.agentRegister.mode = "direct";
  const active = await f.hub.handle({ action: "share", type: "mcp", port: 8123 }, undefined, signal) as Row;
  assert.equal(active.status, "active");
  assert.equal(active.label, "local-mcp", "the default label");
}));

test("stopping a pending agent registration removes the registration that lands later", () => withHub(async (f) => {
  f.agentRegister.mode = "hold";
  const pending = await f.hub.handle({ action: "share", type: "a2a", port: 9000, label: "agent" }, undefined, signal) as Row;
  const stopped = await f.hub.handle({ action: "stop", id: pending.id, type: "a2a" }, undefined, signal) as Row;
  assert.equal(stopped.status, "cancelled");
  assert.equal((await listRows(f, "a2a")).length, 0, "a cancelled pending share leaves the list");
  await waitFor(async () => f.agentRegister.gates.length === 1, "the approval wait to start");
  f.agentRegister.gates.shift()!();
  await waitFor(async () => f.agentRegister.removed.length === 1, "the late registration to be removed");
  assert.equal((await listLocalServices()).length, 0, "nothing went live");
  assert.equal((await listRows(f, "a2a")).length, 0);
}));

test("a pending agent registration persisted before a restart resumes from its approval code", () => withHub(async (f) => {
  const now = new Date().toISOString();
  await reservePendingPageShare({
    id: `pend_${"b".repeat(24)}`, kind: "mcp", port: 8123, host: "127.0.0.1", label: "docs-mcp", origin: "agent", visibility: "self",
    dedupKey: JSON.stringify(["mcp", "http://127.0.0.1:8123", "docs-mcp"]), status: "pending_approval",
    approvalCode: "JKLMNPQR", approvalUrl: "https://frely.cloud/device?g=JKLMNPQR",
    createdAt: now, updatedAt: now,
  });
  await f.hub.resumePending(signal);
  assert.equal(f.agentRegister.calls.length, 1);
  assert.equal(f.agentRegister.calls[0]!.approvalCode, "JKLMNPQR");
  assert.equal(f.agentRegister.calls[0]!.url, "http://127.0.0.1:8123");
  const rows = await listRows(f, "mcp");
  assert.deepEqual(rows.map((row) => [row.status, row.origin, row.label]), [["active", "agent", "docs-mcp"]]);
}));

test("the pending limit is shared across kinds", () => withHub(async (f) => {
  const now = new Date().toISOString();
  for (let port = 3100; port < 3108; port++) {
    await reservePendingPageShare({
      id: `pend_${port.toString(16).padStart(24, "0")}`, kind: "http", port, origin: "agent", visibility: "self", ttlHours: 8,
      dedupKey: JSON.stringify(["http", port, "self", 8, false, ""]), status: "pending_approval", createdAt: now, updatedAt: now,
    });
  }
  await assert.rejects(f.hub.handle({ action: "share", type: "mcp", port: 8123 }, undefined, signal), /Too many shares are already waiting/u);
  assert.equal(f.agentRegister.calls.length, 0);
}));

test("owner http share: proof-bound port, pending approval, active with origin owner", () => withHub(async (f) => {
  assert.deepEqual(
    await f.hub.handle({ action: "probe", type: "http", port: 3000 }, proof("probe", "http", "http://127.0.0.1:3000"), signal),
    { type: "http", target: "127.0.0.1:3000", port: 3000, reachable: true },
  );
  f.share.mode = "hold";
  const pending = await f.hub.handle(
    { action: "share", type: "http", port: 3000, label: "preview", visibility: "team", ttlHours: 2 },
    proof("share", "http", "http://127.0.0.1:3000"), signal,
  ) as Row;
  assert.equal(pending.status, "pending_approval", "no grant without the shares.create confirmation");
  assert.equal(pending.origin, "owner");
  assert.equal(pending.approvalUrl, "https://frely.cloud/device?g=CDEFGHJK");
  assert.equal(f.share.created.length, 1);
  assert.equal(f.share.created[0]!.label, "127.0.0.1:3000 — preview");
  assert.equal(f.share.created[0]!.visibility, "team");
  await waitFor(async () => f.share.gates.length === 1, "the approval wait to start");
  f.share.gates.shift()!();
  await waitFor(async () => (await listRows(f, "http"))[0]?.status === "active", "the share to become active");
  const rows = await listRows(f, "http");
  assert.deepEqual(rows.map((row) => [row.origin, row.target, row.label]), [["owner", "127.0.0.1:3000", "preview"]]);
  assert.ok(typeof rows[0]!.url === "string" && typeof rows[0]!.createdAt === "string");
}));

test("owner folder share: any absolute path under the folder safety rules, origin owner", () => withHub(async (f) => {
  const root = await realpath(f.outside);
  assert.deepEqual(
    await f.hub.handle({ action: "probe", type: "folder", path: f.outside }, proof("probe", "folder", f.outside), signal),
    { type: "folder", target: root, path: root, reachable: true },
  );
  // A relative path, the home directory, and a proof for another path are all refused before any approval.
  await assert.rejects(
    f.hub.handle({ action: "share", type: "folder", path: "docs" }, proof("share", "folder", "docs"), signal),
    /absolute folder path/u,
  );
  await assert.rejects(
    f.hub.handle({ action: "share", type: "folder", path: homedir() }, proof("share", "folder", homedir()), signal),
    /too broad/u,
  );
  await assert.rejects(
    f.hub.handle({ action: "share", type: "folder", path: f.outside }, proof("share", "folder", f.workspace), signal),
    /not confirmed/u,
  );
  assert.equal(f.share.created.length, 0);
  f.share.mode = "hold";
  const pending = await f.hub.handle(
    { action: "share", type: "folder", path: f.outside, label: "Notes", visibility: "team", ttlDays: 3 },
    proof("share", "folder", f.outside), signal,
  ) as Row;
  assert.equal(pending.status, "pending_approval");
  assert.equal(pending.origin, "owner");
  assert.equal(pending.target, root);
  assert.equal(f.share.created[0]!.folderPath, root, "the approval page shows the exact folder");
  assert.equal(f.share.created[0]!.folderDays, 3);
  await waitFor(async () => f.share.gates.length === 1, "the approval wait to start");
  f.share.gates.shift()!();
  await waitFor(async () => (await listRows(f, "folder"))[0]?.status === "active", "the folder share to become active");
  const rows = await listRows(f, "folder");
  assert.deepEqual(rows.map((row) => [row.origin, row.target, row.url]), [["owner", root, "https://frely.cloud/f/AbC123xYz9"]]);
}));

test("grant claim: the web-confirmed approval code is claimed through shares.create; an agent cannot inject a grant", () => withHub(async (f) => {
  // An agent argument can never carry a grant, for any type or action; neither can an owner model/mcp/a2a share, a probe, or a
  // grant's internals beside it. Only an owner http/folder share may carry the relay-minted grant (the next tests).
  for (const args of [
    { action: "share", type: "http", port: 3000, grant: relayGrantFor(7) },
    { action: "share", type: "folder", path: "docs", grant: relayGrantFor(7) },
    { action: "share", type: "mcp", port: 8123, grant: relayGrantFor(7) },
    { action: "probe", type: "http", port: 3000, grant: relayGrantFor(7) },
    { action: "list", grant: relayGrantFor(7) },
    { action: "stop", id: "frps_x", grant: relayGrantFor(7) },
    { action: "share", type: "http", port: 3000, ttlSeconds: 7200 },
  ]) {
    await assert.rejects(f.hub.handle(args, undefined, signal), /is not used/u, JSON.stringify(args.action));
  }
  for (const [args, meta] of [
    [{ action: "share", type: "mcp", url: "http://127.0.0.1:8123", grant: relayGrantFor(7) }, proof("share", "mcp", "http://127.0.0.1:8123")],
    [{ action: "probe", type: "http", port: 3000, grant: relayGrantFor(7) }, proofWith({ action: "probe", type: "http", port: 3000 })],
    [{ action: "share", type: "http", port: 3000, frpc: { token: "x" } }, proof("share", "http", "http://127.0.0.1:3000")],
    [{ action: "share", type: "folder", path: f.outside, url: "https://example.test/" }, proof("share", "folder", f.outside)],
    [{ action: "share", type: "http", port: 3000, grant: relayGrantFor(7), approvalCode: "CDEFGHJK" }, proofWith({ action: "share", type: "http", port: 3000 })],
  ] as const) {
    await assert.rejects(f.hub.handle(args, meta, signal), /is not used|only used|either grant or approvalCode/u);
  }
  assert.equal(f.share.created.length, 0, "nothing was created");
  assert.deepEqual(f.share.revoked, [relayGrantFor(7).id],
    "only the proof-valid share that carried both a grant and an approval code revokes its minted grant; refused injections never touch one");
  assert.equal((await listRows(f)).filter((row) => row.type === "http" || row.type === "folder").length, 0, "nothing went live");
  // The web page confirmed shares.create and hands the device the code to claim: the grant still comes from the repeat.
  const active = await f.hub.handle(
    { action: "share", type: "http", port: 3000, label: "preview", approvalCode: "cdefghjk" },
    proof("share", "http", "http://127.0.0.1:3000"), signal,
  ) as Row;
  assert.equal(active.status, "active");
  assert.equal(active.origin, "owner");
  assert.equal(f.share.created.length, 1);
  assert.equal(f.share.created[0]!.approvalCode, "CDEFGHJK");
  assert.equal(f.share.created[0]!.label, "127.0.0.1:3000 — preview");
  // A denied claim creates nothing and is recorded.
  f.share.mode = "deny";
  await assert.rejects(
    f.hub.handle(
      { action: "share", type: "http", port: 3001, approvalCode: "CDEFGHJK" },
      proof("share", "http", "http://127.0.0.1:3001"), signal,
    ),
    /not approved/u,
  );
  const rows = await listRows(f, "http");
  assert.deepEqual(rows.map((row) => [row.target, row.status, row.origin]).sort(),
    [["127.0.0.1:3000", "active", "owner"], ["127.0.0.1:3001", "inactive", "owner"]]);
}));

test("list rows carry what the management view aggregates: type, status, origin, target, createdAt, no secrets", () => withHub(async (f) => {
  const now = new Date().toISOString();
  await saveLocalService({
    serviceShareId: `svcs_${"cd".repeat(12)}`, type: "a2a", label: "agent", port: 9000,
    createdAt: now, background: true, origin: "owner",
  });
  await savePageShare({
    port: 4000, rewriteHost: false, grant: grantFor(9), kind: "http", label: "cli-preview",
    origin: "cli", visibility: "self", createdAt: now,
  });
  await reservePendingPageShare({
    id: `pend_${"c".repeat(24)}`, kind: "folder", root: f.workspace, label: "Docs", origin: "agent", visibility: "team",
    ttlHours: 8, dedupKey: JSON.stringify(["folder", f.workspace, "team", 8, null, "Docs"]),
    status: "pending_approval", approvalCode: "CDEFGHJK", approvalUrl: "https://frely.cloud/device?g=CDEFGHJK",
    createdAt: now, updatedAt: now,
  });
  const rows = await listRows(f);
  assert.deepEqual(rows.map((row) => [row.type, row.status, row.origin]).sort(), [
    ["a2a", "active", "owner"], ["folder", "inactive", "agent"], ["http", "active", "cli"], ["model", "active", "owner"],
  ]);
  for (const row of rows) {
    assert.ok(typeof row.id === "string" && typeof row.target === "string", JSON.stringify(row));
    assert.ok(typeof row.createdAt === "string", `createdAt on ${String(row.type)}`);
  }
  const pending = rows.find((row) => row.type === "folder")!;
  assert.equal(pending.approvalUrl, "https://frely.cloud/device?g=CDEFGHJK");
  assert.equal(pending.background, true);
  assert.equal(pending.pending, true);
  assert.equal(pending.path, f.workspace);
  const http = rows.find((row) => row.type === "http")!;
  assert.equal(http.port, 4000);
  assert.equal(http.shareUrl, "https://frely.cloud/s/AbC123xYz9");
  assert.equal(http.url, http.shareUrl);
  // The agent list keeps every row in `shares` and repeats the waiting ones in `pending`.
  const agentList = await f.hub.handle({ action: "list" }, undefined, signal) as { shares: Row[]; pending: Row[] };
  assert.deepEqual(agentList.pending.map((row) => row.id), [pending.id]);
  assert.equal(agentList.shares.length, rows.length);
  assert.ok(!JSON.stringify(rows).includes("frs_"), "list never carries the frps token");
  assert.ok(!JSON.stringify(rows).includes("frpc"), "list never carries grant internals");
}));

test("owner http grant: the relay-minted grant lands directly under a port proof, dedups, and stops by id proof", () => withHub(async (f) => {
  // Probe in the relay's proof shape, then the claim: shares.create was confirmed and minted on the web page, so the device is
  // handed the grant itself and never asks for an approval of its own.
  assert.deepEqual(
    await f.hub.handle({ action: "probe", type: "http", port: 3000 }, proofWith({ action: "probe", type: "http", port: 3000 }), signal),
    { type: "http", target: "127.0.0.1:3000", port: 3000, reachable: true },
  );
  const grant = relayGrantFor(21);
  const active = await f.hub.handle(
    { action: "share", type: "http", port: 3000, visibility: "team", ttlSeconds: 7200, label: "preview", grant },
    proofWith({ action: "share", type: "http", port: 3000 }), signal,
  ) as Row;
  assert.equal(active.status, "active");
  assert.equal(active.origin, "owner");
  assert.equal(active.id, grant.id);
  assert.equal(active.target, "127.0.0.1:3000");
  assert.equal(active.port, 3000);
  assert.equal(active.shareUrl, "https://frely.cloud/s/AbC123xYz9");
  assert.equal(active.url, active.shareUrl);
  assert.equal(active.visibility, "team");
  assert.equal(active.expiresAt, (grant.share as Row).expiresAt);
  assert.equal(f.share.created.length, 0, "no shares.create round on the device");
  // A claim retry with the same grant answers with the existing share and revokes nothing.
  const retry = await f.hub.handle(
    { action: "share", type: "http", port: 3000, visibility: "team", ttlSeconds: 7200, label: "preview", grant },
    proofWith({ action: "share", type: "http", port: 3000 }), signal,
  ) as Row;
  assert.equal(retry.id, grant.id);
  assert.match(String(retry.note), /existing share/u);
  assert.deepEqual(f.share.revoked, []);
  // A second grant for the same target and parameters (ttlHours spells the same lifetime) also answers with the existing share,
  // and the duplicate grant is revoked instead of connecting a second session.
  const duplicate = relayGrantFor(22);
  const again = await f.hub.handle(
    { action: "share", type: "http", port: 3000, visibility: "team", ttlHours: 2, label: "preview", grant: duplicate },
    proof("share", "http", "http://127.0.0.1:3000"), signal,
  ) as Row;
  assert.equal(again.id, grant.id);
  assert.deepEqual(f.share.revoked, [duplicate.id]);
  // The owner list splits shares and pending; this share is in shares, with no secrets.
  const listed = await ownerList(f, "http");
  assert.deepEqual(listed.shares.map((row) => row.id), [grant.id]);
  assert.deepEqual(listed.pending, []);
  assert.ok(!JSON.stringify(listed).includes("frs_"), "list never carries the frps token");
  // Stop binds the exact id: another id's proof is refused and stops nothing, the right one stops and revokes any origin.
  await assert.rejects(
    f.hub.handle({ action: "stop", id: grant.id }, proofWith({ action: "stop", id: "frps_other" }), signal), /not confirmed/u,
  );
  const stopped = await f.hub.handle({ action: "stop", id: grant.id }, proofWith({ action: "stop", id: grant.id }), signal) as Row;
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.origin, "owner");
  assert.deepEqual(f.share.revoked, [duplicate.id, grant.id]);
  assert.deepEqual((await ownerList(f, "http")).shares, []);
}));

test("owner folder grant: path proof, ttlSeconds in whole days, a waiting pending share is superseded", () => withHub(async (f) => {
  const root = await realpath(f.outside);
  assert.deepEqual(
    await f.hub.handle({ action: "probe", type: "folder", path: f.outside }, proofWith({ action: "probe", type: "folder", path: f.outside }), signal),
    { type: "folder", target: root, path: root, reachable: true },
  );
  // A device-started pending share for the same folder and parameters is already waiting when the web claim lands.
  const now = new Date().toISOString();
  await reservePendingPageShare({
    id: `pend_${"e".repeat(24)}`, kind: "folder", root, label: "Notes", origin: "owner", visibility: "team", folderDays: 3,
    dedupKey: JSON.stringify(["folder", root, "team", null, 3, "Notes"]), status: "pending_approval",
    approvalCode: "CDEFGHJK", approvalUrl: "https://frely.cloud/device?g=CDEFGHJK", createdAt: now, updatedAt: now,
  });
  const grant = relayGrantFor(23);
  const active = await f.hub.handle(
    { action: "share", type: "folder", path: f.outside, visibility: "team", ttlSeconds: 3 * 86_400, label: "Notes", grant },
    proofWith({ action: "share", type: "folder", path: f.outside }), signal,
  ) as Row;
  assert.equal(active.status, "active");
  assert.equal(active.origin, "owner");
  assert.equal(active.target, root);
  assert.equal(active.path, root);
  assert.equal(active.shareUrl, "https://frely.cloud/s/AbC123xYz9");
  assert.equal(f.share.created.length, 0, "no shares.create round on the device");
  const listed = await ownerList(f, "folder");
  assert.deepEqual(listed.shares.map((row) => row.id), [grant.id]);
  assert.deepEqual(listed.pending, [], "the superseded pending share leaves the pending list");
  // A folder that cannot be shared refuses the grant and revokes it, so nothing stays live unsupervised.
  const orphan = relayGrantFor(24);
  await assert.rejects(f.hub.handle(
    { action: "share", type: "folder", path: homedir(), visibility: "self", grant: orphan },
    proofWith({ action: "share", type: "folder", path: homedir() }), signal,
  ), /too broad/u);
  assert.deepEqual(f.share.revoked, [orphan.id]);
}));

test("owner grant validation: malformed or expired grants land nothing and are revoked", () => withHub(async (f) => {
  const share = (grant: Record<string, unknown>) => f.hub.handle(
    { action: "share", type: "http", port: 3000, visibility: "team", grant },
    proofWith({ action: "share", type: "http", port: 3000 }), signal,
  );
  const badUrl = relayGrantFor(31);
  (badUrl.share as Row).url = "http://frely.cloud/s/AbC123xYz9";
  await assert.rejects(share(badUrl), /invalid share session/u);
  const badCode = relayGrantFor(32);
  (badCode.share as Row).code = "not a code!";
  await assert.rejects(share(badCode), /invalid share session/u);
  const expired = relayGrantFor(33);
  expired.expiresAt = new Date(Date.now() - 1000).toISOString();
  (expired.share as Row).expiresAt = expired.expiresAt;
  await assert.rejects(share(expired), /has expired/u);
  const folderLink = { ...grantFor(34, true) } as unknown as Record<string, unknown>;
  await assert.rejects(share(folderLink), /invalid share session/u, "a folder link does not land as an http share");
  assert.deepEqual(f.share.revoked, [badUrl.id, badCode.id, expired.id, folderLink.id]);
  assert.deepEqual(await listRows(f, "http"), [], "nothing went live");
  // A proof for another port never reaches the grant at all: it is neither landed nor revoked.
  const other = relayGrantFor(35);
  await assert.rejects(f.hub.handle(
    { action: "share", type: "http", port: 3000, grant: other },
    proofWith({ action: "share", type: "http", port: 3001 }), signal,
  ), /not confirmed/u);
  assert.ok(!f.share.revoked.includes(other.id as string));
  // The web page may name the users who may open a share: that audience arrives with the grant and lands as-is, while an agent
  // can never choose it.
  const named = relayGrantFor(36);
  (named.share as Row).visibility = "users";
  const active = await f.hub.handle(
    { action: "share", type: "http", port: 3002, visibility: "users", grant: named },
    proofWith({ action: "share", type: "http", port: 3002 }), signal,
  ) as Row;
  assert.deepEqual([active.status, active.visibility, active.origin], ["active", "users", "owner"]);
  await assert.rejects(f.hub.handle({ action: "share", type: "http", port: 3003, visibility: "users" }, undefined, signal), /visibility must be/u);
}));

test("owner ttlSeconds: exact conversion, same bounds, refused spellings revoke the grant", () => withHub(async (f) => {
  // Without a grant, ttlSeconds drives the device-started approval exactly as ttlHours would.
  f.share.mode = "hold";
  const pending = await f.hub.handle(
    { action: "share", type: "http", port: 3000, visibility: "team", ttlSeconds: 7200 },
    proofWith({ action: "share", type: "http", port: 3000 }), signal,
  ) as Row;
  assert.equal(pending.status, "pending_approval");
  assert.equal(f.share.created[0]!.ttlSeconds, 7200);
  const again = await f.hub.handle(
    { action: "share", type: "http", port: 3000, visibility: "team", ttlHours: 2 },
    proofWith({ action: "share", type: "http", port: 3000 }), signal,
  ) as Row;
  assert.equal(again.id, pending.id, "ttlSeconds: 7200 and ttlHours: 2 are the same share");
  assert.equal(f.share.created.length, 1);
  await waitFor(async () => f.share.gates.length === 1, "the approval wait to start");
  f.share.gates.shift()!();
  await waitFor(async () => (await listRows(f, "http"))[0]?.status === "active", "the share to become active");
  // Folder ttlSeconds in whole days asks shares.create for folderDays, as ttlDays would.
  f.share.mode = "direct";
  const folder = await f.hub.handle(
    { action: "share", type: "folder", path: f.outside, visibility: "team", ttlSeconds: 7 * 86_400 },
    proofWith({ action: "share", type: "folder", path: f.outside }), signal,
  ) as Row;
  assert.equal(folder.status, "active");
  assert.equal(f.share.created[1]!.folderDays, 7);
  // Out-of-bounds or ambiguous lifetimes are refused, never rounded or clamped into a different share.
  for (const args of [
    { action: "share", type: "http", port: 3001, ttlSeconds: 59 },
    { action: "share", type: "http", port: 3001, ttlSeconds: 86_401 },
    { action: "share", type: "http", port: 3001, ttlSeconds: 1.5 },
    { action: "share", type: "http", port: 3001, ttlSeconds: 7200, ttlHours: 2 },
    { action: "share", type: "folder", path: f.outside, ttlSeconds: 36 * 3600 },
    { action: "share", type: "folder", path: f.outside, ttlSeconds: 31 * 86_400 },
    { action: "share", type: "folder", path: f.outside, ttlSeconds: 86_400, ttlDays: 2 },
  ]) {
    const meta = args.type === "http"
      ? proofWith({ action: "share", type: "http", port: 3001 })
      : proofWith({ action: "share", type: "folder", path: f.outside });
    await assert.rejects(f.hub.handle(args, meta, signal), /ttlSeconds|either ttlHours/u, JSON.stringify(args));
  }
  // With a minted grant attached, the same refusal revokes the grant instead of leaving it live unsupervised.
  const orphan = relayGrantFor(51);
  await assert.rejects(f.hub.handle(
    { action: "share", type: "http", port: 3001, ttlSeconds: 86_401, grant: orphan },
    proofWith({ action: "share", type: "http", port: 3001 }), signal,
  ), /ttlSeconds/u);
  assert.deepEqual(f.share.revoked, [orphan.id]);
}));

test("owner proof shapes: port or canonical url, path or url, list alone, stop by id; mismatches refused", () => withHub(async (f) => {
  const probeHttp = (meta: unknown) => f.hub.handle({ action: "probe", type: "http", port: 3000 }, meta, signal);
  assert.equal(((await probeHttp(proofWith({ action: "probe", type: "http", port: 3000 }))) as Row).reachable, true);
  assert.equal(((await probeHttp(proof("probe", "http", "http://127.0.0.1:3000"))) as Row).reachable, true);
  assert.equal(((await probeHttp(proofWith({ action: "probe", type: "http", port: 3000, url: "http://127.0.0.1:3000" }))) as Row).reachable, true);
  for (const meta of [
    proofWith({ action: "probe", type: "http", port: 3001 }),
    proof("probe", "http", "http://127.0.0.1:3001"),
    proof("probe", "http", "http://localhost:3000"),
    proofWith({ action: "probe", type: "http", port: 3000, url: "http://127.0.0.1:3001" }),
    proofWith({ action: "probe", type: "http", path: "/tmp" }),
    proofWith({ action: "probe", type: "http" }),
    proofWith({ action: "share", type: "http", port: 3000 }),
    proofWith({ action: "probe", type: "folder", port: 3000 }),
  ]) {
    await assert.rejects(probeHttp(meta), /not confirmed/u);
  }
  const probeFolder = (meta: unknown) => f.hub.handle({ action: "probe", type: "folder", path: f.outside }, meta, signal);
  assert.equal(((await probeFolder(proofWith({ action: "probe", type: "folder", path: f.outside }))) as Row).reachable, true);
  assert.equal(((await probeFolder(proof("probe", "folder", f.outside))) as Row).reachable, true);
  await assert.rejects(probeFolder(proofWith({ action: "probe", type: "folder", path: f.workspace })), /not confirmed/u);
  await assert.rejects(probeFolder(proofWith({ action: "probe", type: "folder", path: f.outside, url: f.workspace })), /not confirmed/u);
  // List binds the action alone; a target field on it, or a share proof replayed as list, is refused.
  assert.deepEqual(await ownerList(f, "http"), { shares: [], pending: [] });
  await assert.rejects(f.hub.handle({ action: "list" }, proofWith({ action: "list", port: 3000 }), signal), /not confirmed/u);
  await assert.rejects(f.hub.handle({ action: "list" }, proofWith({ action: "share", type: "http", port: 3000 }), signal), /not confirmed/u);
  await assert.rejects(f.hub.handle({ action: "stop", id: "x" }, proofWith({ action: "list" }), signal), /not confirmed/u);
  await assert.rejects(f.hub.handle({ action: "stop", id: "x" }, proofWith({ action: "stop" }), signal), /not confirmed/u);
}));

test("owner list and stop: disjoint shares/pending, stop reaches any origin", () => withHub(async (f) => {
  const now = new Date().toISOString();
  await savePageShare({
    port: 4000, rewriteHost: false, grant: grantFor(41), kind: "http", label: "cli-preview",
    origin: "cli", visibility: "self", createdAt: now,
  });
  await saveLocalService({
    serviceShareId: `svcs_${"cd".repeat(12)}`, type: "a2a", label: "agent", port: 9000,
    createdAt: now, background: true, origin: "agent",
  });
  await reservePendingPageShare({
    id: `pend_${"f".repeat(24)}`, kind: "http", port: 3000, origin: "agent", visibility: "team", ttlHours: 8,
    dedupKey: JSON.stringify(["http", 3000, "team", 8, false, ""]), status: "pending_approval",
    approvalCode: "CDEFGHJK", approvalUrl: "https://frely.cloud/device?g=CDEFGHJK", createdAt: now, updatedAt: now,
  });
  const listed = await ownerList(f);
  assert.deepEqual(listed.pending.map((row) => [row.id, row.status, row.pending]), [[`pend_${"f".repeat(24)}`, "inactive", true]]);
  assert.deepEqual(listed.shares.map((row) => [row.type, row.status, row.origin]).sort(), [
    ["a2a", "active", "agent"], ["http", "active", "cli"], ["model", "active", "owner"],
  ]);
  const http = listed.shares.find((row) => row.type === "http")!;
  assert.equal(http.shareUrl, "https://frely.cloud/s/AbC123xYz9");
  assert.equal(http.port, 4000);
  // Stop a cli share and an agent service from the owner channel; both keep their origin in the answer.
  const stoppedHttp = await f.hub.handle({ action: "stop", id: http.id }, proofWith({ action: "stop", id: http.id }), signal) as Row;
  assert.deepEqual([stoppedHttp.status, stoppedHttp.origin], ["stopped", "cli"]);
  assert.deepEqual(f.share.revoked, [http.id]);
  const serviceId = `svcs_${"cd".repeat(12)}`;
  const stoppedService = await f.hub.handle({ action: "stop", id: serviceId }, proofWith({ action: "stop", id: serviceId }), signal) as Row;
  assert.deepEqual([stoppedService.status, stoppedService.origin], ["stopped", "agent"]);
  assert.deepEqual((await listLocalServices()).map((s) => s.background), [false]);
  // Stopping the pending share cancels it; it leaves both lists.
  const pendingId = `pend_${"f".repeat(24)}`;
  const cancelled = await f.hub.handle({ action: "stop", id: pendingId }, proofWith({ action: "stop", id: pendingId }), signal) as Row;
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual((await ownerList(f)).pending, []);
}));

test("an approved share that hits the relay session limit is saved inactive, listed as inactive, and never re-asked", async () => {
  await withHub(async (f) => {
    f.share.mode = "inactive";
    const first = await f.hub.handle({ action: "share", type: "http", port: 8311, ttlHours: 8 }, undefined, signal) as Row;
    assert.equal(first.status, "pending_approval");
    assert.equal(first.reason, "pending_approval");
    await waitFor(async () => (await listRows(f, "http")).some((row) => row.reason === "session_limit"), "the inactive share");
    const rows = await listRows(f, "http");
    const inactive = rows.find((row) => row.reason === "session_limit")!;
    assert.equal(inactive.status, "inactive");
    assert.equal(inactive.canActivate, true);
    assert.equal(inactive.port, 8311);
    assert.equal(inactive.ttlHours, 8);
    const owner = await ownerList(f, "http");
    assert.equal(owner.pending.length, 0);
    assert.equal(owner.shares.filter((row) => row.reason === "session_limit").length, 1);
    // Sharing the same target again returns the same inactive share; no second approval is asked.
    const again = await f.hub.handle({ action: "share", type: "http", port: 8311, ttlHours: 8 }, undefined, signal) as Row;
    assert.equal(again.id, inactive.id);
    assert.equal(again.status, "inactive");
    assert.match(String(again.note), /saved inactive/u);
    assert.equal(f.share.created.length, 1);
    // Activating lands a grant for the same target and the inactive record is superseded.
    const landed = await f.hub.handle(
      { action: "share", type: "http", port: 8311, ttlHours: 8, grant: relayGrantFor(9) },
      proofWith({ action: "share", type: "http", port: 8311 }), signal) as Row;
    assert.equal(landed.status, "active");
    const after = await listRows(f, "http");
    assert.equal(after.filter((row) => row.reason === "session_limit").length, 0);
    assert.equal(after.filter((row) => row.status === "active").length, 1);
  });
});

test("the owner channel saves an approved-but-inactive share and stop removes it", async () => {
  await withHub(async (f) => {
    const saved = await f.hub.handle(
      { action: "share", type: "http", port: 8312, ttlHours: 24, visibility: "team", inactiveReason: "session_limit" },
      proofWith({ action: "share", type: "http", port: 8312 }), signal) as Row;
    assert.equal(saved.status, "inactive");
    assert.equal(saved.reason, "session_limit");
    assert.equal(saved.canActivate, true);
    assert.equal(saved.origin, "owner");
    const stopped = await f.hub.handle({ action: "stop", id: saved.id }, proofWith({ action: "stop", id: saved.id }), signal) as Row;
    assert.equal(stopped.status, "cancelled");
    assert.equal((await listRows(f, "http")).length, 0);
    await assert.rejects(f.hub.handle(
      { action: "share", type: "http", port: 8312, inactiveReason: "bogus" },
      proofWith({ action: "share", type: "http", port: 8312 }), signal), /inactiveReason/u);
  });
});
