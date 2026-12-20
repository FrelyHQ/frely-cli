import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ShareControl } from "./control.js";
import type { ShareGrant } from "./frpc-config.js";
import { listPageShares, pageShareStatePath, recordPageShareError, savePageShare } from "./page-state.js";
import { pageShareRow, stopShareById } from "./share-registry.js";

function grant(expiresAt: string): ShareGrant {
  return { id: "frps_" + "a".repeat(24), url: "https://s" + "b".repeat(14) + ".share.frely.cloud/", expiresAt, node: "n", bandwidthBytesPerSecond: 1048576, remainingBytes: 5 * 1048576, share: { visibility: "self" },
    frpc: { serverAddr: "frps.example.com", serverPort: 7000, user: "frps_" + "a".repeat(24), token: "frs_" + "c".repeat(24), proxyName: "share", subdomain: "s" + "b".repeat(14) } };
}

async function withConfig<T>(body: () => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "frely-share-registry-"));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try { return await body(); } finally { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; await rm(dir, { recursive: true, force: true }); }
}

test("pageShareRow carries the tunnel error and the grant expiry, and no grant internals", () => withConfig(async () => {
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  await savePageShare({ port: 18923, rewriteHost: false, grant: g, kind: "http", origin: "agent", lastError: "frpc could not set up the share: login to server failed: connection write timeout", lastErrorAt: new Date().toISOString() });
  const saved = await listPageShares();
  assert.equal(saved.length, 1);
  assert.match(saved[0]!.lastError ?? "", /connection write timeout/u, "lastError round-trips through the state file");
  const row = pageShareRow(saved[0]!);
  assert.equal(row.id, g.id);
  assert.equal(row.status, "active");
  assert.match(row.error ?? "", /connection write timeout/u);
  assert.equal(row.expiresAt, g.expiresAt);
  assert.ok(!JSON.stringify(row).includes("frs_"), "the row never carries the frps token");
  // Clearing the error removes it from the record and the row.
  assert.equal(await recordPageShareError(g.id, undefined), true);
  const cleared = await listPageShares();
  assert.equal(cleared[0]!.lastError, undefined);
  assert.equal(pageShareRow(cleared[0]!).error, undefined);
  // Recording an error for a share that is gone never resurrects it.
  assert.equal(await recordPageShareError("frps_" + "f".repeat(24), "gone"), false);
  assert.equal((await listPageShares()).length, 1);
}));

test("stopShareById stops an active share by its frps_ grant id and revokes it", () => withConfig(async () => {
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  await savePageShare({ port: 18923, rewriteHost: false, grant: g, kind: "http", origin: "agent", lastError: "frpc exited with code 1: login to server failed: connection write timeout" });
  const revoked: string[] = [];
  const control: ShareControl = { create: async () => g, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: g.expiresAt }), revoke: async (id) => { revoked.push(id); } };
  const stopped = await stopShareById(g.id, { shareControl: async () => control });
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.type, "http");
  assert.deepEqual(revoked, [g.id]);
  assert.equal((await listPageShares()).length, 0);
  await assert.rejects(stopShareById(g.id, { shareControl: async () => control }), /No share/u);
}));

test("state files written before lastError existed still load", () => withConfig(async () => {
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  await mkdir(dirname(pageShareStatePath()), { recursive: true });
  await writeFile(pageShareStatePath(), JSON.stringify({ version: 1, shares: [{ port: 3000, rewriteHost: false, grant: g, kind: "http", origin: "agent" }] }), { mode: 0o600 });
  const saved = await listPageShares();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.lastError, undefined);
  assert.equal(pageShareRow(saved[0]!).error, undefined);
}));
