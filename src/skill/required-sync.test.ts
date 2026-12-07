import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installCloudItem, type CloudToolCaller } from "./cloud-item.js";
import { installsOfItem, removeInstalls } from "./item-remove.js";
import { readRequiredSkills, requiredStatusOf } from "./required-state.js";
import { requiredSyncNotice, syncRequiredSkills } from "./required-sync.js";

const skillId = "skill_0123456789abcdef01234567";
const b64 = (text: string) => Buffer.from(text).toString("base64");

interface Server { latest: number; required: { version: number; pinned: boolean; needsPass: boolean } | null; down: boolean }

/** A fake Cloud: the Teams' requirement and the Skill's versions; `skills.install` serves any version up to the latest. */
function cloud(server: Server, installs: Array<number | undefined> = []): CloudToolCaller {
  return async (name, input) => {
    if (server.down) throw new Error("offline");
    if (name === "skills.required") {
      return { items: server.required === null ? [] : [{ skillId, installName: "ada/review", displayName: "Review", version: server.required.version, pinned: server.required.pinned, needsPass: server.required.needsPass, teams: [{ id: "t1", name: "Alpha" }] }] };
    }
    assert.equal(name, "skills.install");
    const version = typeof input.version === "number" ? input.version : server.latest;
    installs.push(typeof input.version === "number" ? input.version : undefined);
    const manifest = { id: skillId, kind: "skill", slug: "review", displayName: "Review", version, hasScripts: false, manifestDigest: "a".repeat(64), premium: { fileCount: 0, totalBytes: 0 }, scan: null };
    return { manifest, files: [{ path: "SKILL.md", contentBase64: b64(`version ${version}`), isScript: false }] };
  };
}

async function withHome(work: (home: string) => Promise<void>): Promise<void> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-required-")));
  try { await work(home); } finally { await rm(home, { recursive: true, force: true }); }
}

test("a required Skill is installed, kept current, and a pinned one stays on its version", async () => {
  await withHome(async (home) => {
    const server: Server = { latest: 1, required: { version: 1, pinned: false, needsPass: false }, down: false };
    const first = await syncRequiredSkills({ call: cloud(server), home });
    assert.deepEqual([first.synced, first.installed], [true, ["ada/review"]]);
    const folder = (await installsOfItem(skillId, home))[0]!;
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");
    assert.equal((await syncRequiredSkills({ call: cloud(server), home })).installed.length, 0);

    server.latest = 2; server.required = { version: 2, pinned: false, needsPass: false };
    assert.deepEqual((await syncRequiredSkills({ call: cloud(server), home })).updated, ["ada/review"]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 2");

    // Locked to v1: the folder goes back to it even though v2 is current.
    server.required = { version: 1, pinned: true, needsPass: false };
    assert.deepEqual((await syncRequiredSkills({ call: cloud(server), home })).updated, ["ada/review"]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");
    server.latest = 3;
    assert.equal((await syncRequiredSkills({ call: cloud(server), home })).updated.length, 0);
  });
});

test("an edited folder is left alone and reported; a failed call changes nothing and says nothing", async () => {
  await withHome(async (home) => {
    const server: Server = { latest: 1, required: { version: 1, pinned: false, needsPass: false }, down: false };
    await syncRequiredSkills({ call: cloud(server), home });
    const folder = (await installsOfItem(skillId, home))[0]!;
    await writeFile(join(folder.path, "SKILL.md"), "my edits");
    server.latest = 2; server.required = { version: 2, pinned: false, needsPass: false };
    const result = await syncRequiredSkills({ call: cloud(server), home });
    assert.deepEqual(result.skipped, [{ name: "ada/review", reason: "modified" }]);
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "my edits");
    assert.match(requiredSyncNotice(result), /folder was edited/u);

    server.down = true;
    const offline = await syncRequiredSkills({ call: cloud(server), home });
    assert.equal(offline.synced, false);
    assert.equal(requiredSyncNotice(offline), "");
    assert.equal((await readRequiredSkills(home)).state[skillId], "modified");
  });
});

test("a Skill the person removed stays off until they install it again", async () => {
  await withHome(async (home) => {
    const server: Server = { latest: 1, required: { version: 1, pinned: false, needsPass: false }, down: false };
    await syncRequiredSkills({ call: cloud(server), home });
    await removeInstalls(await installsOfItem(skillId, home), home);
    assert.deepEqual((await readRequiredSkills(home)).dismissed, [skillId]);
    const again = await syncRequiredSkills({ call: cloud(server), home });
    assert.deepEqual([again.installed, again.skipped], [[], [{ name: "ada/review", reason: "dismissed" }]]);
    assert.equal((await installsOfItem(skillId, home)).length, 0);

    await installCloudItem({ skillId, call: cloud(server), host: "claude-code", scope: "global", home });
    assert.deepEqual((await readRequiredSkills(home)).dismissed, []);
    server.latest = 2; server.required = { version: 2, pinned: false, needsPass: false };
    assert.deepEqual((await syncRequiredSkills({ call: cloud(server), home })).updated, ["ada/review"]);
  });
});

test("a Skill that needs a pass is skipped with the reason kept for status, and a Skill no longer required keeps its folder", async () => {
  await withHome(async (home) => {
    const server: Server = { latest: 1, required: { version: 1, pinned: false, needsPass: true }, down: false };
    await syncRequiredSkills({ call: cloud(server), home });
    assert.equal((await installsOfItem(skillId, home)).length, 0);
    const status = await requiredStatusOf("ada/review", [], home);
    assert.deepEqual([status?.teams, status?.version, status?.state], [["Alpha"], 1, "needs_pass"]);
    assert.match(status?.reason ?? "", /needs a pass/u);

    server.required = { version: 1, pinned: false, needsPass: false };
    await syncRequiredSkills({ call: cloud(server), home });
    server.required = null; server.latest = 2;
    await syncRequiredSkills({ call: cloud(server), home });
    const folder = (await installsOfItem(skillId, home))[0]!;
    assert.equal(await readFile(join(folder.path, "SKILL.md"), "utf8"), "version 1");
    assert.equal(await requiredStatusOf("ada/review", [skillId], home), null);
  });
});
