import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CloudToolCaller } from "./cloud-item.js";
import { installsOfItem } from "./item-remove.js";
import { skillManifestExpansion } from "./manifest-expansion.js";
import { confirmSkillSubscription, readSkillSubscriptions } from "./subscription-state.js";
import { parseSkillSubscriptions, subscriptionSyncNotice, syncSkillSubscriptions } from "./subscription-sync.js";

const skillId = "skill_0123456789abcdef01234567";
const b64 = (text: string) => Buffer.from(text).toString("base64");

interface Server {
  version: number; channel: string; manifest: unknown; needsPass: boolean; available: boolean; down: boolean;
}

/** A fake Cloud: one subscription and the Skill's versions; `skills.install` serves the pinned version. */
function cloud(server: Server): CloudToolCaller {
  return async (name, input) => {
    if (server.down) throw new Error("offline");
    if (name === "skills.subscriptions.list") {
      return { items: [{
        skillId, installName: "ada/review", displayName: "Review", channel: server.channel,
        version: server.version, available: server.available, needsPass: server.needsPass,
        capabilityManifest: server.manifest,
      }] };
    }
    assert.equal(name, "skills.install");
    const version = typeof input.version === "number" ? input.version : server.version;
    const manifest = { id: skillId, kind: "skill", slug: "review", displayName: "Review", version, hasScripts: false, manifestDigest: "a".repeat(64), premium: { fileCount: 0, totalBytes: 0 }, scan: null };
    return { manifest, files: [{ path: "SKILL.md", contentBase64: b64(`version ${version}`), isScript: false }] };
  };
}
const fresh = (): Server => ({ version: 1, channel: "stable", manifest: null, needsPass: false, available: true, down: false });

async function withHome(work: (home: string) => Promise<void>): Promise<void> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-subscriptions-")));
  try { await work(home); } finally { await rm(home, { recursive: true, force: true }); }
}

test("a subscribed Skill is installed, follows the channel both ways, and a failed call changes nothing", async () => {
  await withHome(async (home) => {
    const server = fresh();
    const first = await syncSkillSubscriptions({ call: cloud(server), home });
    assert.deepEqual([first.synced, first.installed], [true, ["ada/review"]]);
    const folder = (await installsOfItem(skillId, home))[0]!;
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");

    server.version = 2; server.channel = "beta";
    assert.deepEqual((await syncSkillSubscriptions({ call: cloud(server), home })).updated, ["ada/review"]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 2");

    // Back to stable: the folder goes back to the stable version.
    server.version = 1; server.channel = "stable";
    assert.deepEqual((await syncSkillSubscriptions({ call: cloud(server), home })).updated, ["ada/review"]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");

    server.down = true;
    const offline = await syncSkillSubscriptions({ call: cloud(server), home });
    assert.equal(offline.synced, false);
    assert.equal(subscriptionSyncNotice(offline), "");
    assert.equal((await readSkillSubscriptions(home)).outcomes[skillId]?.state, "updated");
  });
});

test("a version that widens permissions or config waits for confirmation, then installs once confirmed", async () => {
  await withHome(async (home) => {
    const server = fresh();
    server.manifest = { config: { fields: [{ name: "applicant", sensitivity: "private", required: false, suggestedScope: "project", description: "name" }] } };
    await syncSkillSubscriptions({ call: cloud(server), home });
    const folder = (await installsOfItem(skillId, home))[0]!;

    server.version = 2;
    server.manifest = {
      permissions: { network: { domains: ["example.com"] } },
      config: { fields: [
        { name: "applicant", sensitivity: "secret", required: true, suggestedScope: "global", description: "name" },
        { name: "id_number", sensitivity: "secret", required: false, suggestedScope: "global", description: "id" },
      ] },
    };
    const held = await syncSkillSubscriptions({ call: cloud(server), home });
    assert.deepEqual(held.updated, []);
    assert.equal(held.pendingConfirmation.length, 1);
    assert.match(held.pendingConfirmation[0]!.notices.join("; "), /New network domains: example\.com/u);
    assert.match(held.pendingConfirmation[0]!.notices.join("; "), /New saved-data fields: id_number/u);
    assert.match(subscriptionSyncNotice(held), /frely item subscriptions confirm ada\/review/u);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");
    const outcome = (await readSkillSubscriptions(home)).outcomes[skillId]!;
    assert.deepEqual([outcome.state, outcome.pendingVersion], ["pending_confirmation", 2]);

    const [item] = parseSkillSubscriptions(await cloud(server)("skills.subscriptions.list", {}))!;
    await confirmSkillSubscription(item!, home);
    assert.deepEqual((await syncSkillSubscriptions({ call: cloud(server), home })).updated, ["ada/review"]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 2");
  });
});

test("a failed update rolls the folder and its record back to the previous version", async () => {
  await withHome(async (home) => {
    const server = fresh();
    await syncSkillSubscriptions({ call: cloud(server), home });
    const folder = (await installsOfItem(skillId, home))[0]!;
    server.version = 2;
    const result = await syncSkillSubscriptions({
      call: cloud(server), home,
      // An installer that overwrites one file, adds another, then fails part-way.
      install: async ({ target }) => {
        await writeFile(join(target!, "SKILL.md"), "version 2 partial");
        await writeFile(join(target!, "extra.txt"), "new file");
        throw new Error("disk full");
      },
    });
    assert.deepEqual(result.skipped, [{ name: "ada/review", reason: "failed" }]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");
    const outcome = (await readSkillSubscriptions(home)).outcomes[skillId]!;
    assert.deepEqual([outcome.state, outcome.rolledBack, outcome.acceptedVersion], ["failed", true, 1]);
    assert.equal((await installsOfItem(skillId, home))[0]?.itemVersion, 1);
  });
});

test("needs-pass, unavailable and edited folders are skipped with the reason kept", async () => {
  await withHome(async (home) => {
    const server = fresh();
    server.needsPass = true;
    assert.deepEqual((await syncSkillSubscriptions({ call: cloud(server), home })).skipped,
      [{ name: "ada/review", reason: "needs_pass" }]);
    server.needsPass = false; server.available = false;
    assert.deepEqual((await syncSkillSubscriptions({ call: cloud(server), home })).skipped,
      [{ name: "ada/review", reason: "unavailable" }]);
    server.available = true;
    await syncSkillSubscriptions({ call: cloud(server), home });
    const folder = (await installsOfItem(skillId, home))[0]!;
    await writeFile(join(folder.path, "SKILL.md"), "my edits");
    server.version = 2;
    assert.deepEqual((await syncSkillSubscriptions({ call: cloud(server), home })).skipped,
      [{ name: "ada/review", reason: "modified" }]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "my edits");
  });
});

test("manifest expansion mirrors the relay notices and flags removed config fields", () => {
  assert.deepEqual(skillManifestExpansion(null, null), []);
  assert.deepEqual(
    skillManifestExpansion(
      { config: { fields: [{ name: "a", sensitivity: "public", required: false, suggestedScope: "project" }] } },
      { config: { fields: [] } },
    ),
    ["Saved-data fields removed: a"],
  );
  assert.match(
    skillManifestExpansion(null, { permissions: { unsandboxed: { needed: true } } }).join("; "),
    /unsandboxed/u,
  );
});
