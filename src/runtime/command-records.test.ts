import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRecordStore, commandFingerprint, defaultRecordsPath, RECORD_TTL_MS } from "./command-records.js";

const claim = (key: string | undefined, command = "make build") => ({ kind: "run" as const, ...(key === undefined ? {} : { key }), fingerprint: commandFingerprint(["run", command, "."]), command, cwd: "." });

async function withDir<T>(work: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "frely-records-"));
  try { return await work(join(dir, "state", "commands.jsonl")); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("the same key and command is one record; another command under that key is a conflict", async () => {
  const store = new CommandRecordStore();
  const first = await store.begin(claim("k1"));
  assert.equal(first.outcome, "new");
  const again = await store.begin(claim("k1"));
  assert.equal(again.outcome, "existing");
  assert.equal(again.record.id, first.record.id);
  assert.equal((await store.begin(claim("k1", "make clean"))).outcome, "conflict");
  assert.equal((await store.begin(claim(undefined))).outcome, "new");
  assert.equal((await store.begin(claim(undefined))).outcome, "new");
});

test("a command stopped before it finished may run again under its key; a finished one may not", async () => {
  const store = new CommandRecordStore();
  const stopped = await store.begin(claim("k1"));
  store.finish(stopped.record.id, { state: "aborted", reason: "cancelled" });
  const rerun = await store.begin(claim("k1"));
  assert.equal(rerun.outcome, "new");
  assert.notEqual(rerun.record.id, stopped.record.id);
  assert.equal(store.find({ key: "k1" })?.id, rerun.record.id);
  store.finish(rerun.record.id, { state: "succeeded", exitCode: 0, stdout: "ok" });
  const repeat = await store.begin(claim("k1"));
  assert.equal(repeat.outcome, "existing");
  assert.equal(repeat.record.stdout, "ok");
});

test("a record keeps its first outcome and wakes the call that waits for it", async () => {
  const store = new CommandRecordStore();
  const begun = await store.begin(claim("k1"));
  const waiting = store.waitFor(begun.record.id);
  store.finish(begun.record.id, { state: "succeeded", exitCode: 0, stdout: "done" });
  store.finish(begun.record.id, { state: "failed", exitCode: 1 });
  const record = await waiting;
  assert.equal(record.state, "succeeded");
  assert.equal(store.find({ id: begun.record.id })?.state, "succeeded");
});

test("waiting for a record stops when the caller's signal aborts", async () => {
  const store = new CommandRecordStore();
  const begun = await store.begin(claim("k1"));
  const controller = new AbortController();
  const waiting = store.waitFor(begun.record.id, controller.signal);
  controller.abort(new Error("cancelled"));
  await assert.rejects(waiting, /cancelled/u);
  store.finish(begun.record.id, { state: "succeeded" });
});

test("records survive a restart; what was running is then interrupted and is not run again", async () => {
  await withDir(async (path) => {
    const store = new CommandRecordStore(path);
    const done = await store.begin(claim("done"));
    store.finish(done.record.id, { state: "succeeded", exitCode: 0, stdout: "built" });
    const open = await store.begin(claim("open", "make deploy"));
    store.attachProcess(open.record.id, "proc-1");
    await store.flush();

    const restarted = new CommandRecordStore(path);
    const replay = await restarted.begin(claim("done"));
    assert.equal(replay.outcome, "existing");
    assert.equal(replay.record.stdout, "built");
    const cut = await restarted.begin(claim("open", "make deploy"));
    assert.equal(cut.outcome, "existing");
    assert.equal(cut.record.state, "interrupted");
    assert.equal(restarted.find({ processId: "proc-1" })?.id, open.record.id);
    await restarted.flush();

    const third = new CommandRecordStore(path);
    assert.equal((await third.begin(claim("open", "make deploy"))).record.state, "interrupted");
    await third.flush();
  });
});

test("the file is private, a torn last line is skipped, and old records expire", async () => {
  await withDir(async (path) => {
    let now = Date.parse("2026-12-22T00:00:00Z");
    const store = new CommandRecordStore(path, () => now);
    const old = await store.begin(claim("old"));
    store.finish(old.record.id, { state: "succeeded" });
    await store.flush();
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    const text = await readFile(path, "utf8");
    await appendFile(path, text.split("\n")[0]!.slice(0, 20));

    now += RECORD_TTL_MS + 1000;
    const later = new CommandRecordStore(path, () => now);
    assert.equal((await later.begin(claim("old"))).outcome, "new");
    await later.flush();
  });
});

test("output kept in a record is capped", async () => {
  const store = new CommandRecordStore();
  const begun = await store.begin(claim("big"));
  const record = store.finish(begun.record.id, { state: "succeeded", stdout: "x".repeat(300 * 1024) });
  assert.equal(record?.stdout?.length, 128 * 1024);
  assert.equal(record?.truncated, true);
});

test("the default path is the service's state directory", () => {
  assert.equal(defaultRecordsPath({ XDG_STATE_HOME: "/state" }, "/home/u"), join("/state", "frely", "commands.jsonl"));
  assert.equal(defaultRecordsPath({}, "/home/u"), join("/home/u", ".local", "state", "frely", "commands.jsonl"));
});
