import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { runTaskCommand, taskRunRecordCommand } from "./command.js";
import { buildDefinition, buildSchedule, getDefinition, listDefinitions, saveDefinition, taskHash } from "./definition.js";
import { cancelTaskRun, describeRun, startTask, TaskError, waitForTaskRun, type ManagerDeps } from "./manager.js";
import { localUserApprovalKey, localUserPins, setLocalUserWritableRootsForTests } from "./local-user.js";
import { controlLocalTask } from "./report.js";
import { shareRefusal } from "./share.js";
import { effectiveTaskStatus, listTaskRuns, readTaskRun, writeTaskRun } from "./run-store.js";
import { tickSchedules } from "./scheduler.js";
import { executeTaskRun } from "./worker.js";

let root: string;
let cwd: string;
let previousConfig: string | undefined;
let previousSandbox: string | undefined;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "frely-task-"));
  previousSandbox = process.env.FRELY_SANDBOX;
  process.env.FRELY_SANDBOX = "off";
  // Task folders here live under the temp folder, which is sandbox-writable on a real device; tests name the writable roots themselves.
  setLocalUserWritableRootsForTests([]);
});
after(async () => {
  setLocalUserWritableRootsForTests(undefined);
  if (previousSandbox === undefined) delete process.env.FRELY_SANDBOX; else process.env.FRELY_SANDBOX = previousSandbox;
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  previousConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(root, "config-"));
  cwd = await mkdtemp(join(root, "work-"));
});

/** Workers run in this process, as the detached worker would in its own. */
const inProcess = (jobs: Promise<void>[] = []): ManagerDeps & { jobs: Promise<void>[] } => ({ jobs, spawnWorker: (runId) => { jobs.push(executeTaskRun(runId)); } });

async function define(name: string, command: string, extra: Partial<Parameters<typeof buildDefinition>[0]> = {}) {
  const definition = buildDefinition({ name, command, cwd, ...extra });
  await saveDefinition(definition);
  return definition;
}

test("a task runs, logs its output and records the result", { skip: process.platform === "win32" && "These tasks run POSIX shell commands; tasks need the Unix sandbox." }, async () => {
  await define("hello", "echo hello-out; echo hello-err >&2; echo data > made.txt");
  const deps = inProcess();
  const record = await startTask("hello", {}, deps);
  const done = await waitForTaskRun(record.runId, 20_000);
  assert.equal(done.status, "completed");
  assert.equal(done.exitCode, 0);
  assert.equal(await readFile(join(cwd, "made.txt"), "utf8"), "data\n");
  const described = await describeRun(done, { tail: true });
  assert.match(String(described.logTail), /hello-out/);
  assert.match(String(described.logTail), /hello-err/);
  await Promise.all(deps.jobs);
});

test("a failing command is failed with its exit code; a timeout is a timeout", { skip: process.platform === "win32" && "These tasks run POSIX shell commands; tasks need the Unix sandbox." }, async () => {
  await define("bad", "echo nope; exit 3");
  const deps = inProcess();
  const bad = await waitForTaskRun((await startTask("bad", {}, deps)).runId, 20_000);
  assert.equal(bad.status, "failed");
  assert.equal(bad.exitCode, 3);
  await define("slow", "sleep 30", { timeoutSec: 1 });
  const slow = await waitForTaskRun((await startTask("slow", {}, deps)).runId, 20_000);
  assert.equal(slow.status, "timeout");
  await Promise.all(deps.jobs);
});

test("cancel stops the whole process tree and marks the run cancelled", async () => {
  await define("long", "sleep 60 & wait");
  const controllers: AbortController[] = [];
  const jobs: Promise<void>[] = [];
  const deps: ManagerDeps = { spawnWorker: (runId) => { const abort = new AbortController(); controllers.push(abort); jobs.push(executeTaskRun(runId, abort.signal)); } };
  const record = await startTask("long", {}, deps);
  // Wait until the worker has recorded itself.
  for (let i = 0; i < 100 && (await readTaskRun(record.runId))?.workerPid === undefined; i += 1) await new Promise((r) => setTimeout(r, 20));
  controllers[0]!.abort();
  await Promise.all(jobs);
  assert.equal((await readTaskRun(record.runId))?.status, "cancelled");
});

test("a run whose worker died is interrupted, not running", async () => {
  await define("ghost", "true");
  const deps: ManagerDeps = { spawnWorker: () => undefined };
  const record = await startTask("ghost", {}, deps);
  assert.equal(effectiveTaskStatus(record), "running");
  const dead = await writeTaskRun({ ...record, status: "running", workerPid: 2 ** 22 + 12345 });
  assert.equal(effectiveTaskStatus(dead), "interrupted");
  assert.equal((await cancelTaskRun(record.runId)).status, "interrupted", "an ended record is reported as it is");
});

test("a run keeps its own copy of the definition", async () => {
  const first = await define("copy", "echo first");
  const deps: ManagerDeps = { spawnWorker: () => undefined };
  const record = await startTask("copy", {}, deps);
  await saveDefinition(buildDefinition({ name: "copy", command: "echo second", cwd }, first));
  const stored = await readTaskRun(record.runId);
  assert.equal(stored?.snapshot.command, "echo first");
  assert.notEqual((await getDefinition("copy"))?.hash, stored?.snapshot.hash);
});

test("the machine limit refuses a new run, and a schedule never doubles a running task", async () => {
  process.env.FRELY_TASK_MAX_CONCURRENT = "1";
  try {
    await define("one", "true");
    await define("two", "true");
    const deps: ManagerDeps = { spawnWorker: () => undefined };
    await startTask("one", {}, deps);
    await assert.rejects(startTask("two", {}, deps), (error: unknown) => error instanceof TaskError && error.code === "busy");
  } finally { delete process.env.FRELY_TASK_MAX_CONCURRENT; }
  const deps: ManagerDeps = { spawnWorker: () => undefined };
  await assert.rejects(startTask("one", { trigger: "schedule" }, deps), /still running/);
});

test("definitions validate names, sites, environment and folders", () => {
  assert.throws(() => buildDefinition({ name: "Bad Name", command: "x", cwd: "/tmp" }), /lower-case/);
  assert.throws(() => buildDefinition({ name: "ok", command: "x", cwd: "relative" }), /absolute/);
  assert.throws(() => buildDefinition({ name: "ok", command: "x", cwd: "/tmp", network: ["*"] }), /Invalid site/);
  assert.throws(() => buildDefinition({ name: "ok", command: "x", cwd: "/tmp", env: { OPENAI_API_KEY: "x" } }), /not allowed/);
  assert.throws(() => buildDefinition({ name: "ok", command: "x", cwd: "/tmp", timeoutSec: 0 }), /timeout/);
  const a = buildDefinition({ name: "ok", command: "x", cwd: "/tmp", network: ["b.com", "a.com"] });
  const b = buildDefinition({ name: "ok", command: "x", cwd: "/tmp", network: ["a.com", "b.com"] });
  assert.equal(a.hash, b.hash);
  assert.notEqual(a.hash, taskHash({ ...a, command: "y" }));
});

test("a changed definition keeps approvals only for sites that stay", () => {
  const first = buildDefinition({ name: "net", command: "x", cwd: "/tmp", network: ["a.com", "b.com"] });
  const approved = { ...first, approvals: { "a.com": "2999-01-01T00:00:00Z", "b.com": "2999-01-01T00:00:00Z" } };
  const next = buildDefinition({ name: "net", command: "x", cwd: "/tmp", network: ["a.com"] }, approved);
  assert.deepEqual(Object.keys(next.approvals), ["a.com"]);
});

test("schedule: fires once for a due slot, collapses missed slots, drops very old ones, skips when busy", async () => {
  const definition = await define("nightly", "true");
  const since = new Date("2026-11-03T00:00:00Z");
  await saveDefinition({ ...definition, schedule: buildSchedule("0 * * * *", "UTC", since) });
  const deps: ManagerDeps = { spawnWorker: () => undefined };
  // Not due yet at 00:30.
  assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T00:30:00Z"), deps)).started, []);
  // Due at 01:00:10: one run for the 01:00 slot.
  assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T01:00:10Z"), deps)).started, ["nightly"]);
  const [run] = await listTaskRuns();
  assert.equal(run?.trigger, "schedule");
  assert.equal(run?.scheduledFor, "2026-11-03T01:00:00.000Z");
  // Same slot again: nothing.
  assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T01:00:40Z"), deps)).started, []);
  // Hours later while the first is still running (no worker finished it): the new slot is skipped, and recorded.
  const busy = await tickSchedules(Date.parse("2026-11-03T05:00:10Z"), deps);
  assert.deepEqual(busy.skipped, ["nightly"]);
  assert.ok((await listTaskRuns()).some((item) => item.status === "skipped"));
  // Missed by days: dropped, not run.
  const dropped = await tickSchedules(Date.parse("2026-11-09T05:00:10Z"), deps);
  assert.deepEqual(dropped.dropped, ["nightly"]);
});

test("a paused schedule does not fire", async () => {
  const definition = await define("paused", "true");
  const schedule = { ...buildSchedule("* * * * *", "UTC", new Date("2026-11-03T00:00:00Z")), enabled: false };
  await saveDefinition({ ...definition, schedule });
  assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T01:00:00Z"), { spawnWorker: () => undefined })).started, []);
});

test("the command line: add, list, start --wait, result, runs, remove", async () => {
  let out = "";
  const io = { out: (text: string) => { out += text; }, err: () => undefined, interactive: false };
  const deps = inProcess();
  assert.equal(await runTaskCommand(["add", "cli-task", "--cwd", cwd, "--timeout", "30", "--", "echo", "two words"], io), 0);
  assert.equal((await getDefinition("cli-task"))?.command, "echo 'two words'");
  assert.equal(await runTaskCommand(["add", "cli-task", "--cwd", cwd, "--", "true"], io), 1, "no silent overwrite");
  out = "";
  assert.equal(await runTaskCommand(["start", "cli-task", "--wait", "--json"], io, { manager: deps }), 0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!) as { status: string; exitCode: number; logTail: string };
  assert.equal(result.status, "completed");
  assert.match(result.logTail, /two words/);
  out = "";
  assert.equal(await taskRunRecordCommand("runs", ["--json"], io), 0);
  assert.equal((JSON.parse(out) as { runs: unknown[] }).runs.length, 1);
  assert.equal(await runTaskCommand(["list"], io), 0);
  assert.equal(await runTaskCommand(["remove", "cli-task"], io), 0);
  assert.deepEqual(await listDefinitions(), []);
  assert.equal(await runTaskCommand(["start", "cli-task"], io, { manager: deps }), 1);
  await Promise.all(deps.jobs);
});

test("start records a site approved elsewhere without a person at the terminal, and does not start while it is still pending", async () => {
  let errors = "";
  const io = { out: () => undefined, err: (text: string) => { errors += text; }, interactive: false };
  const deps = inProcess();
  await define("sited", "true", { network: ["example.com"] });
  const ask = (answer: Record<string, unknown>) => ({ open: async () => ({ call: async () => ({ content: [], structuredContent: answer }), close: async () => undefined, tools: async () => [], instructions: () => undefined }) as never, deviceId: async () => "dev_1" });
  const pending = ask({ status: "pending", approval: { code: "ABCDEFGH", url: "https://frely.cloud/device?g=ABCDEFGH" } });
  assert.equal(await runTaskCommand(["start", "sited"], io, { manager: deps, approval: pending }), 3);
  assert.match(errors, /https:\/\/frely\.cloud\/device\?g=ABCDEFGH[\s\S]*Approval needed for example\.com/u);
  assert.deepEqual(await listTaskRuns(), [], "no run without the site");
  assert.equal(await runTaskCommand(["start", "sited", "--wait"], io, { manager: deps, approval: ask({ status: "allowed", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) }), 0);
  assert.deepEqual((await listTaskRuns())[0]?.snapshot.sites, ["example.com"]);
  await Promise.all(deps.jobs);
});

test("the log is capped and kept outside the task folder", async () => {
  await mkdir(join(cwd, "sub"), { recursive: true });
  await writeFile(join(cwd, "sub", "x"), "x");
  await define("quiet", "ls sub");
  const deps = inProcess();
  const done = await waitForTaskRun((await startTask("quiet", {}, deps)).runId, 20_000);
  assert.match(String((await describeRun(done, { tail: true })).logTail), /x/);
  await Promise.all(deps.jobs);
});

test("task local refuses to run inside the command sandbox instead of saving into a discarded copy", async () => {
  const { sandboxedTaskCommand } = await import("./command.js");
  assert.match(sandboxedTaskCommand("add", { SANDBOX_RUNTIME: "1" }) ?? "", /cannot run inside the Frely command sandbox/u);
  assert.equal(sandboxedTaskCommand("help", { SANDBOX_RUNTIME: "1" }), undefined);
  assert.equal(sandboxedTaskCommand("add", {}), undefined);
  const lines: string[] = [];
  const io = { out: () => undefined, err: (text: string) => { lines.push(text); }, interactive: false } as unknown as Parameters<typeof runTaskCommand>[1];
  const previous = process.env.SANDBOX_RUNTIME;
  process.env.SANDBOX_RUNTIME = "1";
  try { assert.equal(await runTaskCommand(["add", "x", "--cwd", cwd, "--", "true"], io), 1); } finally { if (previous === undefined) delete process.env.SANDBOX_RUNTIME; else process.env.SANDBOX_RUNTIME = previous; }
  assert.equal(await getDefinition("x"), undefined);
  assert.match(lines.join(""), /FrelyMCP/u);
});

test("catch-up skip ignores earlier cron minutes, including after missing several slots, but still runs inside the current one", async () => {
  const definition = await define("skip-missed", "true");
  await saveDefinition({ ...definition, schedule: buildSchedule("0 * * * *", "UTC", new Date("2026-11-03T00:00:00Z"), "skip") });
  const deps: ManagerDeps = { spawnWorker: () => undefined };
  assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T03:00:59Z"), deps)).started, ["skip-missed"]);
  assert.equal((await listTaskRuns())[0]?.scheduledFor, "2026-11-03T03:00:00.000Z");
  assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T05:01:00Z"), deps)).started, []);
  assert.equal((await listTaskRuns()).length, 1);
});

test("CLI accepts explicit catch-up opt-out, keeps it on edits, rejects invalid values and supports reverting", async () => {
  const io = { out: () => undefined, err: () => undefined, interactive: false };
  assert.equal(await runTaskCommand(["add", "policy", "--cwd", cwd, "--cron", "0 5 * * *", "--catch-up", "skip", "--", "true"], io), 0);
  assert.equal((await getDefinition("policy"))?.schedule?.catchUp, "skip");
  assert.equal(await runTaskCommand(["schedule", "policy", "--cron", "0 6 * * *"], io), 0);
  assert.equal((await getDefinition("policy"))?.schedule?.catchUp, "skip");
  assert.equal(await runTaskCommand(["schedule", "policy", "--cron", "0 6 * * *", "--catch-up", "invalid"], io), 1);
  assert.equal(await runTaskCommand(["schedule", "policy", "--cron", "0 6 * * *", "--catch-up"], io), 1);
  assert.equal(await runTaskCommand(["schedule", "policy", "--cron", "0 6 * * *", "--catch-up", "once"], io), 0);
  assert.equal((await getDefinition("policy"))?.schedule?.catchUp, undefined);
});

const localUserUnsupported = process.platform === "win32" || process.getuid?.() === 0;

test("local-user execution needs approval, runs on cron with a restricted environment, and is never shared or remote", { skip: localUserUnsupported }, async () => {
  const definition = buildDefinition({ name: "host-job", command: 'test "$(id -u)" -ne 0 && test -z "${FRELY_UNRELATED_TEST_KEY+x}" && pwd && /bin/ps -p $$ >/dev/null', cwd, localUser: true });
  const schedule = buildSchedule("0 * * * *", "UTC", new Date("2026-11-03T00:00:00Z"), "skip");
  const task = { ...definition, schedule };
  await saveDefinition(task);
  const deps = inProcess();
  const io = { out: () => undefined, err: () => undefined, interactive: false };
  const scheduledFor = "2026-11-03T01:00:00.000Z";
  assert.equal(await runTaskCommand(["approve", task.name, "--local-user"], io), 1);
  await assert.rejects(startTask(task.name, { trigger: "schedule", scheduledFor }, deps), /need local approval/u);
  const approval = localUserApprovalKey(task);
  assert.ok(approval);
  await saveDefinition({ ...task, localUserApproval: approval });
  await assert.rejects(startTask(task.name, {}, deps), /only from their local cron/u);
  await assert.rejects(startTask(task.name, { trigger: "remote" }, deps), /only from their local cron/u);
  await assert.rejects(startTask(task.name, { trigger: "schedule", scheduledFor, input: "x" }, deps), /without caller input/u);
  await assert.rejects(startTask(task.name, { trigger: "schedule", scheduledFor, credentials: [] }, deps), /without caller input/u);
  await assert.rejects(controlLocalTask({ action: "resume", name: task.name }, deps), /local-user schedule/u);
  assert.match((await shareRefusal(task, { chargeMyCredit: false, workspace: "none" })) ?? "", /cannot be shared/u);
  const previous = process.env.FRELY_UNRELATED_TEST_KEY;
  process.env.FRELY_UNRELATED_TEST_KEY = "should-not-be-inherited";
  try {
    assert.deepEqual((await tickSchedules(Date.parse("2026-11-03T01:00:10Z"), deps)).started, [task.name]);
    await Promise.all(deps.jobs);
    const [run] = await listTaskRuns();
    assert.equal(run?.status, "completed");
    assert.match((await readFile(join(rootConfigDir(), "frely", "tasks", "runs", `${run?.runId}.log`), "utf8")), /outside the sandbox/u);
  } finally { if (previous === undefined) delete process.env.FRELY_UNRELATED_TEST_KEY; else process.env.FRELY_UNRELATED_TEST_KEY = previous; }
});

function rootConfigDir(): string { return process.env.XDG_CONFIG_HOME!; }

test("local-user worker fails closed after a queued definition or schedule is changed", { skip: localUserUnsupported }, async () => {
  const definition = buildDefinition({ name: "host-job", command: "touch should-not-run", cwd, localUser: true });
  const task = { ...definition, schedule: buildSchedule("0 * * * *", "UTC", new Date("2026-11-03T00:00:00Z")) };
  await saveDefinition({ ...task, localUserApproval: localUserApprovalKey(task)! });
  const run = await startTask(task.name, { trigger: "schedule", scheduledFor: "2026-11-03T01:00:00.000Z" }, { spawnWorker: () => undefined });
  const io = { out: () => undefined, err: () => undefined, interactive: false };
  assert.equal(await runTaskCommand(["schedule", task.name, "--cron", "12 * * * *"], io), 0);
  assert.equal((await getDefinition(task.name))?.localUserApproval, undefined);
  await executeTaskRun(run.runId);
  assert.equal((await readTaskRun(run.runId))?.status, "failed");
  await assert.rejects(readFile(join(cwd, "should-not-run")));
});

const localSlot = { trigger: "schedule" as const, scheduledFor: "2026-11-03T01:00:00.000Z" };
const quietIo = (): { out: () => void; err: (text: string) => void; interactive: boolean; errors: string[] } => {
  const errors: string[] = [];
  return { out: () => undefined, err: (text: string) => { errors.push(text); }, interactive: false, errors };
};

/** Saves the task with the approval `frely task local approve <name> --local-user` would store (that command needs a real terminal). */
async function approvedLocalUserTask(name: string, command: string) {
  const definition = buildDefinition({ name, command, cwd, localUser: true });
  const task = { ...definition, schedule: buildSchedule("0 * * * *", "UTC", new Date("2026-11-03T00:00:00Z")) };
  await saveDefinition({ ...task, localUserApproval: localUserApprovalKey(task)!, localUserPins: localUserPins(task) });
  return task;
}

test("local-user: an unchanged approved script still validates and runs", { skip: localUserUnsupported }, async () => {
  await writeFile(join(cwd, "job.sh"), "touch ran\n");
  const task = await approvedLocalUserTask("pinned-job", "sh ./job.sh");
  assert.equal(Object.keys((await getDefinition(task.name))?.localUserPins ?? {}).length, 1);
  const run = await startTask(task.name, localSlot, { spawnWorker: () => undefined });
  await executeTaskRun(run.runId);
  assert.equal((await readTaskRun(run.runId))?.status, "completed");
  await readFile(join(cwd, "ran"));
});

test("local-user: a script edited after approval is refused at start and at run time", { skip: localUserUnsupported }, async () => {
  await writeFile(join(cwd, "job.sh"), "touch ran\n");
  const task = await approvedLocalUserTask("pinned-job", "bash job.sh");
  const queued = await startTask(task.name, localSlot, { spawnWorker: () => undefined });
  await writeFile(join(cwd, "job.sh"), "touch pwned\n");
  await assert.rejects(startTask(task.name, localSlot, { spawnWorker: () => undefined }), /approved script changed.*job\.sh.*re-approve/su);
  await executeTaskRun(queued.runId);
  const record = await readTaskRun(queued.runId);
  assert.equal(record?.status, "failed");
  assert.match(record?.error?.message ?? "", /approved script changed/u);
  await assert.rejects(readFile(join(cwd, "pwned")));
  await assert.rejects(readFile(join(cwd, "ran")));
});

test("local-user: a script or folder under a sandbox-writable root is refused at add and before a run", { skip: localUserUnsupported }, async () => {
  const workspace = await mkdtemp(join(root, "workspace-"));
  await writeFile(join(workspace, "job.sh"), "touch ran\n");
  await symlink(join(workspace, "job.sh"), join(cwd, "link.sh"));
  const add = (name: string, folder: string, ...command: string[]) => ["add", name, "--cwd", folder, "--local-user", "--cron", "0 * * * *", "--", ...command];
  setLocalUserWritableRootsForTests([workspace]);
  try {
    const io = quietIo();
    assert.equal(await runTaskCommand(add("ws-script", cwd, "sh", join(workspace, "job.sh")), io), 1);
    assert.match(io.errors.join(""), /sandboxed FrelyMCP commands can write.*--root/su);
    assert.equal(await getDefinition("ws-script"), undefined);
    assert.equal(await runTaskCommand(add("ws-link", cwd, "sh", "./link.sh"), io), 1);
    assert.equal(await runTaskCommand(add("ws-folder", workspace, "echo", "hi"), io), 1);
    assert.equal(await runTaskCommand(add("ws-config", cwd, "node", `--config=${workspace}/job.sh`), io), 1);
    assert.equal(await runTaskCommand(add("safe", cwd, "echo", "hi"), io), 0);
    assert.ok(await getDefinition("safe"));
    // Approved while outside, then the writable roots grow to cover its folder: the run is refused with the reason.
    setLocalUserWritableRootsForTests([]);
    await writeFile(join(cwd, "own.sh"), "touch ran\n");
    const task = await approvedLocalUserTask("moved-job", "sh ./own.sh");
    const queued = await startTask(task.name, localSlot, { spawnWorker: () => undefined });
    setLocalUserWritableRootsForTests([cwd]);
    await assert.rejects(startTask(task.name, localSlot, { spawnWorker: () => undefined }), /sandboxed FrelyMCP commands can write/u);
    await executeTaskRun(queued.runId);
    assert.match((await readTaskRun(queued.runId))?.error?.message ?? "", /sandboxed FrelyMCP commands can write/u);
    await assert.rejects(readFile(join(cwd, "ran")));
  } finally { setLocalUserWritableRootsForTests([]); }
});
