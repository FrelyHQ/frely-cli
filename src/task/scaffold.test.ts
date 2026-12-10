import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTaskCommand, sandboxedTaskCommand } from "./command.js";
import { getDefinition } from "./definition.js";
import { canCloneIn, recommend, type HardwareProbe } from "./probe.js";
import { checkTaskFolder, scaffoldTask } from "./scaffold.js";

const GB = 1024 ** 3;
const home = async (): Promise<string> => mkdtemp(join(tmpdir(), "frely-scaffold-"));
/** Own XDG, tasks and work folders for one test: this file must not depend on the preload (bun test does not run its hooks). */
async function isolated(run: () => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "frely-iso-"));
  const keys = ["XDG_CONFIG_HOME", "FRELY_TASKS_DIR", "FRELY_WORK_DIR"] as const;
  const saved = keys.map((key) => process.env[key]);
  process.env.XDG_CONFIG_HOME = join(base, "config"); process.env.FRELY_TASKS_DIR = join(base, "tasks"); process.env.FRELY_WORK_DIR = join(base, "work");
  try { await run(); } finally { keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; }); }
}
const io = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (t: string) => { out.push(t); }, err: (t: string) => { err.push(t); }, interactive: false } }; };

test("scaffold builds the folder in ~/Frely/tasks/<name> and writes only files", async () => {
  const dir = await home();
  const result = await scaffoldTask({ name: "code-animation", agent: "claude-code", home: dir, dir: join(dir, "Frely", "tasks", "code-animation") });
  const names = await readdir(result.dir);
  for (const expected of ["README.md", "AGENTS.md", "CLAUDE.md", ".frelyignore", ".agents", "examples", "deps", "in", "out"]) assert.ok(names.includes(expected), expected);
  assert.ok(!names.includes("factory.json"));
  assert.equal(await readFile(join(result.dir, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  assert.ok(result.links.includes(join(".claude", "skills")));
  await assert.rejects(() => scaffoldTask({ name: "code-animation", agent: "claude-code", dir: result.dir }), /not empty/u);
  await assert.rejects(() => scaffoldTask({ name: "Bad Name", agent: "codex", home: dir }), /lowercase/u);
});

test("check rejects the untouched folder and accepts a filled one", async () => {
  const dir = await home();
  const { dir: folder } = await scaffoldTask({ name: "demo", agent: "codex", home: dir, dir: join(dir, "demo") });
  const fresh = await checkTaskFolder(folder);
  assert.ok(fresh.some((issue) => issue.code === "readme_placeholder"));
  assert.ok(fresh.some((issue) => issue.code === "agents_placeholder"));
  await writeFile(join(folder, "README.md"), "# demo\n\n## What it does\nMakes animations.\n\n## What you provide\nA request.\n\n## What you get\nAn mp4.\n\n## How long it takes\nAbout 5 minutes.\n");
  await writeFile(join(folder, "AGENTS.md"), "# demo\nPut results in out/ and write out/result.json.\nWork method: use the animation skill.\n");
  assert.deepEqual((await checkTaskFolder(folder)).filter((issue) => issue.level === "error"), []);
});

test("check warns about a fixed port, an absolute-path venv, a big folder outside deps/ and Windows login", async () => {
  const dir = await home();
  const { dir: folder } = await scaffoldTask({ name: "demo2", agent: "codex", home: dir, dir: join(dir, "demo2") });
  await writeFile(join(folder, "AGENTS.md"), "Results go in out/. Start the preview with --port 3000.\n");
  await mkdir(join(folder, ".venv"), { recursive: true });
  await writeFile(join(folder, ".venv", "pyvenv.cfg"), "home = /usr/local/bin\n");
  const codes = (await checkTaskFolder(folder)).map((issue) => issue.code);
  assert.ok(codes.includes("fixed_port") && codes.includes("absolute_venv"));
  assert.ok((await checkTaskFolder(folder, { platform: "win32" })).some((issue) => issue.code === "windows_login"));
});

const machine = (overrides: Partial<HardwareProbe> = {}): HardwareProbe => ({ cpuCores: 16, memoryTotalBytes: 32 * GB, memoryAvailableBytes: 20 * GB, diskFreeBytes: 500 * GB, diskTotalBytes: 1000 * GB, cloneCopy: true, ...overrides });

test("recommend follows 方案 §8.4", () => {
  const usage = { memoryPeakBytes: 4 * GB, cpuCores: 2, seconds: 120, instanceGrowthBytes: 1 * GB, downloadBytes: 10 * 1024 ** 2, outputBytes: 10 * 1024 ** 2 };
  const roomy = recommend(machine(), usage);
  assert.deepEqual([roomy.slots, roomy.instances, roomy.diskBudgetBytes, roomy.turnSeconds, roomy.instanceDiskLimitBytes], [4, 8, 50 * GB, 600, 3 * GB]);
  assert.equal(recommend(machine({ memoryTotalBytes: 8 * GB, cpuCores: 4 }), usage).slots, 1);
  const small = recommend(machine({ diskFreeBytes: 10 * GB }), usage);
  assert.deepEqual([small.diskBudgetBytes, small.slots, small.instances], [2 * GB, 2, 2]);
  assert.equal(recommend(machine({ uploadBytesPerSec: 8_000_000 }), usage).uploadBytesPerSec, 4_000_000);
  assert.equal(recommend(machine(), usage, { timeoutSec: 300 }).turnSeconds, 300);
  assert.equal(recommend(machine(), usage, { platformOutputMaxBytes: 100 * 1024 ** 2 }).outputLimitBytes, 100 * 1024 ** 2);
});

test("canCloneIn answers without throwing", async () => {
  assert.equal(typeof await canCloneIn(await home()), "boolean");
  assert.equal(await canCloneIn(await home(), "win32"), false);
});

test("task local add --agent without --cwd creates ~/Frely/tasks/<name> and registers it; --agent-config sets the config variable", () => isolated(async () => {
  const { io: ioa, out } = io();
  assert.equal(await runTaskCommand(["add", "shop", "--agent", "codex", "--agent-config", "/x/codex-shop"], ioa), 0, out.join(""));
  const definition = (await getDefinition("shop"))!;
  assert.equal(definition.cwd, join(process.env.FRELY_TASKS_DIR!, "shop"));
  assert.equal(definition.runner, "codex");
  assert.equal(definition.env.CODEX_HOME, "/x/codex-shop");
  assert.equal(definition.worktree, undefined, "a scaffolded folder is not a git worktree task");
  assert.ok((await readdir(definition.cwd)).includes("AGENTS.md"));
  const again = io();
  assert.equal(await runTaskCommand(["add", "shop", "--agent", "codex"], again.io), 1, "the folder is taken");
  const relative = io();
  assert.equal(await runTaskCommand(["add", "x", "--agent", "codex", "--agent-config", "rel/dir"], relative.io), 1);
}));

test("task local add --acp / --launch registers an agent task with its launch data", () => isolated(async () => {
  const { io: ioa, out } = io();
  assert.equal(await runTaskCommand(["add", "wb", "--acp", "frely-test-missing-acp-fixture --acp"], ioa), 0, out.join(""));
  const definition = (await getDefinition("wb"))!;
  assert.equal(definition.runner, "agent");
  assert.deepEqual(definition.launch, { kind: "acp", command: "frely-test-missing-acp-fixture --acp" });
  assert.match(out.join(""), /program: frely-test-missing-acp-fixture was not found/u);
  assert.ok((await readdir(definition.cwd)).includes("AGENTS.md"));
  const second = io();
  assert.equal(await runTaskCommand(["add", "bot", "--launch", "mybot -p", "--resume-args=--session {session}"], second.io), 0, second.out.join(""));
  assert.deepEqual((await getDefinition("bot"))!.launch, { kind: "command", command: "mybot -p", resumeArgs: "--session {session}" });
  const bad = io();
  assert.equal(await runTaskCommand(["add", "z", "--acp", "a", "--launch", "b"], bad.io), 1);
  assert.equal(await runTaskCommand(["add", "z", "--acp", "a", "--agent", "pi"], io().io), 1);
  assert.equal(await runTaskCommand(["add", "z", "--agent", "pi", "--resume-args=x"], io().io), 1);
}));

test("inside the command sandbox, add --agent creates the folder and a draft but registers nothing", () => isolated(async () => {
  const saved = process.env.SANDBOX_RUNTIME;
  process.env.SANDBOX_RUNTIME = "1";
  try {
    assert.equal(sandboxedTaskCommand("add", process.env, ["x", "--agent", "codex"]), undefined);
    assert.match(sandboxedTaskCommand("add", process.env, ["x", "--cwd", "/tmp"]) ?? "", /cannot run inside/u);
    const { io: ioa, out } = io();
    assert.equal(await runTaskCommand(["add", "drafty", "--agent", "pi"], ioa), 0);
    assert.match(out.join(""), /frely task local add --draft drafty/u);
    assert.equal(await getDefinition("drafty"), undefined);
    const draft = JSON.parse(await readFile(join(process.env.FRELY_TASKS_DIR!, "drafty", ".frely-draft.json"), "utf8"));
    assert.deepEqual(draft.args.slice(0, 3), ["drafty", "--agent", "pi"]);
  } finally { if (saved === undefined) delete process.env.SANDBOX_RUNTIME; else process.env.SANDBOX_RUNTIME = saved; }
}));

test("sharing with --workspace session checks the folder first, records the suggested capacity, and stopping ends the sessions", () => isolated(async () => {
  const { shareTask, unshareTask } = await import("./share.js");
  const { listTaskShares } = await import("./share-store.js");
  const { saveSession, newSession, listSessions } = await import("./sessions.js");
  const { sessionsDir } = await import("./session-trial.js");
  const { createSessionCopy } = await import("./session-copy.js");
  assert.equal(await runTaskCommand(["add", "shop", "--agent", "codex"], io().io), 0);
  const deps = { ask: async () => "yes", control: (async () => ({ register: async () => ({ id: "svcs_0123456789abcdef01234567" }) })) as never, installDaemon: async () => undefined, freePort: async () => 4321 };
  const options = { workspace: "session" as const, description: "", chargeMyCredit: true, interactive: true };
  await assert.rejects(() => shareTask("shop", options, () => undefined, deps), /Fix these before sharing/u);
  const folder = join(process.env.FRELY_TASKS_DIR!, "shop");
  await writeFile(join(folder, "README.md"), "# s\n\n## What it does\nA.\n\n## What you provide\nB.\n\n## What you get\nC.\n\n## How long it takes\nD.\n");
  await writeFile(join(folder, "AGENTS.md"), "Put results in out/ and result.json.\nWork method: x\n");
  const printed: string[] = [];
  const share = await shareTask("shop", options, (text) => printed.push(text), { ...deps, ask: async (question: string) => { printed.push(question); return "yes"; } });
  assert.ok(share.session !== undefined && share.session.slots >= 1 && share.session.dir === folder);
  assert.match(printed.join(""), /own copy of .*deleted when it ends/u);
  assert.equal((await listTaskShares())[0]!.session?.dir, folder);
  const copy = await createSessionCopy(folder, "ctx-9");
  await saveSession(sessionsDir(), newSession({ contextId: "ctx-9", task: "shop", buyer: "b", copyDir: copy.dir }));
  assert.equal(await unshareTask("shop"), true);
  assert.deepEqual(await listSessions(sessionsDir()), []);
  await assert.rejects(() => readdir(copy.dir));
}));
