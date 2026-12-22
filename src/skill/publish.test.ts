import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CloudItemError } from "./cloud-item.js";
import { buildZip, packageSkillFolder, publishSkillFolder } from "./publish.js";

async function skillFolder(extra: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "frely-publish-"));
  const folder = join(root, "demo");
  await mkdir(join(folder, "references"), { recursive: true });
  await writeFile(join(folder, "SKILL.md"), "---\nname: demo\ndescription: A demo Skill.\n---\n\n# Demo\n");
  await writeFile(join(folder, "references", "a.md"), "alpha");
  for (const [path, content] of Object.entries(extra)) {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  return folder;
}
const cleanup = (folder: string) => rm(join(folder, ".."), { recursive: true, force: true });

test("packaging keeps the Skill and leaves out dotfiles, project configuration, caches and dependencies", async () => {
  const folder = await skillFolder({ ".agents/.cache/x.md": "cache", "skills-config/demo/config.yaml": "secret", "node_modules/p/i.js": "x", ".env": "KEY=1", "scripts/run.mjs": "export {}" });
  try {
    const packaged = await packageSkillFolder(folder);
    assert.deepEqual(packaged.files.map((file) => file.path), ["SKILL.md", "references/a.md", "scripts/run.mjs"]);
    assert.equal(packaged.name, "demo");
    assert.equal(packaged.description, "A demo Skill.");
  } finally { await cleanup(folder); }
});

test("a folder without SKILL.md, a name, or with a symlink or oversized file is refused before any upload", async () => {
  const folder = await skillFolder();
  try {
    await writeFile(join(folder, "SKILL.md"), "no frontmatter");
    await assert.rejects(packageSkillFolder(folder), /needs frontmatter with a name/u);
    await writeFile(join(folder, "SKILL.md"), "---\nname: demo\n---\n");
    await writeFile(join(folder, "big.md"), "x".repeat(64 * 1024 * 1024 + 1));
    await assert.rejects(packageSkillFolder(folder), (error: unknown) => error instanceof CloudItemError && /at most/u.test(error.message));
    await rm(join(folder, "big.md"));
    await symlink("/etc/hostname", join(folder, "link.md"));
    await assert.rejects(packageSkillFolder(folder), /symbolic link/u);
    await assert.rejects(packageSkillFolder(join(folder, "missing")), /is not a folder/u);
  } finally { await cleanup(folder); }
});

test("the zip is a real archive any unzip tool reads", async () => {
  const folder = await skillFolder();
  try {
    const zip = buildZip((await packageSkillFolder(folder)).files);
    const file = join(folder, "..", "out.zip");
    await writeFile(file, zip);
    if (process.platform === "win32") {
      // The Windows runner ships bsdtar but does not always put unzip on PATH.
      const extract = join(folder, "..", "extracted");
      await mkdir(extract);
      execFileSync("tar.exe", ["-xf", file, "-C", extract]);
      assert.equal(await readFile(join(extract, "references", "a.md"), "utf8"), "alpha");
      return;
    }
    const listing = execFileSync("unzip", ["-t", file], { encoding: "utf8" });
    assert.match(listing, /No errors detected/u);
    assert.equal(execFileSync("unzip", ["-p", file, "references/a.md"], { encoding: "utf8" }), "alpha");
  } finally { await cleanup(folder); }
});

test("publish sends one skills.publish call with the slug, description, package and premium paths", async () => {
  const folder = await skillFolder({ "premium/p.md": "paid" });
  try {
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const result = await publishSkillFolder({
      folder, slug: "demo-skill", premium: ["premium/"],
      call: async (name, input) => { calls.push({ name, input }); return { installName: "frely/demo-skill", version: 2, created: false, unchanged: false, hasScripts: false, fileCount: 3, notices: ["n"] }; },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "skills.publish");
    assert.equal(calls[0]!.input.kind, "skill");
    assert.equal(calls[0]!.input.slug, "demo-skill");
    assert.equal(calls[0]!.input.displayName, "demo");
    assert.equal(calls[0]!.input.description, "A demo Skill.");
    assert.deepEqual(calls[0]!.input.premiumPaths, ["premium/"]);
    assert.match(String(calls[0]!.input.packageBase64), /^[A-Za-z0-9+/]+={0,2}$/u);
    assert.deepEqual([result.installName, result.version], ["frely/demo-skill", 2]);
  } finally { await cleanup(folder); }
});

test("the slug defaults to the Skill name, and bad slugs and premium paths fail locally", async () => {
  const folder = await skillFolder();
  try {
    const seen: unknown[] = [];
    await publishSkillFolder({ folder, call: async (_name, input) => { seen.push(input.slug); return { version: 1 }; } });
    assert.deepEqual(seen, ["demo"]);
    await assert.rejects(publishSkillFolder({ folder, slug: "Bad_Slug", call: async () => ({}) }), /slug/u);
    await assert.rejects(publishSkillFolder({ folder, premium: ["nope.md"], call: async () => ({}) }), /matches no file/u);
    await assert.rejects(publishSkillFolder({ folder, premium: ["SKILL.md"], call: async () => ({}) }), /always free/u);
    assert.equal(seen.length, 1);
  } finally { await cleanup(folder); }
});

test("packaging refuses _raw, *.local.yaml and identity-number-shaped text before any upload, naming the file only", async () => {
  for (const extra of [
    { "_raw/notes.md": "working data" },
    { "secrets.local.yaml": "id_number: x" },
    { "data.local.yml": "x: 1" },
    { "references/leak.md": "applicant 110101199003077758 on file" },
  ]) {
    const folder = await skillFolder(extra);
    try {
      await assert.rejects(packageSkillFolder(folder), (error: unknown) =>
        error instanceof CloudItemError && /must not be published|identity number/u.test(error.message)
        && !error.message.includes("110101199003077758"));
    } finally { await cleanup(folder); }
  }
  // An ordinary long number that is not identity-shaped (bad region / impossible date) still packages.
  const folder = await skillFolder({ "references/ids.md": "order 990101199003077758, batch 110101199013077758" });
  try { assert.ok((await packageSkillFolder(folder)).files.length > 0); } finally { await cleanup(folder); }
});

test("publish reads metadata.frely for the slug and embeds config.schema.json verbatim as manifest.config", async () => {
  const folder = await skillFolder({
    "config.schema.json": JSON.stringify({ fields: [{ name: "owner_name", sensitivity: "private", required: true, suggestedScope: "global", description: "Owner" }] }),
  });
  try {
    await writeFile(join(folder, "SKILL.md"),
      "---\nname: demo\ndescription: A demo Skill.\nmetadata:\n  frely:\n    ref: ada/demo-skill\n    channel: beta\n---\n\n# Demo\n");
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const call = async (name: string, input: Record<string, unknown>) => {
      calls.push({ name, input });
      return { installName: "ada/demo-skill", version: 1, created: true, unchanged: false, hasScripts: false, fileCount: 3, notices: [] };
    };
    const result = await publishSkillFolder({ folder, manifest: { permissions: { network: { domains: ["example.com"], telemetry: false } } }, call });
    assert.equal(result.slug, "demo-skill");
    assert.deepEqual(calls[0]!.input.manifest, {
      permissions: { network: { domains: ["example.com"], telemetry: false } },
      config: { fields: [{ name: "owner_name", sensitivity: "private", required: true, suggestedScope: "global", description: "Owner" }] },
    });
    await assert.rejects(publishSkillFolder({ folder, slug: "other", call }), /metadata\.frely\.ref ada\/demo-skill/u);
  } finally { await cleanup(folder); }
});

test("publish without identity or config schema sends no manifest, keeping the previous declaration", async () => {
  const folder = await skillFolder();
  try {
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    await publishSkillFolder({
      folder,
      call: async (name, input) => { calls.push({ name, input }); return { installName: "ada/demo", version: 1, created: true, unchanged: false, hasScripts: false, fileCount: 2, notices: [] }; },
    });
    assert.equal(calls[0]!.input.slug, "demo");
    assert.equal("manifest" in calls[0]!.input, false);
  } finally { await cleanup(folder); }
});
