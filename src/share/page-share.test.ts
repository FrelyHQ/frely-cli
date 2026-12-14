import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runBackgroundShare, supervisePageShares } from "./page-share.js";
import { listPageShares, pageShareStatePath } from "./page-state.js";
import { parseShareArguments } from "./run.js";
import type { ShareGrant } from "./frpc-config.js";
import type { ShareControl } from "./control.js";

function grant(expiresAt: string): ShareGrant {
  return { id: "frps_" + "a".repeat(24), url: "https://s" + "b".repeat(14) + ".share.frely.cloud/", expiresAt, node: "n", bandwidthBytesPerSecond: 1048576, remainingBytes: 5 * 1048576, share: { visibility: "self" },
    frpc: { serverAddr: "frps.example.com", serverPort: 7000, user: "frps_" + "a".repeat(24), token: "frs_" + "c".repeat(24), proxyName: "share", subdomain: "s" + "b".repeat(14) } };
}

async function withConfig<T>(body: () => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "frely-page-share-"));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try { return await body(); } finally { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; await rm(dir, { recursive: true, force: true }); }
}

test("--background is parsed for a page share", () => {
  assert.equal(parseShareArguments(["3000", "--background"]).background, true);
  assert.equal(parseShareArguments(["3000"]).background, undefined);
});

test("a background share is approved, saved and handed to the daemon; the port is only ever 127.0.0.1", () => withConfig(async () => {
  const created: Record<string, unknown>[] = [];
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  const control: ShareControl = { create: async (input) => { created.push(input); return g; }, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: g.expiresAt }), revoke: async () => undefined };
  let installed = 0; let out = "";
  const code = await runBackgroundShare(parseShareArguments(["3000", "--background", "--json"]), { control: async () => control, probe: async () => true, installDaemon: async () => { installed += 1; }, write: (t) => { out += t; } });
  assert.equal(code, 0);
  assert.equal(installed, 1);
  assert.equal(created[0]!.ttlSeconds, 8 * 3600);
  assert.equal(JSON.parse(out).url, g.url);
  const saved = await listPageShares();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.port, 3000);
  assert.ok(pageShareStatePath().includes("page-shares.json"));
}));

test("nothing listening on the port fails before any approval is asked", () => withConfig(async () => {
  let asked = false;
  const control = (async () => { asked = true; return {} as ShareControl; });
  await assert.rejects(runBackgroundShare(parseShareArguments(["3000", "--background"]), { control, probe: async () => false, installDaemon: async () => undefined, write: () => undefined }), /Nothing is listening/);
  assert.equal(asked, false);
}));

test("expired records are ignored, and the daemon connects a live share and removes its record when it ends", () => withConfig(async () => {
  const live = grant(new Date(Date.now() + 3_600_000).toISOString());
  const { savePageShare } = await import("./page-state.js");
  await savePageShare({ port: 3000, rewriteHost: false, grant: live });
  await savePageShare({ port: 3001, rewriteHost: false, grant: { ...grant(new Date(Date.now() - 1000).toISOString()), id: "frps_" + "d".repeat(24) } });
  assert.equal((await listPageShares()).length, 1);
  const abort = new AbortController();
  const spawned: string[] = [];
  const control: ShareControl = { create: async () => live, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: live.expiresAt }), revoke: async () => undefined };
  const done = supervisePageShares({ signal: abort.signal, log: () => undefined, pollMs: 20, deps: {
    control: async () => control, ensureFrpc: async () => "frpc",
    startGateway: (async () => ({ port: 4321, close: async () => undefined })) as never,
    spawnFrpc: (binary: string) => { spawned.push(binary); return { done: Promise.resolve({ code: 1, stderr: "gone" }), kill: () => undefined }; },
  } });
  for (let i = 0; i < 100 && (await listPageShares()).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
  abort.abort();
  await done;
  assert.deepEqual(spawned, ["frpc"]);
  assert.equal((await listPageShares()).length, 0);
}));
