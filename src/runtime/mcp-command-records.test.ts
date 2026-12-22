import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CommandRecordStore } from "./command-records.js";
import { createMcpServer } from "./mcp.js";
import type { CommandTiming } from "./process-tree.js";

type Session = { call: (args: Record<string, unknown>) => Promise<{ isError: boolean; text: string; json: any }>; close: () => Promise<void> };

async function open(root: string, records: CommandRecordStore, timings: CommandTiming[] = []): Promise<Session> {
  const server = await createMcpServer(root, { records, onCommandTiming: (_id, _tool, timing) => { timings.push({ ...timing }); } });
  const client = new Client({ name: "records-test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    async call(args) {
      const result = await client.callTool({ name: "process", arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
      const text = result.content[0]!.text;
      let json: unknown;
      try { json = JSON.parse(text); } catch { json = undefined; }
      return { isError: result.isError === true, text, json };
    },
    async close() { await client.close(); await server.close(); },
  };
}

async function withRoot<T>(work: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "frely-mcp-records-"));
  try { return await work(root); } finally { await rm(root, { recursive: true, force: true }); }
}

const appendX = `node -e "require('fs').appendFileSync('runs.txt', 'x')"`;

test("process action=run reports the command timing (the merged tool keeps it)", async () => {
  await withRoot(async (root) => {
    const timings: CommandTiming[] = [];
    const session = await open(root, new CommandRecordStore(), timings);
    try {
      assert.equal((await session.call({ action: "run", command: `node -e "0"` })).isError, false);
      assert.ok(timings.some((timing) => typeof timing.execMs === "number" && typeof timing.queueMs === "number"));
    } finally { await session.close(); }
  });
});

test("a run with an idempotencyKey executes once; a repeat returns the stored result", async () => {
  await withRoot(async (root) => {
    const session = await open(root, new CommandRecordStore());
    try {
      const first = await session.call({ action: "run", command: appendX, idempotencyKey: "job-1" });
      const second = await session.call({ action: "run", command: appendX, idempotencyKey: "job-1" });
      assert.equal(first.isError, false);
      assert.equal(second.isError, false);
      assert.equal(second.json.idempotentReplay, true);
      assert.equal(await readFile(join(root, "runs.txt"), "utf8"), "x");
      const conflict = await session.call({ action: "run", command: `node -e "0"`, idempotencyKey: "job-1" });
      assert.equal(conflict.isError, true);
      assert.match(conflict.text, /different command/u);
      assert.equal((await session.call({ action: "run", command: appendX, idempotencyKey: "bad key!" })).isError, true);
    } finally { await session.close(); }
  });
});

test("two calls with one key at the same time run the command once", async () => {
  await withRoot(async (root) => {
    const session = await open(root, new CommandRecordStore());
    try {
      const command = `node -e "require('fs').appendFileSync('runs.txt', 'x'); setTimeout(() => {}, 400)"`;
      const [a, b] = await Promise.all([session.call({ action: "run", command, idempotencyKey: "same" }), session.call({ action: "run", command, idempotencyKey: "same" })]);
      assert.equal(a.isError, false);
      assert.equal(b.isError, false);
      assert.equal(await readFile(join(root, "runs.txt"), "utf8"), "x");
      assert.equal([a, b].filter((reply) => reply.json.idempotentReplay === true).length, 1);
    } finally { await session.close(); }
  });
});

test("a command that failed is replayed as the same failure without running again", async () => {
  await withRoot(async (root) => {
    const session = await open(root, new CommandRecordStore());
    try {
      const command = `node -e "require('fs').appendFileSync('runs.txt', 'x'); process.exit(3)"`;
      const first = await session.call({ action: "run", command, idempotencyKey: "fail-1" });
      const second = await session.call({ action: "run", command, idempotencyKey: "fail-1" });
      assert.equal(first.isError, true);
      assert.match(first.text, /status 3/u);
      assert.equal(second.isError, true);
      assert.match(second.text, /status 3/u);
      assert.match(second.text, /not run again/u);
      assert.equal(await readFile(join(root, "runs.txt"), "utf8"), "x");
      const status = await session.call({ action: "status", idempotencyKey: "fail-1" });
      assert.equal(status.json.state, "failed");
      assert.equal(status.json.exitCode, 3);
    } finally { await session.close(); }
  });
});

test("a key survives the session: a new session with the same records replays instead of running", async () => {
  await withRoot(async (root) => {
    const records = new CommandRecordStore();
    const first = await open(root, records);
    await first.call({ action: "run", command: appendX, idempotencyKey: "carry" });
    await first.close();
    const second = await open(root, records);
    try {
      const replay = await second.call({ action: "run", command: appendX, idempotencyKey: "carry" });
      assert.equal(replay.json.idempotentReplay, true);
      assert.equal(await readFile(join(root, "runs.txt"), "utf8"), "x");
    } finally { await second.close(); }
  });
});

test("start with a key starts one process; status finds it; closing the session records how it ended", async () => {
  await withRoot(async (root) => {
    const records = new CommandRecordStore();
    const session = await open(root, records);
    const command = `node -e "setTimeout(() => {}, 30000)"`;
    const started = await session.call({ action: "start", command, idempotencyKey: "srv" });
    const again = await session.call({ action: "start", command, idempotencyKey: "srv" });
    assert.equal(started.isError, false);
    assert.equal(again.json.id, started.json.id);
    assert.equal(again.json.idempotentReplay, true);
    const status = await session.call({ action: "status", processId: started.json.id });
    assert.equal(status.json.state, "running");
    assert.equal(status.json.key, "srv");
    const listed = await session.call({ action: "status" });
    assert.equal(listed.json.records.length, 1);

    await session.close();
    const record = records.find({ processId: started.json.id });
    assert.equal(record?.state, "aborted");
    assert.match(record?.reason ?? "", /session closed/u);
  });
});

test("a start that ends quickly is recorded as succeeded with its exit code", async () => {
  await withRoot(async (root) => {
    const session = await open(root, new CommandRecordStore());
    try {
      const command = `node -e "process.exit(0)"`;
      const first = await session.call({ action: "start", command, idempotencyKey: "quick" });
      assert.equal(first.isError, false);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const status = await session.call({ action: "status", idempotencyKey: "quick" });
      assert.equal(status.json.state, "succeeded");
      assert.equal(status.json.exitCode, 0);
    } finally { await session.close(); }
  });
});

test("status says plainly when it knows nothing about a key", async () => {
  await withRoot(async (root) => {
    const session = await open(root, new CommandRecordStore());
    try {
      const reply = await session.call({ action: "status", idempotencyKey: "nope" });
      assert.equal(reply.isError, true);
      assert.match(reply.text, /No record/u);
    } finally { await session.close(); }
  });
});

test("a process stopped with process action=stop is recorded as stopped, on every platform", async () => {
  await withRoot(async (root) => {
    const records = new CommandRecordStore();
    const session = await open(root, records);
    try {
      const started = await session.call({ action: "start", command: `node -e "setTimeout(() => {}, 30000)"` });
      assert.equal((await session.call({ action: "stop", processId: started.json.id })).isError, false);
      for (let tries = 0; records.find({ processId: started.json.id })?.state === "running" && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      const status = await session.call({ action: "status", processId: started.json.id });
      assert.equal(status.json.state, "aborted");
      assert.match(status.json.reason, /Stopped/u);
    } finally { await session.close(); }
  });
});
