import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readDelivery } from "./delivery.js";
import { cleanupStaleCopies, createSessionCopy, isExcluded, removeSessionCopy, sessionDir } from "./session-copy.js";
import { buyerMark, isExpired, listSessions, newSession, removeSession, saveSession, touchSession, SESSION_IDLE_MS } from "./sessions.js";
import { SlotScheduler } from "./slots.js";

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), "frely-sess-"));

test("a copy leaves out in/ out/ deps/ .cache/ and .frelyignore patterns, then makes empty in/ out/ .cache/", async () => {
  const base = await tmp();
  const template = join(base, "t");
  for (const d of ["in", "out", "deps/lib", ".cache", "src", "logs"]) await mkdir(join(template, d), { recursive: true });
  await writeFile(join(template, "AGENTS.md"), "rules");
  await writeFile(join(template, "src", "a.txt"), "a");
  await writeFile(join(template, "in", "secret.txt"), "buyer data");
  await writeFile(join(template, "deps/lib/big.bin"), "big");
  await writeFile(join(template, "logs", "x.log"), "log");
  await writeFile(join(template, "run.log"), "log");
  await writeFile(join(template, ".frelyignore"), "# note\n*.log\nlogs\n");
  const root = join(base, "instances");
  const { dir } = await createSessionCopy(template, "ctx-1", { root });
  assert.equal(dir, sessionDir("ctx-1", root));
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), "rules");
  assert.equal(await readFile(join(dir, "src", "a.txt"), "utf8"), "a");
  assert.deepEqual((await readdir(join(dir, "in"))).concat(await readdir(join(dir, "out")), await readdir(join(dir, ".cache"))), []);
  const names = await readdir(dir);
  assert.ok(!names.includes("deps") && !names.includes("logs") && !names.includes("run.log"));
  assert.equal(isExcluded("deps/x", []), true);
  assert.equal(isExcluded("a/b.log", ["*.log"]), true);
});

test("a finished session copy is deleted, and stale copies are cleaned at start-up", async () => {
  const base = await tmp();
  const template = join(base, "t"); await mkdir(template); await writeFile(join(template, "f"), "x");
  const root = join(base, "instances");
  await createSessionCopy(template, "keep-me", { root }); await createSessionCopy(template, "gone", { root });
  assert.equal(await removeSessionCopy("gone", root), true);
  await createSessionCopy(template, "orphan", { root });
  assert.deepEqual(await cleanupStaleCopies(new Set(["keep-me"]), root), ["orphan"]);
  assert.deepEqual(await readdir(root), ["keep-me"]);
  assert.ok((await stat(join(root, "keep-me"))).isDirectory());
});

test("sessions persist, resume with the agent session id, and expire when idle", async () => {
  const dir = await tmp();
  const now = Date.parse("2026-12-03T00:00:00Z");
  const s = newSession({ contextId: "c1", factory: "f", buyer: buyerMark("acct", "agent", "salt"), copyDir: "/x" }, now);
  await saveSession(dir, s);
  const next = touchSession(s, { agentSessionId: "a-1", delivered: true }, now + 1000);
  await saveSession(dir, next);
  const [loaded] = await listSessions(dir);
  assert.equal(loaded!.agentSessionId, "a-1");
  assert.equal(loaded!.turns, 1);
  assert.equal(loaded!.delivered, true);
  assert.equal(isExpired(loaded!, now + SESSION_IDLE_MS), false);
  assert.equal(isExpired(loaded!, now + 1000 + SESSION_IDLE_MS), true);
  assert.notEqual(buyerMark("acct", "agent", "salt"), buyerMark("acct", "other", "salt"));
  assert.ok(!buyerMark("acct", "agent", "salt").includes("acct"));
  await removeSession(dir, "c1");
  assert.deepEqual(await listSessions(dir), []);
});

test("delivery: files mean completed, needs_input asks, links and oversized files are rejected, no output is failed", async () => {
  const copy = await tmp(); const out = join(copy, "out"); await mkdir(out);
  const none = await readDelivery(copy, "", { maxFileBytes: 100 });
  assert.equal(none.state, "failed");
  await writeFile(join(out, "a.mp4"), "12345"); await writeFile(join(out, "big.bin"), "x".repeat(200)); await writeFile(join(out, "empty"), "");
  await symlink("/etc/passwd", join(out, "link"));
  const done = await readDelivery(copy, "here you go", { maxFileBytes: 100 });
  assert.equal(done.state, "completed");
  assert.deepEqual(done.files.map((f) => f.path), ["a.mp4"]);
  assert.deepEqual(done.rejected.map((r) => r.reason).sort(), ["empty file", "over the size limit", "symbolic link"]);
  assert.equal(done.summary, "here you go");
  await writeFile(join(out, "result.json"), JSON.stringify({ status: "needs_input", question: "Which colour?" }));
  const ask = await readDelivery(copy, "", { maxFileBytes: 100 });
  assert.deepEqual([ask.state, ask.question, ask.files.length], ["input-required", "Which colour?", 0]);
  await writeFile(join(out, "result.json"), "{ not json");
  assert.equal((await readDelivery(copy, "ok", { maxFileBytes: 100 })).state, "completed");
  assert.equal((await readDelivery(copy, "ok", { maxFileBytes: 100, agentFailed: true })).state, "failed");
});

test("slots: N run, the rest queue with a place, one turn per buyer, full is busy, release hands over in order", () => {
  let machine = 0;
  const s = new SlotScheduler({ slots: 1, queueLimit: 2, machineLimit: () => 3, machineRunning: () => machine });
  assert.deepEqual(s.request("t1", "A"), { kind: "run" });
  assert.deepEqual(s.request("t2", "A"), { kind: "busy", reason: "buyer" });
  assert.deepEqual(s.request("t3", "B"), { kind: "queued", position: 1 });
  assert.deepEqual(s.request("t4", "C"), { kind: "queued", position: 2 });
  assert.deepEqual(s.request("t5", "D"), { kind: "busy", reason: "queue" });
  assert.equal(s.release("t1"), "t3");
  assert.equal(s.position("t4"), 1);
  assert.equal(s.release("t4"), undefined, "a cancelled queued turn just leaves");
  assert.equal(s.release("t3"), undefined);
  machine = 3;
  assert.deepEqual(s.request("t6", "E"), { kind: "queued", position: 1 }, "the machine-wide cap holds a new turn back");
});
