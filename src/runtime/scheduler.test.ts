import assert from "node:assert/strict";
import test from "node:test";
import { FairRwScheduler } from "./scheduler.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("parallel reads may overlap", async () => {
  const scheduler = new FairRwScheduler(2);
  let active = 0;
  let peak = 0;
  const read = () => scheduler.read(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await sleep(20);
    active -= 1;
  });
  await Promise.all([read(), read()]);
  assert.equal(peak, 2);
});

test("queued write blocks later reads", async () => {
  const scheduler = new FairRwScheduler(4);
  const events: string[] = [];
  const first = scheduler.read(async () => {
    events.push("read1:start");
    await sleep(20);
    events.push("read1:end");
  });
  const write = scheduler.write(async () => {
    events.push("write:start");
    await sleep(5);
    events.push("write:end");
  });
  const second = scheduler.read(async () => {
    events.push("read2");
  });
  await Promise.all([first, write, second]);
  assert.deepEqual(events, ["read1:start", "read1:end", "write:start", "write:end", "read2"]);
});

test("a queued job leaves the queue when its signal aborts, and the jobs behind it still run", async () => {
  const scheduler = new FairRwScheduler(1);
  let release!: () => void;
  const first = scheduler.read(() => new Promise<void>((resolve) => { release = resolve; }));
  const controller = new AbortController();
  let ran = false;
  const cancelled = scheduler.write(async () => { ran = true; }, controller.signal);
  const behind = scheduler.read(async () => "behind");
  controller.abort(new Error("cancelled by relay"));
  await assert.rejects(cancelled, /cancelled by relay/u);
  release();
  await first;
  assert.equal(await behind, "behind");
  assert.equal(ran, false);
});

test("an aborted signal does not affect a job that already started", async () => {
  const scheduler = new FairRwScheduler(1);
  const controller = new AbortController();
  const started = scheduler.read(async () => { await sleep(10); return "done"; }, controller.signal);
  await sleep(1);
  controller.abort();
  assert.equal(await started, "done");
});

test("shared work does not take a command place, so slow commands filling the places do not hold it up", async () => {
  const scheduler = new FairRwScheduler(1);
  let release!: () => void;
  const slow = scheduler.read(() => new Promise<void>((resolve) => { release = resolve; }));
  const queuedBehind = scheduler.read(async () => "second command");
  const shared = await scheduler.shared(async () => "file write");
  assert.equal(shared, "file write");
  release();
  await slow;
  assert.equal(await queuedBehind, "second command");
});

test("an exclusive job waits for shared work, and shared work that arrives after it waits for the exclusive job", async () => {
  const scheduler = new FairRwScheduler(4);
  const events: string[] = [];
  let finishShared!: () => void;
  const first = scheduler.shared(() => new Promise<void>((resolve) => { finishShared = () => { events.push("shared 1 done"); resolve(); }; }));
  const exclusive = scheduler.write(async () => { events.push("exclusive ran"); });
  const later = scheduler.shared(async () => { events.push("shared 2 ran"); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, []);
  finishShared();
  await Promise.all([first, exclusive, later]);
  assert.deepEqual(events, ["shared 1 done", "exclusive ran", "shared 2 ran"]);
});

test("shared work that is still waiting leaves when its signal aborts", async () => {
  const scheduler = new FairRwScheduler(4);
  let release!: () => void;
  const running = scheduler.read(() => new Promise<void>((resolve) => { release = resolve; }));
  const exclusive = scheduler.write(async () => undefined);
  const controller = new AbortController();
  const waiting = scheduler.shared(async () => "never", controller.signal);
  controller.abort(new Error("gone"));
  await assert.rejects(waiting, /gone/u);
  release();
  await Promise.all([running, exclusive]);
});
