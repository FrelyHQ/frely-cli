import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publicShareRefusal } from "../task/factory-config.js";
import { buildSandboxConfig, protectedWriteDenials, sensitiveReadPaths } from "./sandbox.js";
import { pathProtection } from "./protected-paths.js";
import { defaultWorkRoot, ensureWorkRoot, insideWorkRoot, instancesDir, worktreesDir, workRoot } from "./work-root.js";

async function withWorkDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const saved = process.env.FRELY_WORK_DIR;
  const dir = join(await mkdtemp(join(tmpdir(), "frely-work-")), ".work");
  process.env.FRELY_WORK_DIR = dir;
  try { return await run(dir); } finally { if (saved === undefined) delete process.env.FRELY_WORK_DIR; else process.env.FRELY_WORK_DIR = saved; }
}

test("the work root defaults to ~/Frely/.work and can be moved", async () => {
  const saved = process.env.FRELY_WORK_DIR;
  delete process.env.FRELY_WORK_DIR;
  try { if (process.env.XDG_CONFIG_HOME === undefined) assert.equal(workRoot(), defaultWorkRoot(homedir())); } finally { if (saved !== undefined) process.env.FRELY_WORK_DIR = saved; }
  await withWorkDir(async (dir) => {
    assert.equal(workRoot(), dir);
    assert.equal(instancesDir(), join(dir, "instances"));
    assert.equal(worktreesDir(), join(dir, "worktrees"));
    assert.ok(insideWorkRoot(join(dir, "worktrees", "a")));
    assert.ok(!insideWorkRoot(`${dir}-other`));
    await ensureWorkRoot();
    assert.ok((await stat(dir)).isDirectory());
  });
});

test("FrelyMCP commands and file tools cannot read or write the work root", async () => {
  await withWorkDir(async (dir) => {
    assert.ok(sensitiveReadPaths().includes(dir));
    assert.ok(sensitiveReadPaths(["ssh", "aws"]).includes(dir), "no grant opens it");
    assert.ok(protectedWriteDenials(["path:~/"]).includes(dir));
    const config = buildSandboxConfig("/work");
    assert.ok(config.filesystem?.denyRead?.includes(dir));
    assert.ok(config.filesystem?.denyWrite?.includes(dir));
    assert.equal(config.filesystem?.allowRead, undefined);
    const protection = pathProtection();
    assert.equal(protection.readBlocked(join(dir, "instances", "x", "file")), true);
    assert.equal(protection.writeBlocked(join(dir, "worktrees", "y")), true);
  });
});

test("a run inside the work root gets only its own folder back", async () => {
  await withWorkDir(async (dir) => {
    const own = join(dir, "worktrees", "run1");
    const config = buildSandboxConfig(own);
    assert.deepEqual(config.filesystem?.allowRead, [own]);
    assert.ok(config.filesystem?.allowWrite?.includes(own));
    assert.ok(config.filesystem?.denyRead?.includes(dir), "the rest of the work root stays hidden");
    assert.ok(!config.filesystem?.denyWrite?.includes(dir), "the write deny would otherwise beat allowWrite");
  });
});

test("factory runs confine reads to listed paths inside the home folder (D26)", () => {
  const session = join(homedir(), "Frely", ".work", "instances", "s1");
  const config = buildSandboxConfig(session, [], { confineHome: [session, join(homedir(), ".frely-factory-agent")] });
  assert.ok(config.filesystem?.denyRead?.includes(homedir()));
  assert.ok(config.filesystem?.allowRead?.includes(join(homedir(), ".frely-factory-agent")));
  assert.equal(buildSandboxConfig(session).filesystem?.denyRead?.includes(homedir()), false, "ordinary runs are not confined");
});

test("an agent on the owner's login is not shared with everyone (D2)", () => {
  const codex = { name: "t", runner: "codex" as const, env: {} };
  assert.match(publicShareRefusal(codex, "public") ?? "", /your own login/u);
  assert.equal(publicShareRefusal(codex, "team"), undefined);
  assert.equal(publicShareRefusal(codex, undefined), undefined);
  assert.equal(publicShareRefusal({ ...codex, env: { CODEX_HOME: "/x/factory-codex" } }, "public"), undefined);
  assert.equal(publicShareRefusal({ name: "s", runner: "script" as const, env: {} }, "public"), undefined);
});

test("ensureWorkRoot keeps the folder out of Spotlight on macOS", { skip: process.platform !== "darwin" }, async () => {
  await withWorkDir(async (dir) => { await ensureWorkRoot(); assert.equal(await readFile(join(dir, ".metadata_never_index"), "utf8"), ""); });
});
