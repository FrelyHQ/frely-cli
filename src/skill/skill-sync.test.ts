import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { CloudToolCaller } from "./cloud-item.js";
import {
  disableSkillSync, enableSkillSync, installAllSkillSync, pushSkillSync, readSkillSyncState,
  setSkillSyncPaused, SKILL_SYNC_LIMIT_BYTES,
} from "./skill-sync.js";
import { syncSkillSubscriptions } from "./subscription-sync.js";

/** In-memory relay slice: publish with baseVersion conflict marking, subscriptions, sync authorize/list. */
function fakeRelay() {
  const versions = new Map<string, number>();
  const published: Array<Record<string, unknown>> = [];
  const subscriptions = new Map<string, string>();
  let offline = false;
  const call: CloudToolCaller = async (name, input) => {
    if (offline) throw new Error("network unreachable");
    if (name === "skills.publish") {
      published.push(input);
      const slug = String(input.slug);
      const current = versions.get(slug) ?? 0;
      const base = typeof input.baseVersion === "number" ? input.baseVersion : null;
      const version = current + 1;
      versions.set(slug, version);
      return {
        installName: `ada/${slug}`, version, created: current === 0, unchanged: false,
        hasScripts: false, fileCount: 1, notices: [],
        ...(base !== null && base < current
          ? { conflict: { preservedVersion: current, baseVersion: base, sourceDevice: "other-device" } }
          : {}),
      };
    }
    if (name === "skills.subscriptions.set") {
      subscriptions.set(String(input.skill), String(input.channel ?? "stable"));
      return { installName: input.skill, version: versions.get(String(input.skill).split("/").pop()!) ?? 1 };
    }
    if (name === "skills.subscriptions.list") {
      return {
        items: [...subscriptions.entries()].map(([ref, channel]) => ({
          skillId: `skill_${[...ref].reduce((h,c)=>(h*31+c.charCodeAt(0))>>>0,7).toString(16).padStart(24,'0').slice(0,24)}`, installName: ref, displayName: ref,
          channel, version: versions.get(ref.split("/").pop()!) ?? 1, available: true,
          needsPass: false, capabilityManifest: null,
        })),
      };
    }
    if (name === "skills.sync.authorize") return { authorized: true, scope: input.scope };
    if (name === "skills.sync.list") {
      return { items: [...versions.keys()].map(slug => ({ ref: `ada/${slug}`, channel: "stable", version: versions.get(slug) })) };
    }
    throw new Error(`unexpected ${name}`);
  };
  return { call, published, versions, subscriptions, setOffline: (value: boolean) => { offline = value; } };
}

async function deviceWithSkill(name = "demo", body = "# Demo\n") {
  const home = await mkdtemp(join(tmpdir(), "frely-skill-sync-"));
  const folder = join(home, ".agents", "skills", name);
  await mkdir(folder, { recursive: true });
  const write = async (text: string) => writeFile(join(folder, "SKILL.md"),
    `---\nname: ${name}\ndescription: A demo Skill.\nmetadata:\n  frely:\n    ref: ada/${name}\n    channel: stable\n---\n\n${text}`);
  await write(body);
  return { home, folder, write };
}

describe("skill sync push", () => {
  it("auto-publishes a local edit with baseVersion/sourceDevice/contentHash, then echo does not loop", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    const enabled = await enableSkillSync({ target: "demo", push: true, pull: true, call: relay.call, home: a.home, device: { id: "dev-a", name: "laptop" } });
    assert.equal(enabled.state.push, true);
    assert.equal(enabled.state.authorized?.server, "granted");

    const first = await pushSkillSync({ call: relay.call, home: a.home, device: { id: "dev-a", name: "laptop" } });
    assert.deepEqual(first.published.map(p => p.version), [1]);
    const sent = relay.published[0]!;
    assert.equal(sent.baseVersion, null);
    assert.deepEqual(sent.sourceDevice, { id: "dev-a", name: "laptop" });
    assert.match(String(sent.contentHash), /^[0-9a-f]{64}$/u);

    const echo = await pushSkillSync({ call: relay.call, home: a.home, device: { id: "dev-a", name: "laptop" } });
    assert.equal(echo.published.length, 0);
    assert.equal(relay.published.length, 1);

    await a.write("# Demo v2\n");
    // The quiet window after a publish must not swallow a real edit forever: pass after it.
    const later = Date.now() + 60_000;
    const second = await pushSkillSync({ call: relay.call, home: a.home, device: { id: "dev-a", name: "laptop" }, now: () => later });
    assert.deepEqual(second.published.map(p => p.version), [2]);
    assert.equal(relay.published[1]!.baseVersion, 1);
    const state = await readSkillSyncState("demo", a.home);
    assert.equal(state?.syncedVersion, 2);
    assert.equal(state?.queue, null);
  });

  it("blocks secret shapes and .env in precheck: no request, local folder untouched", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    await writeFile(join(a.folder, ".env"), "TOKEN=do-not-send\n");
    const blockedEnv = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(blockedEnv.published.length, 0);
    assert.match(blockedEnv.blocked[0]!.reason, /\.env/u);
    assert.equal(await readFile(join(a.folder, ".env"), "utf8"), "TOKEN=do-not-send\n");
    await rm(join(a.folder, ".env"));
    await writeFile(join(a.folder, "notes.md"), "key: sk-ant-0123456789abcdefghij\n");
    const blockedSecret = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(blockedSecret.published.length, 0);
    assert.match(blockedSecret.blocked[0]!.reason, /notes\.md/u);
    assert.ok(!blockedSecret.blocked[0]!.reason.includes("sk-ant-"));
    assert.equal(relay.published.length, 0);
    const state = await readSkillSyncState("demo", a.home);
    assert.ok(state?.blocked);
    assert.equal(state?.queue, null);
  });

  it("blocks a package over the 67108864-byte hard cap before any request", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    await writeFile(join(a.folder, "blob.bin"), randomBytes(SKILL_SYNC_LIMIT_BYTES + 1024));
    const result = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(result.published.length, 0);
    assert.match(result.blocked[0]!.reason, /67108864/u);
    assert.equal(relay.published.length, 0);
  });

  it("queues only the final state while offline, then publishes once", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    relay.setOffline(true);
    const queued = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(queued.queued.length, 1);
    await a.write("# Demo edited while offline\n");
    const stillQueued = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(stillQueued.queued.length, 1);
    relay.setOffline(false);
    const flushed = await pushSkillSync({ call: relay.call, home: a.home });
    assert.deepEqual(flushed.published.map(p => p.version), [1]);
    assert.equal(relay.published.length, 1);
    assert.equal((await readSkillSyncState("demo", a.home))?.queue, null);
  });

  it("push off and global pause stop up-sync; pull-off device does not follow", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", pull: true, call: relay.call, home: a.home });
    const pullOnly = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(pullOnly.published.length, 0);
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    await setSkillSyncPaused(true, a.home);
    const paused = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(paused.paused, true);
    assert.equal(relay.published.length, 0);
    await setSkillSyncPaused(false, a.home);
    await disableSkillSync({ target: "demo", push: false, home: a.home });
    const off = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(off.published.length, 0);
    assert.equal(relay.published.length, 0);

    // Down direction: pull off on this device gates the subscription pass here only.
    await disableSkillSync({ target: "demo", pull: false, home: a.home });
    relay.versions.set("demo", 3);
    let installs = 0;
    const result = await syncSkillSubscriptions({
      call: relay.call, home: a.home,
      install: async () => { installs++; },
    });
    assert.equal(installs, 0);
    assert.deepEqual(result.skipped, [{ name: "ada/demo", reason: "paused" }]);
  });

  it("keeps the conflict marker when another device published since the base", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    await pushSkillSync({ call: relay.call, home: a.home });
    relay.versions.set("demo", 5); // another device pushed meanwhile
    await a.write("# Demo conflicting edit\n");
    const result = await pushSkillSync({ call: relay.call, home: a.home, now: () => Date.now() + 60_000 });
    assert.equal(result.published[0]?.conflict, true);
    const state = await readSkillSyncState("demo", a.home);
    assert.equal(state?.conflict?.preservedVersion, 5);
    assert.equal(state?.syncedVersion, 6);
  });

  it("pauses auto-publish when the capability manifest widens until re-approved", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    await writeFile(join(a.folder, "config.schema.json"), JSON.stringify({
      fields: [{ name: "api_key", sensitivity: "secret", required: true, suggestedScope: "global" }],
    }));
    const blocked = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(blocked.published.length, 0);
    assert.match(blocked.blocked[0]!.reason, /asks for more/u);
    await enableSkillSync({ target: "demo", push: true, call: relay.call, home: a.home });
    const after = await pushSkillSync({ call: relay.call, home: a.home });
    assert.equal(after.published.length, 1);
  });

  it("a deleted folder stops sync on this device and never unpublishes", async () => {
    const relay = fakeRelay();
    const a = await deviceWithSkill();
    await enableSkillSync({ target: "demo", push: true, pull: true, call: relay.call, home: a.home });
    await rm(a.folder, { recursive: true, force: true });
    const result = await pushSkillSync({ call: relay.call, home: a.home });
    assert.match(result.blocked[0]!.reason, /not unpublished/u);
    const state = await readSkillSyncState("demo", a.home);
    assert.equal(state?.push, false);
    assert.equal(state?.pull, false);
    assert.equal(relay.published.length, 0);
  });

  it("install-all on a new device records pull on, push off", async () => {
    const relay = fakeRelay();
    relay.versions.set("demo", 2);
    relay.versions.set("notes", 1);
    const home = await mkdtemp(join(tmpdir(), "frely-skill-sync-new-"));
    const result = await installAllSkillSync({ call: relay.call, home });
    assert.deepEqual(result.skills.map(s => s.ref).sort(), ["ada/demo", "ada/notes"]);
    const state = await readSkillSyncState("demo", home);
    assert.equal(state?.pull, true);
    assert.equal(state?.push, false);
    assert.equal(relay.subscriptions.get("ada/demo"), "stable");
  });
});
