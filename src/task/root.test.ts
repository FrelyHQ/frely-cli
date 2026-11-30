import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { runTaskCommand, type TaskIo } from "./command.js";
import { buildDefinition, buildSchedule, getDefinition, saveDefinition, taskHash } from "./definition.js";
import { startTask, TaskError, waitForTaskRun, type ManagerDeps } from "./manager.js";
import { controlLocalTask, localTasksReport, LOCAL_TASK_REPORT_FIELDS } from "./report.js";
import { approveShell, revokeShell, rootNotApprovedMessage, rootScriptPath, rootScriptText, sudoersLine, sudoersPath, type PrivilegedStep } from "./root.js";
import { shareRefusal, shareTask } from "./share.js";
import { executeTaskRun } from "./worker.js";

const posix = process.platform === "linux" || process.platform === "darwin" ? false : "Root tasks are for macOS and Linux.";
let root: string;
let cwd: string;
let pinned: string;
let previousSandbox: string | undefined;
let previousConfig: string | undefined;

before(async () => { root = await mkdtemp(join(tmpdir(), "frely-root-")); previousSandbox = process.env.FRELY_SANDBOX; process.env.FRELY_SANDBOX = "off"; });
after(async () => { if (previousSandbox === undefined) delete process.env.FRELY_SANDBOX; else process.env.FRELY_SANDBOX = previousSandbox; await rm(root, { recursive: true, force: true }); });
beforeEach(async () => {
  previousConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(root, "config-"));
  cwd = await mkdtemp(join(root, "work-"));
  pinned = await mkdtemp(join(root, "pinned-"));
});

const platform = process.platform === "darwin" ? "darwin" : "linux";
const HASH = "ab".repeat(32);
function io(interactive = true): TaskIo & { text: string; errors: string } {
  const sink = { text: "", errors: "", interactive, out(text: string) { sink.text += text; }, err(text: string) { sink.errors += text; } };
  return sink;
}
/** The privileged step with root faked: it only records the text and, for an approval, drops the pinned copy where the worker looks. */
function fakeRoot(log: string[], name: string, hash: string, command: string): PrivilegedStep {
  return async (shell) => { log.push(shell); if (shell.includes("mktemp")) { const path = rootScriptPath(name, hash, platform, pinned); await writeFile(path, rootScriptText(command), { mode: 0o755 }); } };
}

test("a task that is not a root task keeps its hash, and root changes it", { skip: posix }, () => {
  const base = { runner: "script" as const, command: "echo hi", cwd: "/tmp", network: ["b.example.com", "a.example.com"], env: { B: "2", A: "1" }, timeoutSec: 60 };
  const legacy = JSON.stringify({ runner: "script", command: "echo hi", cwd: "/tmp", network: ["a.example.com", "b.example.com"], env: { A: "1", B: "2" }, timeoutSec: 60, model: null, fallbackModels: [], worktree: false });
  assert.equal(taskHash(base), createHash("sha256").update(legacy).digest("hex"));
  assert.equal(taskHash({ ...base, root: false }), taskHash(base));
  assert.notEqual(taskHash({ ...base, root: true }), taskHash(base));
  const plain = buildDefinition({ name: "plain", command: "echo hi", cwd: "/tmp" });
  const rooted = buildDefinition({ name: "plain", command: "echo hi", cwd: "/tmp", root: true });
  assert.equal(rooted.root, true);
  assert.notEqual(rooted.hash, plain.hash);
  assert.ok(!("root" in plain));
});

test("root is refused with env, sites, models, keep-alive, worktree and agents", { skip: posix }, () => {
  const input = { name: "r", command: "echo hi", cwd: "/tmp", root: true };
  assert.throws(() => buildDefinition({ ...input, env: { A: "1" } }), /--env/u);
  assert.throws(() => buildDefinition({ ...input, network: ["example.com"] }), /--net/u);
  assert.throws(() => buildDefinition({ ...input, model: "m" }), /--model/u);
  assert.throws(() => buildDefinition({ ...input, fallbackModels: ["m"] }), /--model/u);
  assert.throws(() => buildDefinition({ ...input, keepAlive: {} }), /--keep-alive/u);
  assert.throws(() => buildDefinition({ ...input, worktree: true }), /worktree/u);
  assert.throws(() => buildDefinition({ ...input, runner: "pi" }), /plain script/u);
});

test("the privileged approval text pins the script, the rule and the order of steps", { skip: posix }, async () => {
  const command = "echo 'it''s' \"quoted\"\nexit 0";
  const text = approveShell({ name: "fix-it", hash: HASH, command, uid: 501 }, "darwin");
  const spaced = "/Library/Application Support/Frely/root-tasks/fix-it-" + HASH + ".sh";
  assert.equal(rootScriptPath("fix-it", HASH, "darwin"), spaced);
  assert.equal(rootScriptPath("fix-it", HASH, "linux"), `/usr/local/lib/frely/root-tasks/fix-it-${HASH}.sh`);
  assert.equal(sudoersPath("fix-it"), "/etc/sudoers.d/frely-task-fix-it");
  assert.ok(text.includes(`NEW='${spaced}'`));
  assert.ok(text.includes(`RULE='/etc/sudoers.d/frely-task-fix-it'`));
  assert.ok(text.includes(String.raw`#501 ALL=(root) NOPASSWD: /Library/Application\ Support/Frely/root-tasks/fix-it-${HASH}.sh ""`));
  const body = /printf %s '([A-Za-z0-9+/=]+)' \| \$DECODE/u.exec(text)![1]!;
  assert.equal(Buffer.from(body, "base64").toString("utf8"), `#!/bin/sh\n${command}\n`);
  assert.ok(!text.includes("/tmp"), "no user-writable path is used");
  const order = ["mv -f \"$T\" \"$NEW\"", "visudo -cf \"$S\"", "mv -f \"$S\" \"$RULE\"", "rm -f \"$OLD\""].map((part) => text.indexOf(part));
  assert.ok(order.every((at) => at > 0) && order.every((at, index) => index === 0 || at > order[index - 1]!), `script, visudo, rule, old copies in that order: ${order}`);
  assert.ok(text.includes(`'/Library/Application Support/Frely/root-tasks/fix-it-'${"[0-9a-f]".repeat(64)}'.sh'`));
  assert.ok(text.includes("/etc/.frely-sudoers.XXXXXX") && !text.includes("/etc/sudoers.d/.") );
  assert.equal(spawnSync("sh", ["-n", "-c", text]).status, 0, "the text is valid shell");
  assert.equal(sudoersLine(1000, "/usr/local/lib/frely/root-tasks/a.sh"), '#1000 ALL=(root) NOPASSWD: /usr/local/lib/frely/root-tasks/a.sh ""');
  assert.throws(() => sudoersLine(0, "/x"), /normal user/u);
  assert.throws(() => approveShell({ name: "Bad Name", hash: HASH, command: "x", uid: 5 }, "linux"), /Invalid task name/u);
  assert.throws(() => approveShell({ name: "ok", hash: "zz", command: "x", uid: 5 }, "linux"), /Invalid definition hash/u);
  const revoke = revokeShell("fix-it", "linux");
  assert.ok(revoke.includes("rm -f '/etc/sudoers.d/frely-task-fix-it'") && revoke.includes("'/usr/local/lib/frely/root-tasks/fix-it-'"));
  assert.equal(spawnSync("sh", ["-n", "-c", revoke]).status, 0);
});

test("the approval text really writes the script and rule when run (root faked by a sandboxed copy of the paths)", { skip: posix || process.platform !== "linux" }, async () => {
  // The same text, with the fixed folders swapped for temp ones and the root-only steps (chown to root, visudo) stubbed, to check the shell logic itself.
  const dir = join(root, "rt-dir"), etc = join(root, "etc");
  await mkdir(etc, { recursive: true });
  const command = "echo 'x y' && id -u";
  const text = approveShell({ name: "demo", hash: HASH, command, uid: 1234 }, "linux", dir)
    .replaceAll("/etc/.frely-sudoers.XXXXXX", `${etc}/.frely-sudoers.XXXXXX`).replaceAll("/etc/sudoers.d/frely-task-demo", `${etc}/frely-task-demo`)
    .replace(/chown 0:0 /gu, "true ");
  const stubs = join(root, "stubs");
  await mkdir(stubs, { recursive: true });
  await writeFile(join(stubs, "visudo"), "#!/bin/sh\ngrep -q 'NOPASSWD' \"$2\"\n", { mode: 0o755 });
  const old = join(dir, `demo-${"cd".repeat(32)}.sh`), other = join(dir, `demo-x-${"cd".repeat(32)}.sh`);
  await mkdir(dir, { recursive: true });
  await writeFile(old, "old"); await writeFile(other, "other task");
  // PATH is forced to the root path inside the text, so put the stub first by rewriting that line.
  const run = spawnSync("sh", ["-c", text.replace(/PATH='[^']*'/u, `PATH='${stubs}:/usr/bin:/bin'`)], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const file = rootScriptPath("demo", HASH, "linux", dir);
  assert.equal(await readFile(file, "utf8"), `#!/bin/sh\n${command}\n`);
  assert.equal(spawnSync("sh", [file], { encoding: "utf8" }).stdout.startsWith("x y\n"), true);
  assert.match(await readFile(join(etc, "frely-task-demo"), "utf8"), /^#1234 ALL=\(root\) NOPASSWD: .*demo-abab.*\.sh ""\n$/u);
  assert.equal(spawnSync("test", ["-e", old]).status, 1, "an older copy of the same task is removed");
  assert.equal(spawnSync("test", ["-e", other]).status, 0, "another task whose name starts the same is kept");
  const revoke = revokeShell("demo", "linux", dir).replace("/etc/sudoers.d/frely-task-demo", `${etc}/frely-task-demo`);
  assert.equal(spawnSync("sh", ["-c", revoke], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("test", ["-e", file]).status, 1);
  assert.equal(spawnSync("test", ["-e", join(etc, "frely-task-demo")]).status, 1);
  assert.equal(spawnSync("test", ["-e", other]).status, 0);
});

test("add --root, command-file, approve and revoke go through an injected privileged step", { skip: posix }, async () => {
  const script = join(root, "whole.sh");
  await writeFile(script, "echo from-file\n");
  const out = io();
  assert.equal(await runTaskCommand(["add", "rooted", "--cwd", cwd, "--root", "--command-file", script], out), 0, out.errors);
  const definition = (await getDefinition("rooted"))!;
  assert.equal(definition.root, true);
  assert.equal(definition.command, "echo from-file");
  assert.match(out.text, /runs as ROOT/u);
  // refusals at the command line
  for (const flags of [["--env", "A=1"], ["--net", "example.com"], ["--model", "m"], ["--keep-alive"], ["--agent", "pi"]]) {
    const refused = io();
    assert.notEqual(await runTaskCommand(["add", "other", "--cwd", cwd, "--root", ...flags, "--", "true"], refused), 0, flags.join(" "));
    assert.match(refused.errors, /--root|plain script/u);
  }
  const both = io();
  assert.notEqual(await runTaskCommand(["add", "x", "--cwd", cwd, "--command-file", script, "--", "true"], both), 0);
  await writeFile(join(root, "big.sh"), "x".repeat(16 * 1024 + 1));
  const big = io();
  assert.notEqual(await runTaskCommand(["add", "big", "--cwd", cwd, "--command-file", join(root, "big.sh")], big), 0);
  assert.match(big.errors, /16 KiB/u);
  // show/list before approval
  const shown = io();
  await runTaskCommand(["show", "rooted"], shown);
  assert.match(shown.text, /NOT approved/u);
  // approval
  const log: string[] = [];
  const deps = { root: { privileged: fakeRoot(log, "rooted", definition.hash, definition.command), platform: platform as "linux", uid: 1000, dir: pinned, ask: async () => "yes" } };
  const noTerminal = io(false);
  assert.notEqual(await runTaskCommand(["approve", "rooted", "--root"], noTerminal, deps), 0);
  assert.equal(log.length, 0);
  assert.notEqual(await runTaskCommand(["approve", "rooted", "--root"], io(), { root: { ...deps.root, ask: async () => "no" } }), 0);
  assert.equal(log.length, 0);
  const approved = io();
  assert.equal(await runTaskCommand(["approve", "rooted", "--root"], approved, deps), 0, approved.errors);
  assert.equal(log.length, 1);
  assert.match(approved.text, /AS ROOT[\s\S]*#!\/bin\/sh\necho from-file\n[\s\S]*NOT protected/u);
  assert.match(log[0]!, /#1000 ALL=\(root\) NOPASSWD:/u);
  const notRoot = io();
  await runTaskCommand(["add", "plain", "--cwd", cwd, "--", "true"], notRoot);
  assert.notEqual(await runTaskCommand(["approve", "plain", "--root"], io(), deps), 0);
  // remove prints the note, and the revoke still works for a task that no longer exists
  const removed = io();
  await runTaskCommand(["remove", "rooted"], removed);
  assert.match(removed.text, /approval of rooted may remain[\s\S]*approve rooted --root --revoke/u);
  const revoked = io();
  assert.equal(await runTaskCommand(["approve", "rooted", "--root", "--revoke"], revoked, deps), 0, revoked.errors);
  assert.match(log[1]!, /rm -f '\/etc\/sudoers.d\/frely-task-rooted'/u);
  // replace of a root task prints the note
  await runTaskCommand(["add", "again", "--cwd", cwd, "--root", "--", "true"], io());
  const replaced = io();
  await runTaskCommand(["add", "again", "--cwd", cwd, "--replace", "--", "true"], replaced);
  assert.match(replaced.text, /earlier root approval of again may remain/u);
  assert.equal((await getDefinition("again"))!.root, undefined);
});

/** A stand-in for `sudo`: checks `-n`, then runs the file as the current user. */
async function fakeSudo(body = '[ "$1" = "-n" ] || exit 9\nshift\nexec "$@"\n'): Promise<string> {
  const path = join(await mkdtemp(join(root, "sudo-")), "sudo");
  await writeFile(path, `#!/bin/sh\n${body}`);
  await chmod(path, 0o755);
  return path;
}
const inProcess = (options: Parameters<typeof executeTaskRun>[2], jobs: Promise<void>[] = []): ManagerDeps => ({ spawnWorker: (runId) => { jobs.push(executeTaskRun(runId, new AbortController().signal, options)); } });

test("a root run uses only the pinned file: fixed environment, folder / and no input", { skip: posix }, async () => {
  const definition = buildDefinition({ name: "pin", command: "pwd; echo path=$PATH; echo input=${FRELY_TASK_INPUT-none}; echo secret=${SECRET-none}; echo args=$#", cwd, root: true });
  await saveDefinition(definition);
  process.env.SECRET = "leak";
  try {
    await writeFile(rootScriptPath("pin", definition.hash, platform, pinned), rootScriptText(definition.command), { mode: 0o755 });
    const done = await waitForTaskRun((await startTask("pin", {}, inProcess({ root: { dir: pinned, sudo: await fakeSudo() } }))).runId, 20_000);
    assert.equal(done.status, "completed", JSON.stringify(done.error));
    const { readFile: read } = await import("node:fs/promises");
    const { taskLogPath } = await import("./run-store.js");
    const log = await read(taskLogPath(done.runId), "utf8");
    assert.match(log, /\n\/\n/u);
    assert.match(log, /input=none/u);
    assert.match(log, /secret=none/u);
    assert.match(log, /args=0/u);
    assert.match(log, /path=\/usr\/local\/sbin/u);
  } finally { delete process.env.SECRET; }
  await assert.rejects(() => startTask("pin", { input: "hello" }, inProcess({})), (error) => error instanceof TaskError && /takes no input/u.test(error.message));
});

test("a root run without its pinned file, or with no sudo rule, fails and says to approve", { skip: posix }, async () => {
  const definition = buildDefinition({ name: "nopin", command: "echo should-not-run > ran.txt", cwd, root: true });
  await saveDefinition(definition);
  const unapproved = await waitForTaskRun((await startTask("nopin", {}, inProcess({ root: { dir: pinned, sudo: await fakeSudo() } }))).runId, 20_000);
  assert.equal(unapproved.status, "failed");
  assert.equal(unapproved.error?.code, "root_not_approved");
  assert.equal(unapproved.error?.message, rootNotApprovedMessage("nopin"));
  assert.match(unapproved.error!.message, /frely task local approve nopin --root/u);
  // an approval of an older version is not the current one
  await writeFile(rootScriptPath("nopin", "cd".repeat(32), platform, pinned), "#!/bin/sh\n", { mode: 0o755 });
  const stale = await waitForTaskRun((await startTask("nopin", {}, inProcess({ root: { dir: pinned, sudo: await fakeSudo() } }))).runId, 20_000);
  assert.equal(stale.error?.code, "root_not_approved");
  // pinned file there but sudo has no rule
  await writeFile(rootScriptPath("nopin", definition.hash, platform, pinned), rootScriptText(definition.command), { mode: 0o755 });
  const refused = await waitForTaskRun((await startTask("nopin", {}, inProcess({ root: { dir: pinned, sudo: await fakeSudo('echo "sudo: a password is required" >&2\nexit 1\n') } }))).runId, 20_000);
  assert.equal(refused.status, "failed");
  assert.equal(refused.error?.code, "root_not_approved");
  // a script that fails by itself is an ordinary failure with its exit code
  const failing = await fakeSudo("exit 7\n");
  const broke = await waitForTaskRun((await startTask("nopin", {}, inProcess({ root: { dir: pinned, sudo: failing } }))).runId, 20_000);
  assert.deepEqual([broke.status, broke.exitCode, broke.error?.code], ["failed", 7, "exit"]);
});

test("a root task is not shared, and the report carries only the root flag", { skip: posix }, async () => {
  const definition = buildDefinition({ name: "rr", command: "echo SECRET_TEXT", cwd, root: true });
  await saveDefinition(definition);
  assert.match((await shareRefusal(definition, { chargeMyCredit: false, workspace: "none" }))!, /cannot be shared/u);
  await assert.rejects(() => shareTask("rr", { workspace: "none", description: "", chargeMyCredit: false, interactive: true }, () => undefined, { ask: async () => "yes" }), /cannot be shared/u);
  await saveDefinition(buildDefinition({ name: "plain2", command: "true", cwd }));
  const report = await localTasksReport();
  const item = report.find((entry) => entry.name === "rr")!;
  assert.equal(item.root, true);
  assert.ok(!("root" in report.find((entry) => entry.name === "plain2")!));
  for (const key of Object.keys(item)) assert.ok((LOCAL_TASK_REPORT_FIELDS as readonly string[]).includes(key), key);
  assert.ok(!JSON.stringify(item).includes("SECRET_TEXT"));
});

test("web control changes only the schedule of a root task, so its pin stays valid", { skip: posix }, async () => {
  const base = buildDefinition({ name: "web", command: "true", cwd, root: true });
  await saveDefinition({ ...base, schedule: buildSchedule("30 9 * * *", "UTC") });
  await controlLocalTask({ action: "pause", name: "web" });
  await controlLocalTask({ action: "schedule", name: "web", cron: "0 8 * * *", timezone: "UTC" });
  const after = (await getDefinition("web"))!;
  assert.deepEqual([after.root, after.hash, after.schedule!.cron], [true, base.hash, "0 8 * * *"]);
});
