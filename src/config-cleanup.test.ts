import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sweepConfigResidue } from "./config-cleanup.js";

const DAY = 24 * 60 * 60_000;

async function aged(path: string, ageMs: number, now: number): Promise<void> {
  const when = new Date(now - ageMs);
  await utimes(path, when, when);
}

test("sweep removes stale tmp, dead sockets and gone install records, keeps live and fresh ones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-sweep-"));
  const now = Date.now();
  try {
    await writeFile(join(dir, "relay-status-v1.json.111.abc.tmp"), "");
    await aged(join(dir, "relay-status-v1.json.111.abc.tmp"), 2 * DAY, now);
    await writeFile(join(dir, "fresh.tmp"), "");
    await writeFile(join(dir, "config.json"), "{}");
    await aged(join(dir, "config.json"), 90 * DAY, now);
    const deadSock = join(dir, "upgrade-424242.sock");
    const liveSock = join(dir, "upgrade-424243.sock");
    // Windows has no unix socket files (the maintenance socket is not used there either).
    const servers = process.platform === "win32" ? [] : [createServer(), createServer()];
    if (servers.length > 0) {
      await Promise.all([new Promise<void>((r) => servers[0]!.listen(deadSock, r)), new Promise<void>((r) => servers[1]!.listen(liveSock, r))]);
      await aged(deadSock, DAY, now);
      await aged(liveSock, DAY, now);
    }
    const installs = join(dir, "installs");
    await mkdir(installs);
    const kept = join(dir, "kept-skill");
    await mkdir(kept);
    const records: Record<string, { path: string; age: number }> = {
      "gone-temp.json": { path: join(tmpdir(), "frely-item-gone", "review"), age: 2 * DAY },
      "gone-old.json": { path: "/nonexistent-frely/deleted-long-ago", age: 31 * DAY },
      "gone-recent.json": { path: "/nonexistent-frely/deleted-recently", age: 2 * DAY },
      "kept.json": { path: kept, age: 90 * DAY },
    };
    for (const [name, record] of Object.entries(records)) {
      await writeFile(join(installs, name), JSON.stringify({ version: 1, path: record.path }));
      await aged(join(installs, name), record.age, now);
    }
    const removed = await sweepConfigResidue({ dir, now, socketLive: async (path) => path === liveSock });
    assert.equal(removed, servers.length > 0 ? 4 : 3);
    assert.deepEqual((await readdir(dir)).sort(), ["config.json", "fresh.tmp", "installs", "kept-skill", ...(servers.length > 0 ? ["upgrade-424243.sock"] : [])]);
    assert.deepEqual((await readdir(installs)).sort(), ["gone-recent.json", "kept.json"]);
    for (const server of servers) await new Promise<void>((r) => server.close(() => r()));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
