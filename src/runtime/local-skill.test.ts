import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import {
  fitLocalSkillCapabilities, LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT, LocalSkillError, LocalSkillHub,
  normalizeLocalSkillScope,
  type LocalSkillAccess, type LocalSkillCapabilityMeta, type LocalSkillContext,
} from "./local-skill.js";
import { RelayMcpSession } from "./relay-mcp.js";

const OWNER: LocalSkillAccess = { global: "owner-default" };
const SHARED: LocalSkillAccess = { global: "off" };

interface Fixture {
  root: string;
  globalDir: string;
  denylistPath: string;
  hub: LocalSkillHub;
  workspace(name: string): Promise<string>;
  context(workspaces: string[], access?: LocalSkillAccess): LocalSkillContext;
}

async function fixture(options: { isProtected?: (path: string) => boolean } = {}): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "frely-local-skill-")));
  const globalDir = join(root, "home", ".agents", "skills");
  await mkdir(globalDir, { recursive: true });
  const denylistPath = join(root, "config", "local-skills.json");
  const hub = new LocalSkillHub({ globalSkillsDir: globalDir, denylistPath, ...(options.isProtected ? { isProtected: options.isProtected } : {}) });
  return {
    root,
    globalDir,
    denylistPath,
    hub,
    async workspace(name: string) {
      const path = join(root, name);
      await mkdir(path, { recursive: true });
      return path;
    },
    context: (workspaces, access = OWNER) => ({ workspaces, access }),
  };
}

/** Write `<base>/.agents/skills/<dir>/SKILL.md` (or `<base>/<dir>/SKILL.md` when base is a skills dir). */
async function skill(skillsDir: string, dir: string, frontmatter: string, body = "Do the thing.", files: Record<string, string> = {}): Promise<string> {
  const path = join(skillsDir, dir);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(path, name, ".."), { recursive: true });
    await writeFile(join(path, name), content);
  }
  return path;
}

const projectSkills = (project: string) => join(project, ".agents", "skills");

async function rejectsCode(promise: Promise<unknown>, code: string): Promise<LocalSkillError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LocalSkillError, `expected LocalSkillError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.match(error.message, new RegExp(`^${code}:`, "u"));
    return error;
  }
  assert.fail(`expected rejection with ${code}`);
}

test("list scans global and workspace-root skills, parsing only frontmatter", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  await skill(f.globalDir, "ego-browser", `name: ego-browser\ndescription: ${"browser ".repeat(100)}\nmetadata:\n  version: "2.3.0"\n  bootstrap: "true"`,
    "Run ego-browser skill.", { "references/guide.md": "guide", "scripts/run.sh": "echo hi" });
  await skill(projectSkills(ws), "deploy", "name: deploy\ndescription: Deploy this project\nversion: 1.2");
  await skill(projectSkills(join(ws, "nested")), "hidden-nested", "name: hidden-nested\ndescription: not enumerated without cwd");
  await mkdir(join(f.globalDir, "no-skill-md"), { recursive: true });

  const { skills, truncated } = await f.hub.list({}, f.context([ws]));
  assert.equal(truncated, undefined);
  assert.deepEqual(skills.map((s) => [s.name, s.scope]), [["deploy", "project"], ["ego-browser", "global"]]);
  const ego = skills.find((s) => s.name === "ego-browser")!;
  assert.equal(ego.description.length, 512);
  assert.equal(ego.version, "2.3.0");
  assert.equal(ego.bootstrap, true);
  assert.deepEqual(ego.files, ["references/guide.md", "scripts/run.sh"]);
  const deploy = skills.find((s) => s.name === "deploy")!;
  assert.equal(deploy.workspace, ws);
  assert.equal(deploy.project, ws);
  assert.equal(deploy.version, "1.2");

  const read = await f.hub.read({ name: "ego-browser", path: "references/guide.md" }, f.context([ws]));
  assert.equal(read.content, "guide");
  assert.equal(read.scope, "global");
});

test("cwd list walks up to the workspace root, nearest wins, shadowed stays readable", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  const app = join(ws, "packages", "app");
  await mkdir(app, { recursive: true });
  await skill(f.globalDir, "build", "name: build\ndescription: global build", "global body");
  await skill(projectSkills(ws), "build", "name: build\ndescription: root build", "root body");
  await skill(projectSkills(join(ws, "packages")), "build", "name: build\ndescription: packages build", "packages body");
  await skill(projectSkills(app), "build", "name: build\ndescription: app build", "app body");
  await skill(projectSkills(app), "only-app", "name: only-app\ndescription: nested only");

  const { skills } = await f.hub.list({ cwd: app }, f.context([ws]));
  const builds = skills.filter((s) => s.name === "build");
  assert.deepEqual(builds.map((s) => [s.description, s.shadowed ?? false]), [
    ["app build", false], ["packages build", true], ["root build", true], ["global build", true],
  ]);
  assert.ok(skills.some((s) => s.name === "only-app"));

  assert.match((await f.hub.read({ name: "build", cwd: app }, f.context([ws]))).content, /app body/u);
  assert.match((await f.hub.read({ name: "build", cwd: app, scope: "global" }, f.context([ws]))).content, /global body/u);
  assert.match((await f.hub.read({ name: "build", project: ws }, f.context([ws]))).content, /root body/u);
  // Without cwd the workspace root shadows global without ambiguity.
  assert.match((await f.hub.read({ name: "build" }, f.context([ws]))).content, /root body/u);
});

test("same name in two workspaces is ambiguous without a selector and lists candidates", async () => {
  const f = await fixture();
  const wsA = await f.workspace("a");
  const wsB = await f.workspace("b");
  await skill(projectSkills(wsA), "test", "name: test\ndescription: a", "a body");
  await skill(projectSkills(wsB), "test", "name: test\ndescription: b", "b body");

  const error = await rejectsCode(f.hub.read({ name: "test" }, f.context([wsA, wsB])), "skill_ambiguous");
  assert.ok(error.message.includes(`project|${wsA}`));
  assert.match(error.message, /workspace and\/or project/u);
  assert.match((await f.hub.read({ name: "test", workspace: wsB }, f.context([wsA, wsB]))).content, /b body/u);
  await rejectsCode(f.hub.read({ name: "test", workspace: join(f.root, "elsewhere") }, f.context([wsA, wsB])), "skill_forbidden");
  await rejectsCode(f.hub.read({ name: "missing" }, f.context([wsA, wsB])), "skill_not_found");
});

test("global skills are off without owner-default access, project skills still read", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  await skill(f.globalDir, "ego-browser", "name: ego-browser\ndescription: browser");
  await skill(projectSkills(ws), "deploy", "name: deploy\ndescription: deploy");

  for (const access of [SHARED, undefined]) {
    const context: LocalSkillContext = { workspaces: [ws], access };
    assert.deepEqual((await f.hub.list({}, context)).skills.map((s) => s.name), ["deploy"]);
    await rejectsCode(f.hub.read({ name: "ego-browser" }, context), "skill_not_found");
    await rejectsCode(f.hub.read({ name: "ego-browser", scope: "global" }, context), "skill_forbidden");
    assert.match((await f.hub.read({ name: "deploy" }, context)).content, /Do the thing/u);
  }
  await rejectsCode(f.hub.list({ cwd: join(f.root, "outside") }, f.context([ws])), "skill_forbidden");
});

test("symlink entries resolve outside for the owner, never for shared connections or protected paths", async () => {
  const protectedDir = join(await realpath(await mkdtemp(join(tmpdir(), "frely-local-skill-protected-"))), "vault");
  const f = await fixture({ isProtected: (path) => path === protectedDir || path.startsWith(protectedDir + sep) });
  const ws = await f.workspace("ws");
  const outside = join(f.root, "elsewhere", "ego-skills");
  await skill(join(f.root, "elsewhere"), "ego-skills", "name: ego-browser\ndescription: linked global", "linked body");
  await symlink(outside, join(f.globalDir, "ego-browser"), "dir");
  const sharedTarget = join(f.root, "shared-target");
  await skill(f.root, "shared-target", "name: linked\ndescription: linked project", "linked project body");
  await mkdir(projectSkills(ws), { recursive: true });
  await symlink(sharedTarget, join(projectSkills(ws), "linked"), "dir");
  await skill(join(protectedDir, ".."), "vault", "name: secret\ndescription: protected", "secret body");
  await symlink(protectedDir, join(f.globalDir, "secret"), "dir");

  const ownerList = await f.hub.list({}, f.context([ws]));
  assert.deepEqual(ownerList.skills.map((s) => s.name).sort(), ["ego-browser", "linked"]);
  assert.match((await f.hub.read({ name: "linked" }, f.context([ws]))).content, /linked project body/u);

  // Shared connection: global off and the project link out of the workspace is refused.
  const shared = f.context([ws], SHARED);
  assert.deepEqual((await f.hub.list({}, shared)).skills, []);
  await rejectsCode(f.hub.read({ name: "linked" }, shared), "skill_forbidden");

  // Owner with global skills turned off may still resolve project links outside.
  const ownerNoGlobal = f.context([ws], { global: "off", owner: true });
  assert.deepEqual((await f.hub.list({}, ownerNoGlobal)).skills.map((s) => s.name), ["linked"]);

  await rejectsCode(f.hub.read({ name: "secret" }, f.context([ws])), "skill_forbidden");
});

test("sub-file reads stay confined to the resolved skill directory", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  const dir = await skill(projectSkills(ws), "docs", "name: docs\ndescription: docs", "body", { "references/a.md": "a" });
  await writeFile(join(f.root, "outside.md"), "outside");
  await symlink(join(f.root, "outside.md"), join(dir, "references", "escape.md"));

  assert.equal((await f.hub.read({ name: "docs", path: "references/a.md" }, f.context([ws]))).content, "a");
  await rejectsCode(f.hub.read({ name: "docs", path: "../outside.md" }, f.context([ws])), "skill_path_escape");
  await rejectsCode(f.hub.read({ name: "docs", path: "references/escape.md" }, f.context([ws])), "skill_path_escape");
  await rejectsCode(f.hub.read({ name: "docs", path: join(f.root, "outside.md") }, f.context([ws])), "skill_path_escape");
  await rejectsCode(f.hub.read({ name: "docs", path: "references/missing.md" }, f.context([ws])), "skill_not_found");
});

test("denylist and disable-model-invocation hide skills and refuse reads", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  await skill(f.globalDir, "keep", "name: keep\ndescription: keep");
  await skill(f.globalDir, "banned", "name: banned\ndescription: banned");
  await skill(f.globalDir, "quiet", "name: quiet\ndescription: quiet\ndisable-model-invocation: true");
  await skill(projectSkills(ws), "keep", "name: keep\ndescription: project keep", "project keep body");
  await mkdir(join(f.denylistPath, ".."), { recursive: true });
  await writeFile(f.denylistPath, JSON.stringify({ disabled: ["banned", `global|keep`] }));

  const { skills } = await f.hub.list({}, f.context([ws]));
  assert.deepEqual(skills.map((s) => [s.name, s.scope]), [["keep", "project"]]);
  await rejectsCode(f.hub.read({ name: "banned" }, f.context([ws])), "skill_disabled");
  await rejectsCode(f.hub.read({ name: "quiet" }, f.context([ws])), "skill_disabled");
  await rejectsCode(f.hub.read({ name: "keep", scope: "global" }, f.context([ws])), "skill_disabled");
  assert.match((await f.hub.read({ name: "keep" }, f.context([ws]))).content, /project keep body/u);

  // A corrupted owner config fails closed instead of silently re-enabling skills.
  await writeFile(f.denylistPath, "{not json");
  assert.deepEqual((await f.hub.list({}, f.context([ws]))).skills, []);
  await rejectsCode(f.hub.read({ name: "keep" }, f.context([ws])), "skill_disabled");
});

test("list is capped at 64 and oversized files are refused on read", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  for (let i = 0; i < 70; i++) {
    await skill(f.globalDir, `skill-${String(i).padStart(2, "0")}`, `name: skill-${String(i).padStart(2, "0")}\ndescription: s${i}`);
  }
  const listed = await f.hub.list({}, f.context([ws]));
  assert.equal(listed.skills.length, 64);
  assert.equal(listed.truncated, true);

  await skill(projectSkills(ws), "huge", "name: huge\ndescription: huge", "x".repeat(300 * 1024));
  await rejectsCode(f.hub.read({ name: "huge" }, f.context([ws])), "skill_too_large");
});

test("capability names cover global and workspace roots only, fitted deterministically to the frame", async () => {
  const f = await fixture();
  const wsA = await f.workspace("a");
  const wsB = await f.workspace("b");
  await skill(f.globalDir, "zeta", "name: zeta\ndescription: z");
  await skill(f.globalDir, "alpha", "name: alpha\ndescription: a");
  await skill(f.globalDir, "quiet", "name: quiet\ndescription: q\ndisable-model-invocation: true");
  await skill(projectSkills(wsA), "deploy", "name: deploy\ndescription: d");
  await skill(projectSkills(join(wsA, "nested")), "nested-only", "name: nested-only\ndescription: n");
  await skill(projectSkills(wsB), "test", "name: test\ndescription: t");

  const names = await f.hub.capabilityNames([wsA, wsB]);
  assert.deepEqual(names.localSkills, ["alpha", "zeta"]);
  assert.deepEqual(names.localProjectSkills, { [wsA]: ["deploy"], [wsB]: ["test"] });
  // Meta mirrors the name lists (global by name, then workspaces in
  // registration order), with four-source scope and workspace attribution.
  assert.deepEqual(names.localSkillMeta, [
    { name: "alpha", description: "a", scope: "device-global" },
    { name: "zeta", description: "z", scope: "device-global" },
    { name: "deploy", description: "d", scope: "device-project", workspace: wsA },
    { name: "test", description: "t", scope: "device-project", workspace: wsB },
  ]);

  const full = fitLocalSkillCapabilities(names, 4096);
  assert.equal(full.localSkill, 1);
  assert.deepEqual(full.localSkillMeta, names.localSkillMeta);
  assert.equal(full.localSkillMetaTruncated, undefined);
  assert.equal(full.localSkillsTruncated, undefined);

  const many = {
    localSkills: Array.from({ length: 40 }, (_, i) => `global-${String(i).padStart(2, "0")}`),
    localProjectSkills: { [wsA]: Array.from({ length: 40 }, (_, i) => `a-${String(i).padStart(2, "0")}`), [wsB]: ["b-00"] },
  };
  const fitted = fitLocalSkillCapabilities(many, 512);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 512);
  assert.equal(fitted.localSkillsTruncated, true);
  // Deterministic: global names in order first, then workspaces in registration order.
  const keptGlobal = fitted.localSkills as string[];
  assert.deepEqual(keptGlobal, many.localSkills.slice(0, keptGlobal.length));
  assert.deepEqual(fitLocalSkillCapabilities(many, 512), fitted);
});

test("capability meta caps and flattens descriptions, dedupes by name, and hides blocked skills", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  await skill(f.globalDir, "long", `name: long\ndescription: ${"word ".repeat(120)}`);
  await skill(f.globalDir, "emoji", `name: emoji\ndescription: ${"\u{1F600}".repeat(300)}`);
  await skill(f.globalDir, "multi", "name: multi\ndescription: |\n  first line\n  second   line");
  await skill(f.globalDir, "quiet", "name: quiet\ndescription: q\ndisable-model-invocation: true");
  await skill(projectSkills(ws), "deploy", "name: deploy\ndescription: Deploy it");
  // Same frontmatter name from two directories: one meta entry, matching the deduped name list.
  await skill(projectSkills(ws), "deploy-copy", "name: deploy\ndescription: Deploy it too");

  const names = await f.hub.capabilityNames([ws]);
  assert.deepEqual(names.localSkills, ["emoji", "long", "multi"]);
  assert.deepEqual(names.localProjectSkills, { [ws]: ["deploy"] });
  const meta = new Map(names.localSkillMeta.map((entry) => [entry.name, entry]));
  assert.equal(meta.size, names.localSkillMeta.length);
  assert.equal([...meta.get("long")!.description].length, LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT);
  assert.equal([...meta.get("emoji")!.description].length, LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT);
  assert.equal(meta.get("multi")!.description, "first line second line");
  assert.equal(meta.get("multi")!.scope, "device-global");
  assert.equal(meta.get("deploy")!.scope, "device-project");
  assert.equal(meta.get("deploy")!.workspace, ws);
  assert.equal(meta.has("quiet"), false);
});

test("capability fit shortens meta descriptions, then drops meta, and only then drops names", () => {
  const meta: LocalSkillCapabilityMeta[] = Array.from({ length: 10 }, (_, i) => ({
    name: `skill-${String(i).padStart(2, "0")}`,
    description: "d".repeat(256),
    scope: "device-global" as const,
  }));
  const names = { localSkills: meta.map((entry) => entry.name), localProjectSkills: {}, localSkillMeta: meta };
  const size = (report: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(report));

  const full = fitLocalSkillCapabilities(names, 100_000);
  assert.equal(full.localSkillMetaTruncated, undefined);
  assert.equal((full.localSkillMeta as LocalSkillCapabilityMeta[])[0]!.description.length, 256);
  // Fitting never mutates the caller's meta.
  assert.equal(meta[0]!.description.length, 256);

  // Room for every entry at the 128 step but not at 256: all entries survive, shortened.
  const shortened = fitLocalSkillCapabilities(names, size(full) - 10 * 100);
  assert.ok(size(shortened) <= size(full) - 10 * 100);
  assert.equal(shortened.localSkillMetaTruncated, true);
  assert.equal(shortened.localSkillsTruncated, undefined);
  assert.deepEqual(shortened.localSkills, names.localSkills);
  const shortenedMeta = shortened.localSkillMeta as LocalSkillCapabilityMeta[];
  assert.equal(shortenedMeta.length, 10);
  assert.ok(shortenedMeta.every((entry) => entry.description.length === 128));

  // Tight: meta entries drop from the end before any name does.
  const tight = fitLocalSkillCapabilities(names, 512);
  assert.ok(size(tight) <= 512);
  assert.equal(tight.localSkillMetaTruncated, true);
  assert.equal(tight.localSkillsTruncated, undefined);
  assert.deepEqual(tight.localSkills, names.localSkills);
  const tightMeta = tight.localSkillMeta as LocalSkillCapabilityMeta[];
  assert.deepEqual(tightMeta.map((entry) => entry.name), names.localSkills.slice(0, tightMeta.length));

  // Very tight: once meta is gone, names drop exactly as they did before meta existed.
  const tiny = fitLocalSkillCapabilities(names, 160);
  assert.ok(size(tiny) <= 160);
  assert.deepEqual(tiny.localSkillMeta, []);
  assert.equal(tiny.localSkillMetaTruncated, true);
  assert.equal(tiny.localSkillsTruncated, true);
  const tinyNames = tiny.localSkills as string[];
  assert.deepEqual(tinyNames, names.localSkills.slice(0, tinyNames.length));

  // Name-only input (older callers) keeps the old report shape: no meta fields at all.
  const legacy = fitLocalSkillCapabilities({ localSkills: ["alpha"], localProjectSkills: {} }, 4096);
  assert.deepEqual(legacy, { localSkill: 1, localSkills: ["alpha"], localProjectSkills: {} });
});

test("deviceScope rides list/read and device-global/device-project work as read selectors", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  await skill(f.globalDir, "build", "name: build\ndescription: global build", "global body");
  await skill(projectSkills(ws), "build", "name: build\ndescription: project build", "project body");

  const { skills } = await f.hub.list({}, f.context([ws]));
  assert.deepEqual(skills.map((s) => [s.scope, s.deviceScope]), [
    ["project", "device-project"],
    ["global", "device-global"],
  ]);

  const global = await f.hub.read({ name: "build", scope: "device-global" }, f.context([ws]));
  assert.match(global.content, /global body/u);
  assert.equal(global.scope, "global");
  assert.equal(global.deviceScope, "device-global");
  const project = await f.hub.read({ name: "build", scope: "device-project" }, f.context([ws]));
  assert.match(project.content, /project body/u);
  assert.equal(project.deviceScope, "device-project");
  // Legacy spellings keep working, and references read through the new selector too.
  assert.match((await f.hub.read({ name: "build", scope: "global" }, f.context([ws]))).content, /global body/u);
  await rejectsCode(
    f.hub.read({ name: "build", scope: "device-global", workspace: ws }, f.context([ws])),
    "skill_forbidden",
  );
  assert.equal(normalizeLocalSkillScope(undefined), undefined);
  assert.equal(normalizeLocalSkillScope("device-project"), "project");
  assert.throws(() => normalizeLocalSkillScope("frely-global"), /skill_forbidden/u);
});

test("local_skill tool rides the relay session; an absent envelope field keeps global skills off", async () => {
  const f = await fixture();
  const ws = await f.workspace("ws");
  await skill(f.globalDir, "ego-browser", "name: ego-browser\ndescription: browser", "global body");
  await skill(projectSkills(ws), "deploy", "name: deploy\ndescription: deploy", "project body");
  const session = await RelayMcpSession.create(ws, { localSkill: f.hub });
  type Reply = { result?: { tools?: Array<{ name: string; description?: string }>; content?: Array<{ text: string }>; isError?: boolean } };
  const rpc = (id: number, method: string, params: unknown, access?: LocalSkillAccess) =>
    session.execute({ jsonrpc: "2.0", id, method, params }, `relay_request_${id}_xxxxxxxx`, undefined, undefined, access) as Promise<Reply>;
  try {
    await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const tools = (await rpc(2, "tools/list", {})).result?.tools ?? [];
    const tool = tools.find((item) => item.name === "local_skill");
    assert.ok(tool, "local_skill is listed");
    assert.match(tool.description ?? "", /before operating an app or browser/u);
    assert.match(tool.description ?? "", /guidance data only/u);
    const scopeEnum = (tool as { inputSchema?: { properties?: { scope?: { enum?: string[] } } } })
      .inputSchema?.properties?.scope?.enum;
    assert.deepEqual(scopeEnum, ["global", "project", "device-global", "device-project"]);

    const call = async (id: number, args: Record<string, unknown>, access?: LocalSkillAccess) =>
      rpc(id, "tools/call", { name: "local_skill", arguments: args }, access);
    // Older relay: no localSkillAccess on the frame, global skills stay off.
    const offList = JSON.parse((await call(3, { action: "list" })).result!.content![0]!.text) as { skills: Array<{ name: string }> };
    assert.deepEqual(offList.skills.map((s) => s.name), ["deploy"]);
    const denied = await call(4, { action: "read", name: "ego-browser", scope: "global" });
    assert.equal(denied.result?.isError, true);
    assert.match(denied.result?.content?.[0]?.text ?? "", /^skill_forbidden:/u);

    const onList = JSON.parse((await call(5, { action: "list", cwd: ws }, OWNER)).result!.content![0]!.text) as { skills: Array<{ name: string }> };
    assert.deepEqual(onList.skills.map((s) => s.name).sort(), ["deploy", "ego-browser"]);
    const read = JSON.parse((await call(6, { action: "read", name: "ego-browser" }, OWNER)).result!.content![0]!.text) as { content: string; scope: string; deviceScope: string };
    assert.match(read.content, /global body/u);
    assert.equal(read.scope, "global");
    assert.equal(read.deviceScope, "device-global");
    // The four-source selector spelling reaches the same skill through the tool.
    const alias = JSON.parse((await call(7, { action: "read", name: "ego-browser", scope: "device-global" }, OWNER)).result!.content![0]!.text) as { content: string };
    assert.match(alias.content, /global body/u);
    const badScope = await call(8, { action: "read", name: "ego-browser", scope: "frely-global" }, OWNER);
    assert.equal(badScope.result?.isError, true);
  } finally {
    await session.close();
  }
});
