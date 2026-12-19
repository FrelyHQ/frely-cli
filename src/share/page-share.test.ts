import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runBackgroundShare, supervisePageShares } from "./page-share.js";
import { listPageShares, pageShareStatePath, removePageShare, savePageShare } from "./page-state.js";
import { parseFolderShareArguments, parseShareArguments } from "./run.js";
import type { ShareGrant } from "./frpc-config.js";
import type { ShareControl, ShareCreateInput } from "./control.js";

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
  const created: ShareCreateInput[] = [];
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
  try {
    // Wait for the removal itself, not a fixed number of polls: aborting first would keep the record (a daemon shutdown does), so a
    // slow Windows runner would fail this test even though the daemon was about to remove it.
    await waitUntil(async () => (await listPageShares()).length === 0, "the ended share record to be removed");
  } finally {
    abort.abort();
    await done;
  }
  assert.deepEqual(spawned, ["frpc"]);
  assert.equal((await listPageShares()).length, 0);
}));

test("a background http share carries a daemon-built label and records its origin", () => withConfig(async () => {
  const created: ShareCreateInput[] = [];
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  const control: ShareControl = { create: async (input) => { created.push(input); return g; }, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: g.expiresAt }), revoke: async () => undefined };
  const code = await runBackgroundShare(parseShareArguments(["3000", "--background", "--label", "preview", "--json"]), { control: async () => control, probe: async () => true, installDaemon: async () => undefined, write: () => undefined });
  assert.equal(code, 0);
  assert.equal(created[0]!.label, "127.0.0.1:3000 — preview");
  const saved = await listPageShares();
  assert.deepEqual(saved.map((share) => [share.kind, share.label, share.origin]), [["http", "preview", "cli"]]);
}));

test("a background folder share is approved with its absolute path and saved for the daemon", () => withConfig(async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-folder-bg-"));
  try {
    await mkdir(join(dir, "docs"));
    const root = await realpath(join(dir, "docs"));
    const created: ShareCreateInput[] = [];
    const g = { ...grant(new Date(Date.now() + 3_600_000).toISOString()), folder: { code: "AbC123xYz9", url: "https://frely.cloud/f/AbC123xYz9", visibility: "team" } };
    const control: ShareControl = { create: async (input) => { created.push(input); return g; }, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: g.expiresAt }), revoke: async () => undefined };
    let installed = 0; let out = "";
    const code = await runBackgroundShare(parseFolderShareArguments([join(dir, "docs"), "--background", "--label", "Docs", "--visibility", "team", "--ttl", "3d", "--json"]),
      { control: async () => control, probe: async () => { throw new Error("folder shares do not probe a port"); }, installDaemon: async () => { installed += 1; }, write: (t) => { out += t; } });
    assert.equal(code, 0);
    assert.equal(installed, 1);
    assert.equal(created[0]!.folderPath, root);
    assert.equal(created[0]!.folderLabel, "Docs");
    assert.equal(created[0]!.folderVisibility, "team");
    assert.equal(created[0]!.folderDays, 3);
    assert.equal(JSON.parse(out).type, "folder");
    assert.equal(JSON.parse(out).url, "https://frely.cloud/f/AbC123xYz9");
    const saved = await listPageShares();
    assert.deepEqual(saved.map((share) => [share.kind, share.root, share.label, share.origin]), [["folder", root, "Docs", "cli"]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}));

test("records from older versions (no kind, no pending) still load as http shares", () => withConfig(async () => {
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  const { mkdir: makeDir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  await makeDir(dirname(pageShareStatePath()), { recursive: true });
  await writeFile(pageShareStatePath(), JSON.stringify({ version: 1, shares: [{ port: 3000, rewriteHost: false, grant: g }] }), { mode: 0o600 });
  const saved = await listPageShares();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.kind, undefined);
  assert.equal(saved[0]!.port, 3000);
}));

async function waitUntil(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 20) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("deleting a record aborts its frpc at once, not at the next poll", () => withConfig(async () => {
  const g = grant(new Date(Date.now() + 3_600_000).toISOString());
  await savePageShare({ port: 3000, rewriteHost: false, grant: g, kind: "http", origin: "agent" });
  const abort = new AbortController();
  let spawned = 0, killed = 0;
  const control: ShareControl = { create: async () => g, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: g.expiresAt }), revoke: async () => undefined };
  const done = supervisePageShares({ signal: abort.signal, log: () => undefined, pollMs: 60_000, deps: {
    control: async () => control, ensureFrpc: async () => "frpc",
    startGateway: (async () => ({ port: 4321, close: async () => undefined })) as never,
    spawnFrpc: () => {
      spawned += 1;
      let finish!: (value: { code: number | null; stderr: string }) => void;
      const frpcDone = new Promise<{ code: number | null; stderr: string }>((resolve) => { finish = resolve; });
      return { done: frpcDone, kill: () => { killed += 1; finish({ code: 0, stderr: "" }); } };
    },
  } });
  await waitUntil(() => spawned === 1, "frpc to start");
  await removePageShare(g.id);
  await waitUntil(() => killed === 1, "frpc to be aborted by the record deletion");
  abort.abort();
  await done;
}));

test("a folder share is supervised with its file server and survives a daemon restart", () => withConfig(async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-folder-supervise-"));
  try {
    await mkdir(join(dir, "docs"));
    const root = await realpath(join(dir, "docs"));
    const g = { ...grant(new Date(Date.now() + 3_600_000).toISOString()), folder: { code: "AbC123xYz9", url: "https://frely.cloud/f/AbC123xYz9", visibility: "self" } };
    await savePageShare({ port: 0, rewriteHost: false, grant: g, kind: "folder", root, label: "Docs", origin: "agent" });
    const revoked: string[] = [];
    const control: ShareControl = { create: async () => g, heartbeat: async () => ({ active: true, remainingBytes: 1, expiresAt: g.expiresAt }), revoke: async (id) => { revoked.push(id); } };
    for (let round = 0; round < 2; round++) {
      const abort = new AbortController();
      let folderStarted = 0, folderClosed = 0, spawned = 0, gatewayTarget = 0;
      const done = supervisePageShares({ signal: abort.signal, log: () => undefined, pollMs: 20, deps: {
        control: async () => control, ensureFrpc: async () => "frpc",
        startFolderServer: async (options: { root: string }) => {
          folderStarted += 1;
          assert.equal(options.root, root);
          return { port: 4322, root, close: async () => { folderClosed += 1; } };
        },
        startGateway: (async (options: { targetPort: number }) => { gatewayTarget = options.targetPort; return { port: 4321, close: async () => undefined }; }) as never,
        spawnFrpc: () => {
          spawned += 1;
          let finish!: (value: { code: number | null; stderr: string }) => void;
          const frpcDone = new Promise<{ code: number | null; stderr: string }>((resolve) => { finish = resolve; });
          return { done: frpcDone, kill: () => finish({ code: 0, stderr: "" }) };
        },
      } });
      await waitUntil(() => spawned === 1 && folderStarted === 1, "the folder server and frpc to start");
      assert.equal(gatewayTarget, 4322, "frpc reaches the folder server through the gateway");
      abort.abort(); // daemon shutdown, then the next round is the restart
      await done;
      assert.equal(folderClosed, 1);
      assert.deepEqual(revoked, [], "a restart does not revoke the grant");
      assert.equal((await listPageShares()).length, 1, "the record is kept for the restart");
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}));
