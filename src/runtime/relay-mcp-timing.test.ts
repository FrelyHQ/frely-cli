import test from "node:test";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./mcp.js";
import { withFrelyMeta } from "./relay-mcp.js";
import { diagnostic } from "./diagnostics.js";
import { Workspace } from "./workspace.js";
import type { CommandTiming } from "./process-tree.js";

const relayId = "11111111-2222-3333-4444-555555555555";

test("a tools/call result carries the relay id and the device-side timing in _meta", () => {
  const response = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }], _meta: { other: 1 } } };
  const out = withFrelyMeta(response, "tools/call", relayId, { queueMs: 5, prepMs: 7, execMs: 9 }, 25.4) as typeof response;
  assert.deepEqual(out.result._meta, { other: 1, "frely/requestId": relayId, "frely/timing": { queueMs: 5, prepMs: 7, execMs: 9, daemonMs: 25 } });
  assert.deepEqual(out.result.content, response.result.content);
});

test("a tools/call result without a measured command still gets the id and the total", () => {
  const out = withFrelyMeta({ jsonrpc: "2.0", id: 1, result: { content: [] } }, "tools/call", relayId, undefined, 3) as { result: { _meta: unknown } };
  assert.deepEqual(out.result._meta, { "frely/requestId": relayId, "frely/timing": { daemonMs: 3 } });
});

test("other methods, errors and empty responses are returned unchanged", () => {
  const list = { jsonrpc: "2.0", id: 1, result: { tools: [] } };
  assert.equal(withFrelyMeta(list, "tools/list", relayId, undefined, 1), list);
  const error = { jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Invalid Request" } };
  assert.equal(withFrelyMeta(error, "tools/call", relayId, undefined, 1), error);
  assert.equal(withFrelyMeta(null, "tools/call", relayId, undefined, 1), null);
});

test("the diagnostic log keeps the timing fields as rounded, non-negative numbers", () => {
  const lines: string[] = [];
  diagnostic((line) => lines.push(line), "mcp.command_timing", { requestId: relayId, tool: "process", queueMs: 12.6, prepMs: -4, execMs: 0.4 });
  const logged = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(logged.queueMs, 13);
  assert.equal(logged.prepMs, 0);
  assert.equal(logged.execMs, 0);
  assert.equal(logged.requestId, relayId);
});

test("runCommand reports how long it prepared and ran, also when the command fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-timing-"));
  try {
    const workspace = await Workspace.open(root);
    const ok: CommandTiming = {};
    await workspace.runCommand("node -e \"setTimeout(() => {}, 60)\"", ".", 10_000, undefined, [], {}, ok);
    assert.ok(ok.prepMs !== undefined && ok.prepMs >= 0);
    assert.ok(ok.execMs !== undefined && ok.execMs >= 50);
    const failed: CommandTiming = {};
    await assert.rejects(workspace.runCommand("node -e \"process.exit(3)\"", ".", 10_000, undefined, [], {}, failed));
    assert.ok(failed.prepMs !== undefined && failed.execMs !== undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a command that times out waiting for a slot still reports its queue time", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-queue-"));
  const timings: CommandTiming[] = [];
  const server = await createMcpServer(root, { onCommandTiming: (_id, _tool, timing) => { timings.push({ ...timing }); } });
  const client = new Client({ name: "timing-test", version: "1" });
  try {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    const call = (command: string, timeoutMs: number) => client.callTool({ name: "run_command", arguments: { command, timeoutMs, concurrency: "exclusive" } });
    const holder = call(`node -e "require('fs').writeFileSync('held', '1'); setTimeout(() => {}, 3000)"`, 20_000);
    // Wait until the first command really holds the slot; a fixed delay is not enough on a loaded machine.
    for (let tries = 0; !existsSync(join(root, "held")) && tries < 400; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    const refused = await call("node -e \"0\"", 200);
    assert.equal(refused.isError, true);
    assert.ok(timings.some((timing) => timing.execMs === undefined && (timing.queueMs ?? 0) >= 150));
    await holder;
  } finally {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
