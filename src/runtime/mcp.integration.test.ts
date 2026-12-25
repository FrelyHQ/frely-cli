import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { siteLoginAvailable } from "../vault/site-login.js";
import { createMcpServer, LOCAL_MCP_TOOLS } from "./mcp.js";

test("MCP client can list and call frely-cli tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-"));
  await writeFile(join(root, "hello.txt"), "hello from frely\n");
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const tools = await client.listTools();
    // site_login is listed only where ego lite is installed (macOS with ego-browser), so the expectation follows the host.
    assert.deepEqual(tools.tools.map((tool) => tool.name), [...(siteLoginAvailable() ? ["site_login"] : []), "local_task", "read", "edit_file", "web_fetch", "process"]);
    assert.equal(tools.tools.find((tool) => tool.name === "read")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find((tool) => tool.name === "edit_file")?.annotations?.destructiveHint, true);
    const hints = new Map<string, [boolean, boolean, boolean]>([
      ["read", [true, false, false]], ["edit_file", [false, true, false]], ["web_fetch", [true, false, true]], ["process", [false, true, true]],
      ["site_login", [false, false, true]], ["local_mcp_list", [true, false, false]], ["local_mcp_call", [false, true, true]], ["local_task", [false, true, false]],
    ]);
    for (const listed of [...tools.tools, ...LOCAL_MCP_TOOLS]) {
      const { readOnlyHint, destructiveHint, openWorldHint } = listed.annotations ?? {};
      for (const hint of [readOnlyHint, destructiveHint, openWorldHint]) assert.equal(typeof hint, "boolean", `${listed.name} sets all three hints`);
      assert.deepEqual([readOnlyHint, destructiveHint, openWorldHint], hints.get(listed.name), listed.name);
    }
    assert.match(tools.tools.find((tool) => tool.name === "process")?.description ?? "", /refused when this device cannot sandbox/u);
    // The relay-made approval tools are never listed; only the agent-facing local_task is.
    for (const hidden of ["local_task_approve_prepare", "local_task_approve_apply", "task_local_control"]) {
      assert.ok(!tools.tools.some((tool) => tool.name === hidden), `${hidden} stays hidden`);
    }
    assert.match(tools.tools.find((tool) => tool.name === "local_task")?.description ?? "", /relay approval flow/u);
    for (const merged of ["workspace_info", "list_directory", "search_files", "read_file", "write_file", "apply_patch", "delete_path", "move_path", "run_command", "read_file_lines", "stat_path", "find_files", "create_directory", "start_process", "list_processes", "read_process", "write_process", "stop_process"]) {
      assert.ok(!tools.tools.some((tool) => tool.name === merged), `${merged} is merged into another tool`);
    }
    const result = await client.callTool({ name: "read_file", arguments: { path: "hello.txt" } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.content, [{ type: "text", text: "hello from frely\n" }]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("merged tools cover the former separate tools and old names still answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-merged-"));
  await writeFile(join(root, "a.txt"), "one\ntwo\nthree\n");
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const text = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return (result.content as Array<{ text: string }>)[0]!.text;
  };
  try {
    assert.equal(await text("read_file", { path: "a.txt", startLine: 2, endLine: 2 }), await text("read_file_lines", { path: "a.txt", startLine: 2, endLine: 2 }));
    assert.equal(JSON.parse(await text("list_directory", { path: "a.txt" })).type, "file");
    assert.equal(JSON.parse(await text("list_directory", { path: "." })).length, 1);
    assert.equal(JSON.parse(await text("list_directory", { path: ".", stat: true })).type, "directory");
    assert.deepEqual(JSON.parse(await text("search_files", { query: "*.txt", mode: "name" })), ["a.txt"]);
    assert.ok(JSON.parse(await text("search_files", { query: "two" })).length > 0);
    await text("write_file", { path: "sub/dir", directory: true });
    assert.equal(JSON.parse(await text("list_directory", { path: "sub/dir", stat: true })).type, "directory");
    assert.deepEqual(JSON.parse(await text("process", { action: "list" })), []);
    const started = JSON.parse(await text("process", { action: "start", command: "echo hi; sleep 5" }));
    const id = started.id ?? started.processId;
    assert.ok(id, JSON.stringify(started));
    assert.equal(JSON.parse(await text("list_processes", {})).length, 1);
    await text("process", { action: "stop", processId: id });
    const bad = await client.callTool({ name: "process", arguments: { action: "nope" } });
    assert.equal(bad.isError, true);

    assert.equal(await text("read", { action: "read", path: "a.txt", startLine: 2, endLine: 2 }), await text("read_file_lines", { path: "a.txt", startLine: 2, endLine: 2 }));
    assert.equal(await text("read", { action: "read", path: "a.txt" }), "one\ntwo\nthree\n");
    assert.equal(JSON.parse(await text("read", { action: "list", path: "a.txt" })).type, "file");
    assert.deepEqual(JSON.parse(await text("read", { action: "find", query: "*.txt" })), ["a.txt"]);
    assert.ok(JSON.parse(await text("read", { action: "search", query: "two" })).length > 0);
    assert.ok(Array.isArray(JSON.parse(await text("read", { action: "roots" })).workspaces));
    assert.equal((await client.callTool({ name: "read", arguments: { action: "toString" } })).isError, true);
    await text("edit_file", { path: "new/b.txt", content: "x\ny\n" });
    await text("edit_file", { path: "new/b.txt", edits: [{ startLine: 2, endLine: 2, replacement: "z" }] });
    assert.equal(await readFile(join(root, "new/b.txt"), "utf8"), "x\nz\n");
    assert.equal((await client.callTool({ name: "edit_file", arguments: { path: "new/b.txt" } })).isError, true);
    assert.match(JSON.stringify(JSON.parse(await text("process", { action: "run", command: "echo merged-run" }))), /merged-run/);
  } finally {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("run_command executes independent commands concurrently by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-parallel-"));
  await writeFile(join(root, "barrier.cjs"), `
const fs = require("node:fs");
const [mine, other] = process.argv.slice(2);
fs.writeFileSync(mine, "");
const deadline = Date.now() + 2000;
const timer = setInterval(() => {
  if (fs.existsSync(other)) {
    clearInterval(timer);
    process.exit(0);
  }
  if (Date.now() >= deadline) {
    clearInterval(timer);
    process.exit(2);
  }
}, 10);
`);
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-parallel-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const [first, second] = await Promise.all([
      client.callTool({ name: "run_command", arguments: { command: "node barrier.cjs a.ready b.ready", timeoutMs: 5000 } }),
      client.callTool({ name: "run_command", arguments: { command: "node barrier.cjs b.ready a.ready", timeoutMs: 5000 } }),
    ]);
    assert.equal(first.isError, undefined, JSON.stringify(first.content));
    assert.equal(second.isError, undefined, JSON.stringify(second.content));
  } finally {
    await client.close();
    await server.close();
  }
});

test("run_command exclusive mode serializes commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-exclusive-"));
  await writeFile(join(root, "exclusive.cjs"), `
const fs = require("node:fs");
try {
  fs.writeFileSync("exclusive.lock", String(process.pid), { flag: "wx" });
} catch {
  process.exit(3);
}
setTimeout(() => {
  fs.unlinkSync("exclusive.lock");
}, 150);
`);
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-exclusive-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const [first, second] = await Promise.all([
      client.callTool({ name: "run_command", arguments: { command: "node exclusive.cjs", timeoutMs: 5000, concurrency: "exclusive" } }),
      client.callTool({ name: "run_command", arguments: { command: "node exclusive.cjs", timeoutMs: 5000, concurrency: "exclusive" } }),
    ]);
    assert.equal(first.isError, undefined, JSON.stringify(first.content));
    assert.equal(second.isError, undefined, JSON.stringify(second.content));
  } finally {
    await client.close();
    await server.close();
  }
});


test("MCP shutdown waits for command processes to release the workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-shutdown-"));
  await writeFile(join(root, "hold.cjs"), `
const fs = require("node:fs");
const marker = process.argv[2];
fs.writeFileSync(marker, String(process.pid));
setInterval(() => {}, 1000);
`);
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-shutdown-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  let running: Promise<unknown> | undefined;
  try {
    const persistent = await client.callTool({
      name: "process",
      arguments: { action: "start", command: "node hold.cjs persistent.ready" },
    });
    assert.equal(persistent.isError, undefined, JSON.stringify(persistent.content));

    running = client.callTool({
      name: "run_command",
      arguments: { command: "node hold.cjs command.ready", timeoutMs: 5000 },
    }).then(() => undefined, () => undefined);

    for (const marker of ["persistent.ready", "command.ready"]) {
      let pid = 0;
      for (let attempt = 0; attempt < 100 && !pid; attempt += 1) {
        pid = await readFile(join(root, marker), "utf8").then(Number, () => 0);
        if (!pid) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(pid > 0, `${marker} process must start before shutdown`);
    }

    await client.close();
    await server.close();
    await running;
    await rm(root, { recursive: true, force: true });
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await running?.catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a failing run_command returns its stderr and stdout, not only the exit status", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-fail-"));
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-fail-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "run_command", arguments: { command: `node -e "console.log('out-text'); console.error('err-text'); process.exit(3)"`, timeoutMs: 5000 } });
    assert.equal(result.isError, true);
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    assert.match(text, /^MCP command exited with status 3\./);
    assert.match(text, /err-text/);
    assert.match(text, /out-text/);
  } finally {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("only the exact command `frely self update` counts as a self-update request", async () => {
  const { isSelfUpdateCommand } = await import("./mcp.js");
  assert.equal(isSelfUpdateCommand("run_command", { command: "  frely   self   update " }), true);
  assert.equal(isSelfUpdateCommand("process", { action: "run", command: "frely self update" }), true);
  for (const command of ["frely self update --x", "frely self update; rm -rf ~", "frely self update && id", "./frely self update", "sudo frely self update", "frely self updates", "frely update"]) assert.equal(isSelfUpdateCommand("run_command", { command }), false, command);
  assert.equal(isSelfUpdateCommand("start_process", { command: "frely self update" }), false);
});

test("process vaultItem needs an unlocked vault and run or start; nothing runs otherwise", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-vault-"));
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-vault-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const textOf = (result: Awaited<ReturnType<typeof client.callTool>>) => (result.content as Array<{ text: string }>)[0]!.text;
    const locked = await client.callTool({ name: "process", arguments: { action: "run", command: "touch ran.txt", vaultItem: "zen-quant webhook" } });
    assert.equal(locked.isError, true);
    assert.match(textOf(locked), /vault is locked/u);
    const listed = await client.callTool({ name: "process", arguments: { action: "list", vaultItem: "zen-quant webhook" } });
    assert.match(textOf(listed), /only with process action run or start/u);
    assert.equal((await client.callTool({ name: "read", arguments: { action: "list", path: "." } })).content!.toString().includes("ran.txt"), false);
    const tools = await client.listTools();
    assert.equal(typeof (tools.tools.find((tool) => tool.name === "process")!.inputSchema.properties as Record<string, unknown>).vaultItem, "object");
  } finally {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("local_task lists and adds device tasks, and refuses approve on the device", async () => {
  const root = await mkdtemp(join(tmpdir(), "frely-cli-mcp-local-task-"));
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const server = await createMcpServer(root);
  const client = new Client({ name: "frely-cli-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const added = await client.callTool({ name: "local_task", arguments: { action: "add", name: "daily", command: "echo hi", cwd: root, cron: "30 9 * * *", timezone: "UTC" } });
    assert.equal(added.isError, undefined, JSON.stringify(added.content));
    const listed = await client.callTool({ name: "local_task", arguments: { action: "list" } });
    const tasks = JSON.parse((listed.content as Array<{ text: string }>)[0]!.text).tasks as Array<Record<string, unknown>>;
    assert.deepEqual(tasks.map((task) => [task.name, task.cron, task.approved]), [["daily", "30 9 * * *", null]]);
    const approve = await client.callTool({ name: "local_task", arguments: { action: "approve", name: "daily", mode: "root" } });
    assert.equal(approve.isError, true);
    assert.match((approve.content as Array<{ text: string }>)[0]!.text, /relay approval flow/u);
  } finally {
    await client.close();
    await server.close();
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    await rm(root, { recursive: true, force: true });
  }
});
