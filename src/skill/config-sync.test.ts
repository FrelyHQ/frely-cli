import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertBlobWithinCap, setConfigSyncSettings, SKILL_CONFIG_LIMIT_BYTES, syncSkillConfigs,
} from "./config-sync.js";
import type { CloudToolCaller } from "./cloud-item.js";

type Row = Record<string, unknown> & { blob: string; version: number; sizeBytes: number; conflictBlob: string | null };
/** In-memory skill_configs.* with the server's optimistic-lock and cap semantics. */
function fakeServer() {
  const rows = new Map<string, Row>();
  const keyOf = (i: Row) => `${i.skill}|${i.scope}|${i.project ?? ""}|${i.kind ?? "private"}`;
  const call: CloudToolCaller = async (name, input) => {
    const i = input as Row;
    if (name === "skill_configs.list") {
      const items = [...rows.values()].map(({ blob, conflictBlob, ...meta }) => ({
        ...meta, conflict: conflictBlob === null ? null : { sizeBytes: conflictBlob.length, updatedAt: "" },
      }));
      return { items, totalBytes: [...rows.values()].reduce((s, r) => s + r.sizeBytes + (r.conflictBlob?.length ?? 0), 0), limitBytes: SKILL_CONFIG_LIMIT_BYTES };
    }
    if (name === "skill_configs.get") {
      const row = rows.get(keyOf(i));
      if (!row) throw new Error("skill_config_not_found");
      return { ...row };
    }
    if (name === "skill_configs.delete") { rows.delete(keyOf(i)); return { deleted: true }; }
    if (name === "skill_configs.put") {
      const blob = String(i.blob);
      if (Buffer.byteLength(blob) > SKILL_CONFIG_LIMIT_BYTES) throw new Error("skill_config_too_large");
      const existing = rows.get(keyOf(i));
      if (existing && existing.version !== Number(i.baseVersion ?? 0)) {
        existing.conflictBlob = blob;
        return { ...existing, conflicted: true };
      }
      const row: Row = {
        skill: i.skill, scope: i.scope, project: i.project ?? "", kind: i.kind ?? "private",
        blob, version: (existing?.version ?? 0) + 1, schemaVersion: 1,
        sizeBytes: Buffer.byteLength(blob), updatedAt: "", conflictBlob: null,
      };
      rows.set(keyOf(i), row);
      return { ...row, conflicted: false };
    }
    throw new Error(`unexpected ${name}`);
  };
  return { call, rows };
}

async function device() {
  const home = await mkdtemp(join(tmpdir(), "frely-config-sync-"));
  return { home, env: { XDG_CONFIG_HOME: join(home, ".config") } as NodeJS.ProcessEnv };
}

async function writeConfig(home: string, skill: string, file: string, content: string) {
  const dir = join(home, ".agents", "skills-config", skill);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), content, { mode: 0o600 });
  return join(dir, file);
}

describe("skill config sync", () => {
  it("uploads encrypted, restores on a second device after enrollment, files 0600, no plaintext server-side", async () => {
    const server = fakeServer();
    const a = await device();
    await writeConfig(a.home, "demo", "data.local.yaml", "name: Fake Person\n");
    await writeConfig(a.home, "demo", "secrets.local.yaml", "id_number: FAKE-0000\n");
    await writeConfig(a.home, "demo", "scan.pdf", "%PDF-fake-attachment");
    const pushed = await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    assert.deepEqual([...pushed.uploaded].sort(), ["demo|global||private", "demo|global||secret"]);
    const stored = [...server.rows.values()].map(r => r.blob).join("\n");
    assert.ok(!stored.includes("Fake Person"));
    assert.ok(!stored.includes("FAKE-0000"));
    assert.ok(!stored.includes("fake-attachment"));

    const b = await device();
    const waiting = await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    assert.equal(waiting.waitingForKey, true);
    const enrolled = await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    assert.equal(enrolled.enrolled.length, 1);
    const pulled = await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    assert.deepEqual([...pulled.downloaded].sort(), ["demo|global||private", "demo|global||secret"]);
    const restored = join(b.home, ".agents", "skills-config", "demo", "data.local.yaml");
    assert.equal(await readFile(restored, "utf8"), "name: Fake Person\n");
    if (process.platform !== "win32") assert.equal((await stat(restored)).mode & 0o777, 0o600); // Windows has no POSIX mode bits
    assert.ok((await readFile(join(b.home, ".agents", "skills-config", "demo", "secrets.local.yaml"), "utf8")).includes("FAKE-0000"));
  });

  it("keeps both sides on conflict and never overwrites the local file", async () => {
    const server = fakeServer();
    const a = await device();
    const path = await writeConfig(a.home, "demo", "data.local.yaml", "name: One\n");
    await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    const b = await device();
    await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    // Both edit; A syncs first, B's pass must surface a conflict and keep B's file.
    await writeFile(path, "name: A-edit\n");
    await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    const bPath = join(b.home, ".agents", "skills-config", "demo", "data.local.yaml");
    await writeFile(bPath, "name: B-edit\n");
    const result = await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    assert.ok(result.conflicts.includes("demo|global||private"));
    assert.equal(await readFile(bPath, "utf8"), "name: B-edit\n");
  });

  it("refuses an over-cap config locally before uploading and leaves the file untouched", async () => {
    const server = fakeServer();
    const a = await device();
    const big = "x".repeat(SKILL_CONFIG_LIMIT_BYTES);
    const path = await writeConfig(a.home, "demo", "data.local.yaml", big);
    const before = await stat(path);
    const result = await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    assert.deepEqual(result.uploaded, []);
    assert.ok(result.refused.join(" ").includes("engineering bound"));
    assert.deepEqual([...server.rows.keys()].filter(k => k.startsWith("demo|")), []);
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
    assert.throws(() => assertBlobWithinCap("x".repeat(SKILL_CONFIG_LIMIT_BYTES + 1), "demo"), /over the 67108864-byte/);
  });

  it("secret sync can be switched off; attachments only with explicit opt-in", async () => {
    const server = fakeServer();
    const a = await device();
    await writeConfig(a.home, "demo", "data.local.yaml", "name: Fake\n");
    await writeConfig(a.home, "demo", "secrets.local.yaml", "id_number: FAKE-1\n");
    await writeConfig(a.home, "demo", "scan.pdf", "%PDF-opted-in");
    await setConfigSyncSettings(a.home, { secretSync: false, attachmentSkills: ["demo"] });
    const result = await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    assert.deepEqual(result.uploaded, ["demo|global||private"]);
    const b = await device();
    await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    await syncSkillConfigs({ call: server.call, home: b.home, env: b.env });
    assert.equal(await readFile(join(b.home, ".agents", "skills-config", "demo", "scan.pdf"), "utf8"), "%PDF-opted-in");
    await assert.rejects(readFile(join(b.home, ".agents", "skills-config", "demo", "secrets.local.yaml"), "utf8"));
  });

  it("recover rotates the key and re-uploads from local files", async () => {
    const server = fakeServer();
    const a = await device();
    await writeConfig(a.home, "demo", "data.local.yaml", "name: Fake\n");
    await syncSkillConfigs({ call: server.call, home: a.home, env: a.env });
    const before = server.rows.get("demo|global||private")!.blob;
    const recovered = await syncSkillConfigs({ call: server.call, home: a.home, env: a.env, recover: true });
    assert.ok(recovered.uploaded.includes("demo|global||private"));
    assert.notEqual(server.rows.get("demo|global||private")!.blob, before);
  });
});
