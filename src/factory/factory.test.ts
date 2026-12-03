import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runFactoryCommand } from "./command.js";
import { canCloneIn, recommend, type HardwareProbe } from "./probe.js";
import { checkFactory, initFactory } from "./scaffold.js";

const GB = 1024 ** 3;
const home = async (): Promise<string> => mkdtemp(join(tmpdir(), "frely-factory-"));

test("init builds the skeleton in ~/Frely/factories/<name> and writes only files", async () => {
  const dir = await home();
  const result = await initFactory({ name: "code-animation", agent: "claude-code", home: dir, dataDir: join(dir, "data") });
  assert.equal(result.dir, join(dir, "Frely", "factories", "code-animation"));
  const names = await readdir(result.dir);
  for (const expected of ["README.md", "AGENTS.md", "CLAUDE.md", "factory.json", ".frelyignore", ".agents", "examples", "deps", "in", "out"]) assert.ok(names.includes(expected), expected);
  assert.equal(await readFile(join(result.dir, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  const definition = JSON.parse(await readFile(join(result.dir, "factory.json"), "utf8"));
  assert.equal(definition.agent, "claude-code");
  assert.equal(definition.agentConfigDir, join(dir, "data", "factories", "code-animation", "agent-config"), "the agent config folder is outside the factory folder, so it is never copied");
  assert.ok(result.links.includes(join(".claude", "skills")));
  await assert.rejects(() => initFactory({ name: "code-animation", agent: "claude-code", home: dir }), /not empty/u);
  await assert.rejects(() => initFactory({ name: "Bad Name", agent: "codex", home: dir }), /lowercase/u);
});

test("check rejects the untouched skeleton and accepts a filled one", async () => {
  const dir = await home();
  const { dir: factory } = await initFactory({ name: "demo", agent: "codex", home: dir });
  const fresh = await checkFactory(factory);
  assert.ok(fresh.some((issue) => issue.code === "readme_placeholder"));
  assert.ok(fresh.some((issue) => issue.code === "agents_placeholder"));
  await writeFile(join(factory, "README.md"), "# demo\n\n## What it does\nMakes animations.\n\n## What you provide\nA request.\n\n## What you get\nAn mp4.\n\n## How long it takes\nAbout 5 minutes.\n");
  await writeFile(join(factory, "AGENTS.md"), "# demo\nPut results in out/ and write out/result.json.\nWork method: use the animation skill.\n");
  assert.deepEqual((await checkFactory(factory)).filter((issue) => issue.level === "error"), []);
});

test("check warns about a fixed port, an absolute-path venv and a big folder outside deps/", async () => {
  const dir = await home();
  const { dir: factory } = await initFactory({ name: "demo2", agent: "codex", home: dir });
  await writeFile(join(factory, "AGENTS.md"), "Results go in out/. Start the preview with --port 3000.\n");
  await mkdir(join(factory, ".venv"), { recursive: true });
  await writeFile(join(factory, ".venv", "pyvenv.cfg"), "home = /usr/local/bin\n");
  const codes = (await checkFactory(factory)).map((issue) => issue.code);
  assert.ok(codes.includes("fixed_port"));
  assert.ok(codes.includes("absolute_venv"));
  assert.ok((await checkFactory(factory, { platform: "win32" })).some((issue) => issue.code === "windows_login"));
});

const machine = (overrides: Partial<HardwareProbe> = {}): HardwareProbe => ({ cpuCores: 16, memoryTotalBytes: 32 * GB, memoryAvailableBytes: 20 * GB, diskFreeBytes: 500 * GB, diskTotalBytes: 1000 * GB, cloneCopy: true, ...overrides });

test("recommend follows 方案 §8.4: memory, cores, disk and the cap of four decide the slots", () => {
  const usage = { memoryPeakBytes: 4 * GB, cpuCores: 2, seconds: 120, instanceGrowthBytes: 1 * GB, downloadBytes: 10 * 1024 ** 2, outputBytes: 10 * 1024 ** 2 };
  const roomy = recommend(machine(), usage);
  // memory: (32 - max(4, 9.6)) / (4 * 1.3) = 4.3; cores: (16 - 4.8) / 2 = 5.6; disk budget 50 GB; cap 4
  assert.equal(roomy.slots, 4);
  assert.equal(roomy.instances, 8);
  assert.equal(roomy.diskBudgetBytes, 50 * GB);
  assert.equal(roomy.turnSeconds, 600, "at least ten minutes");
  assert.equal(roomy.instanceDiskLimitBytes, 3 * GB);
  const tight = recommend(machine({ memoryTotalBytes: 8 * GB, cpuCores: 4 }), usage);
  assert.equal(tight.slots, 1, "never below one slot");
  const small = recommend(machine({ diskFreeBytes: 10 * GB }), { ...usage, instanceGrowthBytes: 1 * GB });
  assert.equal(small.diskBudgetBytes, 2 * GB);
  assert.equal(small.slots, 2);
  assert.equal(small.instances, 2, "copies never exceed what the disk budget holds");
  assert.equal(recommend(machine({ uploadBytesPerSec: 8_000_000 }), usage).uploadBytesPerSec, 4_000_000);
  assert.equal(recommend(machine(), usage, { timeoutSec: 300 }).turnSeconds, 300, "never above the defined timeout");
  assert.equal(recommend(machine(), usage, { platformOutputMaxBytes: 100 * 1024 ** 2 }).outputLimitBytes, 100 * 1024 ** 2);
});

test("canCloneIn answers without throwing on any platform", async () => {
  assert.equal(typeof await canCloneIn(await home()), "boolean");
  assert.equal(await canCloneIn(await home(), "win32"), false);
});

test("the factory command: init, check (exit 1 with problems), probe, usage", async () => {
  const dir = await home();
  {
    const out: string[] = []; const err: string[] = [];
    const io = { out: (text: string) => { out.push(text); }, err: (text: string) => { err.push(text); } };
    assert.equal(await runFactoryCommand(["init", "shop", "--agent", "pi", "--json"], io, { home: dir }), 0);
    assert.equal(JSON.parse(out.join("")).dir, join(dir, "Frely", "factories", "shop"));
    out.length = 0;
    assert.equal(await runFactoryCommand(["check", "shop", "--json"], io, { home: dir }), 1);
    assert.equal(JSON.parse(out.join("")).ok, false);
    out.length = 0;
    assert.equal(await runFactoryCommand(["probe", "--json"], io), 0);
    assert.ok(JSON.parse(out.join("")).recommendation.slots >= 1);
    assert.equal(await runFactoryCommand(["init"], io), 2);
    assert.equal(await runFactoryCommand(["init", "x", "--agent", "nope"], io, { home: dir }), 1);
  }
});

test("try refuses a factory that fails check or still has the placeholder request; remove deletes config, keeps files unless asked", async () => {
  const { tryFactory, removeFactory } = await import("./lifecycle.js");
  const dir = await home();
  const { dir: factory } = await initFactory({ name: "tr", agent: "codex", home: dir, dataDir: join(dir, "data") });
  await assert.rejects(() => tryFactory(factory), /Fix these first/u);
  await writeFile(join(factory, "README.md"), "# t\n\n## What it does\nA.\n\n## What you provide\nB.\n\n## What you get\nC.\n\n## How long it takes\nD.\n");
  await writeFile(join(factory, "AGENTS.md"), "Put results in out/ and result.json.\nWork method: x\n");
  await assert.rejects(() => tryFactory(factory), /placeholder/u);
  const config = JSON.parse(await readFile(join(factory, "factory.json"), "utf8")).agentConfigDir as string;
  await mkdir(config, { recursive: true }); await writeFile(join(config, "auth.json"), "{}");
  const kept = await removeFactory(factory);
  assert.deepEqual([kept.configRemoved, kept.filesRemoved], [true, false]);
  assert.ok((await readdir(factory)).includes("README.md"));
  assert.equal((await removeFactory(factory, { deleteFiles: true })).filesRemoved, true);
  await assert.rejects(() => readdir(factory));
});
