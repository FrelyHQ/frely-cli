import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePlanOnFailure, parsePlanSteps, runPlan, type PlanStep } from "./execution-plan.js";
import { CommandFailedError } from "./process-tree.js";
import { Workspace } from "./workspace.js";

const step = (command: string, extra: Partial<PlanStep> = {}): PlanStep => ({ command, timeoutMs: 30_000, maxOutputBytes: 65_536, ...extra });
const live = new AbortController().signal;

test("every step reports its own status, exit code and output", async () => {
  const result = await runPlan([step("a", { name: "first" }), step("b"), step("c")], {
    onFailure: "stop", budgetMs: 60_000, signal: live,
    runStep: async (command) => {
      if (command === "b") throw new CommandFailedError(3, "partial", "boom");
      return { stdout: `out ${command}`, stderr: "" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failedAt, 1);
  assert.equal(result.ran, 2);
  assert.deepEqual(result.steps.map((entry) => entry.status), ["ok", "failed", "skipped"]);
  assert.equal(result.steps[0]!.name, "first");
  assert.equal(result.steps[0]!.stdout, "out a");
  assert.equal(result.steps[1]!.exitCode, 3);
  assert.equal(result.steps[1]!.stdout, "partial");
  assert.equal(result.steps[1]!.stderr, "boom");
  assert.match(result.steps[2]!.reason ?? "", /step 1/u);
});

test("onFailure=continue runs the steps after a failed one and still reports where the first failure was", async () => {
  const result = await runPlan([step("a"), step("b"), step("c")], {
    onFailure: "continue", budgetMs: 60_000, signal: live,
    runStep: async (command) => { if (command === "a") throw new CommandFailedError(1, "", "no"); return { stdout: command, stderr: "" }; },
  });
  assert.deepEqual(result.steps.map((entry) => entry.status), ["failed", "ok", "ok"]);
  assert.equal(result.failedAt, 0);
  assert.equal(result.ran, 3);
});

test("a step that times out is told apart from one that exits with an error", async () => {
  const result = await runPlan([step("slow"), step("next")], {
    onFailure: "continue", budgetMs: 60_000, signal: live,
    runStep: async (command) => { if (command === "slow") throw new Error("MCP command timed out; mutation outcome may be unknown."); return { stdout: "", stderr: "" }; },
  });
  assert.equal(result.steps[0]!.status, "timed_out");
  assert.equal(result.steps[0]!.exitCode, undefined);
  assert.equal(result.steps[1]!.status, "ok");
});

test("each step gets its own timeout, never more than the time left for the plan", async () => {
  const seen: number[] = [];
  await runPlan([step("a", { timeoutMs: 5_000 }), step("b", { timeoutMs: 120_000 })], {
    onFailure: "stop", budgetMs: 10_000, signal: live,
    runStep: async (_command, timeoutMs) => { seen.push(timeoutMs); return { stdout: "", stderr: "" }; },
  });
  assert.equal(seen[0], 5_000);
  assert.ok(seen[1]! <= 10_000 && seen[1]! > 9_000);
});

test("steps are skipped once the plan's time is used up", async () => {
  const result = await runPlan([step("a"), step("b")], { onFailure: "continue", budgetMs: 50, signal: live, runStep: async () => ({ stdout: "", stderr: "" }) });
  assert.deepEqual(result.steps.map((entry) => entry.status), ["skipped", "skipped"]);
  assert.match(result.steps[0]!.reason ?? "", /ran out/u);
  assert.equal(result.ran, 0);
  assert.equal(result.failedAt, undefined);
});

test("output beyond the step's limit is cut and marked", async () => {
  const result = await runPlan([step("a", { maxOutputBytes: 1024 })], {
    onFailure: "stop", budgetMs: 60_000, signal: live, runStep: async () => ({ stdout: "x".repeat(5000), stderr: "é".repeat(2000) }),
  });
  const first = result.steps[0]!;
  assert.equal(first.truncated, true);
  assert.equal(first.stdout.length, 1024);
  assert.ok(Buffer.byteLength(first.stderr) <= 1024);
  assert.ok(!first.stderr.includes("\uFFFD"));
});

test("a cancelled call stops the plan", async () => {
  const controller = new AbortController();
  const result = await runPlan([step("a"), step("b"), step("c")], {
    onFailure: "continue", budgetMs: 60_000, signal: controller.signal,
    runStep: async () => { controller.abort(); throw new Error("aborted"); },
  });
  assert.deepEqual(result.steps.map((entry) => entry.status), ["cancelled", "skipped", "skipped"]);
  assert.match(result.steps[1]!.reason ?? "", /cancelled/u);
  assert.equal(result.ok, false);
});

test("the steps argument is checked and filled in with defaults", () => {
  const steps = parsePlanSteps([{ command: "ls", name: "list" }, { command: "pwd", timeoutMs: 500, maxOutputBytes: 2048 }]);
  assert.deepEqual(steps, [{ command: "ls", name: "list", timeoutMs: 30_000, maxOutputBytes: 65_536 }, { command: "pwd", timeoutMs: 500, maxOutputBytes: 2048 }]);
  assert.throws(() => parsePlanSteps([]), /1 to 20/u);
  assert.throws(() => parsePlanSteps(Array.from({ length: 21 }, () => ({ command: "ls" }))), /1 to 20/u);
  assert.throws(() => parsePlanSteps("ls"), /array/u);
  assert.throws(() => parsePlanSteps([{ command: "  " }]), /steps\[0\]\.command/u);
  assert.throws(() => parsePlanSteps([{ command: "ls", timeoutMs: 5 }]), /steps\[0\]\.timeoutMs/u);
  assert.throws(() => parsePlanSteps([{ command: "ls", cwd: "x" }]), /unknown property: cwd/u);
  assert.equal(parsePlanOnFailure(undefined), "stop");
  assert.equal(parsePlanOnFailure("continue"), "continue");
  assert.throws(() => parsePlanOnFailure("ignore"), /stop or continue/u);
});

test("a plan runs real commands in order and pins a failure to its step", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-plan-"));
  try {
    const workspace = await Workspace.open(root);
    const result = await runPlan(parsePlanSteps([
      { command: "node -e \"console.log('one')\"", name: "first" },
      { command: "node -e \"console.error('bad'); process.exit(4)\"", name: "second" },
      { command: "node -e \"console.log('three')\"", name: "third" },
    ]), {
      onFailure: "stop", budgetMs: 60_000, signal: live,
      runStep: (command, timeoutMs) => workspace.runCommand(command, ".", timeoutMs, live, [], {}),
    });
    assert.deepEqual(result.steps.map((entry) => entry.status), ["ok", "failed", "skipped"]);
    assert.equal(result.steps[0]!.stdout.trim(), "one");
    assert.equal(result.steps[1]!.exitCode, 4);
    assert.equal(result.steps[1]!.stderr.trim(), "bad");
    assert.equal(result.failedAt, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
