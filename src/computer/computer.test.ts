import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAppAllowed, isBlockedApp, redactBlockedAppLines } from "./guard.js";
import { decodePngPixels, downscalePng, encodeRgbaPng } from "./image.js";
import type { OcuBackend, OcuResult, OcuTool } from "./ocu.js";
import { ComputerToolset } from "./toolset.js";
import type { ComputerAuditEntry } from "./state.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { computerLocallyEnabled, createComputerMcpServer } from "./server.js";
import { runComputerCommand } from "./command.js";
import { addManualEntry, loadManualEntries, LocalMcpHub } from "../runtime/local-mcp.js";
import { builtinLocalMcps } from "./builtin.js";
import { MAC_OCU_SCOPED_ENV, OCU_MIN_VERSION, OcuNotInstalledError, StdioOcuBackend } from "./ocu.js";
import { RoutingBackend } from "./routing-backend.js";
import { applyLeaseProbe, lockedUseLeaseReady, parseLockedUseSessionLog, parseLockedUseStatus } from "./locked-use.js";

test("blocklist covers terminals, password managers, OS prompts, settings and Frely, by name and bundle id", () => {
  for (const app of ["Terminal", "com.apple.Terminal", "iTerm2", "com.googlecode.iterm2", "Windows Terminal", "powershell.exe", "gnome-terminal", "1Password", "com.1password.1password", "Bitwarden", "KeePassXC", "Keychain Access", "SecurityAgent", "consent.exe", "System Settings", "com.apple.systempreferences", "Frely", "com.frely.app", "  TERMINAL  "]) {
    assert.equal(isBlockedApp(app), true, app);
  }
  for (const app of ["Safari", "com.apple.Safari", "Notes", "Google Chrome", "Slack", "Microsoft Word", "firefox"]) assert.equal(isBlockedApp(app), false, app);
});

test("app argument must be a name: pids, empty and oversized values are refused", () => {
  assert.throws(() => assertAppAllowed("1234"), /Process ids/);
  assert.throws(() => assertAppAllowed(""), /non-empty/);
  assert.throws(() => assertAppAllowed(undefined), /non-empty/);
  assert.throws(() => assertAppAllowed("x".repeat(201)), /too long/);
  assert.throws(() => assertAppAllowed("Terminal"), /always blocked/);
  assert.equal(assertAppAllowed("Safari"), "Safari");
});

test("list output never advertises a blocked app", () => {
  const text = ["Safari — com.apple.Safari — running", "Terminal — com.apple.Terminal — running", "1Password — com.1password.1password — 12 uses", "Notes — com.apple.Notes — running"].join("\n");
  assert.equal(redactBlockedAppLines(text), "Safari — com.apple.Safari — running\nNotes — com.apple.Notes — running");
});

function checker(width: number, height: number): Buffer {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const i = (y * width + x) * 4;
    const dark = ((x >> 4) + (y >> 4)) % 2 === 0;
    pixels[i] = dark ? 20 : 235; pixels[i + 1] = dark ? 40 : 235; pixels[i + 2] = dark ? 200 : 235; pixels[i + 3] = 255;
  }
  return encodeRgbaPng(width, height, pixels);
}

test("screenshots are downscaled to the long-edge cap with the scale reported; small ones pass through", () => {
  const big = downscalePng(checker(2560, 1600), 1280)!;
  assert.deepEqual([big.width, big.height, big.scale], [1280, 800, 2]);
  const decoded = decodePngPixels(big.data)!;
  assert.deepEqual([decoded.width, decoded.height, decoded.channels], [1280, 800, 4]);
  assert.ok(big.data.length < 2 * 1024 * 1024);
  const small = checker(640, 400);
  const same = downscalePng(small, 1280)!;
  assert.equal(same.scale, 1);
  assert.equal(same.data, small);
  assert.equal(downscalePng(Buffer.from("not a png"), 1280), null);
});

const TOOLS: OcuTool[] = [
  ...["list_apps", "list_windows", "get_app_state", "click", "perform_secondary_action", "scroll", "drag", "type_text", "press_key", "set_value"].map((name) => ({ name, description: `${name} desc. This tool is part of plugin \`Computer Use\`.`, inputSchema: { type: "object" } })),
  { name: "run_shell", description: "must stay hidden", inputSchema: { type: "object" } },
];

function fakeBackend(png: Buffer): OcuBackend & { calls: { name: string; args: Record<string, unknown> }[] } {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    listTools: async () => TOOLS,
    callTool: async (name, args): Promise<OcuResult> => {
      calls.push({ name, args });
      if (name === "list_apps") return { content: [{ type: "text", text: "Safari — com.apple.Safari\nTerminal — com.apple.Terminal" }] };
      if (name === "get_app_state") return { content: [{ type: "text", text: "tree" }, { type: "image", data: png.toString("base64"), mimeType: "image/png" }] };
      return { content: [{ type: "text", text: "ok" }] };
    },
    close: async () => undefined,
  };
}

test("toolset exposes only the reviewed tools, prefixed, and only while locally enabled", async () => {
  let enabled = false;
  const toolset = new ComputerToolset({ backend: fakeBackend(checker(100, 100)), isLocallyEnabled: async () => enabled, audit: async () => undefined });
  assert.deepEqual(await toolset.listTools(), []);
  const refused = await toolset.call("click", { app: "Safari", x: 1, y: 1 });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text!, /turned off/);
  enabled = true;
  const names = (await toolset.listTools()).map((tool) => tool.name);
  assert.equal(names.length, 10);
  assert.ok(names.every((name) => name.startsWith("")));
  assert.ok(!names.includes("run_shell"));
  assert.ok(!(await toolset.listTools())[0]!.description!.includes("plugin"));
  assert.equal((await toolset.call("run_shell", {})).isError, true);
});

test("blocked apps never reach the backend; list is redacted; audit holds metadata only", async () => {
  const backend = fakeBackend(checker(100, 100));
  const audit: ComputerAuditEntry[] = [];
  const toolset = new ComputerToolset({ backend, isLocallyEnabled: async () => true, audit: async (entry) => { audit.push(entry); } });
  const blocked = await toolset.call("type_text", { app: "com.apple.Terminal", text: "rm -rf ~" });
  assert.equal(blocked.isError, true);
  assert.equal(backend.calls.length, 0);
  const list = await toolset.call("list_apps", {});
  assert.equal(list.content[0]!.text, "Safari — com.apple.Safari");
  await toolset.call("type_text", { app: "Safari", text: "secret typed text" });
  assert.equal(audit.length, 3);
  assert.deepEqual(audit.map((entry) => entry.ok), [false, true, true]);
  assert.equal(audit[0]!.reason, "blocked");
  assert.ok(!JSON.stringify(audit).includes("secret typed text") && !JSON.stringify(audit).includes("rm -rf"));
});

test("background parameters pass through; other upstream tools and native pointer policies stay outside Frely's computer contract", async () => {
  const backend = fakeBackend(checker(100, 100));
  backend.listTools = async () => [...TOOLS.map((tool) => ({
    ...tool, description: "Unsafe upstream capability description",
    inputSchema: { type: "object", properties: { app: {}, key_method: {}, window_id: {}, scroll_mode: {}, window_placement: {} } },
  })), { name: "query", inputSchema: { type: "object" } }];
  const toolset = new ComputerToolset({ backend, isLocallyEnabled: async () => true, audit: async () => undefined });
  const reviewed = await toolset.listTools();
  assert.equal(reviewed.length, 10);
  assert.ok(!JSON.stringify(reviewed).match(/scroll_mode|window_placement|"global"|Unsafe upstream/));
  assert.ok(JSON.stringify(reviewed).match(/key_method/) && JSON.stringify(reviewed).match(/window_id/));
  assert.deepEqual(reviewed.find((tool) => tool.name === "scroll")?.inputSchema.required, ["app", "element_index", "direction"]);

  for (const [tool, args] of [
    ["get_app_state", { app: "Safari", window_id: 0 }],
    ["get_app_state", { app: "Safari", window_placement: "agent_display" }],
    ["press_key", { app: "Safari", key: "Return", key_method: "global" }],
    ["type_text", { app: "Safari", text: "example", key_method: "global" }],
    ["click", { app: "Safari", x: 1, y: 2, click_method: "global" }],
    ["scroll", { app: "Safari", direction: "down", x: 1, y: 2 }],
    ["scroll", { app: "Safari", direction: "down", element_index: "1", scroll_mode: "global" }],
    ["get_app_state", { app: "Safari", max_tree_nodes: Infinity }],
    ["list_windows", {}],
  ] as const) {
    assert.equal((await toolset.call(tool, args)).isError, true);
  }
  assert.equal(backend.calls.length, 0);
  await toolset.call("list_windows", { app: "Safari" });
  await toolset.call("get_app_state", { app: "Safari", window_id: 5, max_tree_nodes: 30, text_limit: "max" });
  await toolset.call("type_text", { app: "Safari", text: "hi" });
  await toolset.call("press_key", { app: "Safari", key: "Return", key_method: "auto" });
  await toolset.call("click", { app: "Safari", x: 1, y: 2 });
  await toolset.call("click", { app: "Safari", element_index: "3" });
  await toolset.call("scroll", { app: "Safari", direction: "down", element_index: "1", pages: 0.5 });
  assert.deepEqual(backend.calls, [
    { name: "list_windows", args: { app: "Safari" } },
    { name: "get_app_state", args: { app: "Safari", window_id: 5, max_tree_nodes: 30, text_limit: "max" } },
    { name: "type_text", args: { app: "Safari", text: "hi", key_method: "sky_key" } },
    { name: "press_key", args: { app: "Safari", key: "Return", key_method: "auto" } },
    { name: "click", args: { app: "Safari", x: 1, y: 2, click_method: "sky_click" } },
    { name: "click", args: { app: "Safari", element_index: "3" } },
    { name: "scroll", args: { app: "Safari", direction: "down", element_index: "1", pages: 0.5 } },
  ]);
  assert.equal(OCU_MIN_VERSION, "1.1.7"); // external floor on every platform
  assert.deepEqual(MAC_OCU_SCOPED_ENV, {
    OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS: "0",
    OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_ENABLED: "false",
    OPEN_COMPUTER_USE_VISUAL_CURSOR: "0",
    OPEN_COMPUTER_USE_IMAGE_FORMAT: "png",
  });
});

test("model coordinates are mapped back to device pixels using the latest screenshot scale of that app", async () => {
  const backend = fakeBackend(checker(2560, 1600));
  const toolset = new ComputerToolset({ backend, isLocallyEnabled: async () => true, audit: async () => undefined });
  const state = await toolset.call("get_app_state", { app: "Safari" });
  const image = state.content.find((item) => item.type === "image")!;
  assert.deepEqual([decodePngPixels(Buffer.from(image.data!, "base64"))!.width], [1280]);
  await toolset.call("click", { app: "Safari", x: 100, y: 50 });
  await toolset.call("drag", { app: "Safari", from_x: 10, from_y: 20, to_x: 30, to_y: 40 });
  await toolset.call("click", { app: "Notes", x: 100, y: 50, click_method: "sky_click" });
  assert.deepEqual(backend.calls[1]!.args, { app: "Safari", x: 200, y: 100, click_method: "sky_click" });
  assert.deepEqual(backend.calls[2]!.args, { app: "Safari", from_x: 20, from_y: 40, to_x: 60, to_y: 80 });
  assert.deepEqual(backend.calls[3]!.args, { app: "Notes", x: 100, y: 50, click_method: "sky_click" });
});

test("the MCP server lists the reviewed tools and passes image blocks through intact", async () => {
  const toolset = new ComputerToolset({ backend: fakeBackend(checker(2560, 1600)), isLocallyEnabled: async () => true, audit: async () => undefined });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createComputerMcpServer(toolset);
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 10);
    assert.ok(!tools.some((tool) => tool.name === "run_shell"));
    const blocked = await client.callTool({ name: "click", arguments: { app: "Terminal", x: 1, y: 1 } });
    assert.equal(blocked.isError, true);
    const called = await client.callTool({ name: "get_app_state", arguments: { app: "Safari" } });
    const image = (called.content as { type: string; data?: string; mimeType?: string }[]).find((item) => item.type === "image");
    assert.equal(image?.mimeType, "image/png");
    assert.equal(decodePngPixels(Buffer.from(image!.data!, "base64"))!.width, 1280);
    assert.ok(Buffer.byteLength(JSON.stringify(called)) < 6 * 1024 * 1024);
  } finally {
    await client.close();
  }
});

test("computer use is built in: offered without registration, `off` is a local veto and `on` lifts it", async () => {
  const home = await mkdtemp(join(tmpdir(), "frely-computer-cmd-"));
  const previous = process.env.XDG_CONFIG_HOME;
  const previousBin = process.env.FRELY_COMPUTER_BIN;
  process.env.XDG_CONFIG_HOME = home;
  process.env.FRELY_COMPUTER_BIN = join(home, "ocu-stub");
  await writeFile(process.env.FRELY_COMPUTER_BIN, "stub");
  try {
    // Nothing is registered, yet the device offers `computer`.
    assert.deepEqual(await loadManualEntries(), []);
    const offered = await builtinLocalMcps("/cli/index.js");
    assert.equal(offered[0]?.name, "computer");
    assert.equal(offered[0]?.transport, "stdio");
    assert.deepEqual(offered[0] && offered[0].transport === "stdio" ? offered[0].args.slice(-3) : [], ["link", "computer", "mcp"]);
    assert.equal(await computerLocallyEnabled(), true);
    assert.match(await runComputerCommand(["status"]), /allowed here/);
    // The veto removes it from the device's offer and from the toolset at once.
    assert.match(await runComputerCommand(["off"]), /blocked on this device/);
    assert.deepEqual(await builtinLocalMcps("/cli/index.js"), []);
    assert.equal(await computerLocallyEnabled(), false);
    assert.equal(JSON.parse(await runComputerCommand(["status", "--json"])).enabled, false);
    assert.match(await runComputerCommand(["off"]), /already blocked/);
    // Enable lifts the veto and drops an entry an older `frely link computer on` registered by hand.
    await addManualEntry({ name: "computer", transport: "stdio", command: "old", args: [] });
    assert.match(await runComputerCommand(["on"]), /stays off until you turn it on/);
    assert.equal((await builtinLocalMcps("/cli/index.js")).length, 1);
    assert.equal((await loadManualEntries()).some((item) => item.name === "computer"), false);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    if (previousBin === undefined) delete process.env.FRELY_COMPUTER_BIN; else process.env.FRELY_COMPUTER_BIN = previousBin;
    await rm(home, { recursive: true, force: true });
  }
});

test("the hub lists the built-in computer entry first, a manual entry of that name wins, and the veto hides it", async () => {
  const builtin = async () => [{ name: "computer", source: "manual" as const, transport: "stdio" as const, command: "frely", args: ["link", "computer", "mcp"] }];
  const manual = [{ name: "notes", source: "manual" as const, transport: "http" as const, url: "http://127.0.0.1:9/mcp" }];
  const scanned = async (loadBuiltin: () => Promise<never[] | Awaited<ReturnType<typeof builtin>>>, loadManual = async () => manual) => {
    const hub = new LocalMcpHub({ loadManual, loadBuiltin, discovery: { listPorts: async () => [], probe: async () => null } });
    await hub.refresh();
    return hub.capabilities();
  };
  assert.deepEqual(await scanned(builtin), [{ name: "computer", transport: "stdio" }, { name: "notes", transport: "http" }]);
  assert.deepEqual(await scanned(async () => []), [{ name: "notes", transport: "http" }]);
  assert.deepEqual(await scanned(builtin, async () => [{ name: "computer", source: "manual" as const, transport: "http" as const, url: "http://127.0.0.1:9/mcp" }]), [{ name: "computer", transport: "http" }]);
});

test("a missing external OCU is install guidance, never a silent download", async () => {
  const backend = new StdioOcuBackend(async () => { throw new OcuNotInstalledError(); });
  await assert.rejects(backend.listTools(), (error: unknown) =>
    error instanceof OcuNotInstalledError
    && /not installed/u.test(error.message)
    && /npm i -g open-computer-use/u.test(error.message)
    && /never downloads or installs/u.test(error.message));
  const missingBinary = new StdioOcuBackend(async () => "/nonexistent/OpenComputerUse");
  await assert.rejects(missingBinary.listTools(), /not installed.*expected \/nonexistent\/OpenComputerUse/su);
  assert.equal(OCU_MIN_VERSION, "1.1.7");
  assert.equal(MAC_OCU_SCOPED_ENV.OPEN_COMPUTER_USE_IMAGE_FORMAT, "png");
});

test("runtime use managed explains the managed runtime is gone; status guides installation", async () => {
  const home = await mkdtemp(join(tmpdir(), "frely-computer-managed-"));
  const previous = process.env.XDG_CONFIG_HOME;
  const previousBin = process.env.FRELY_COMPUTER_BIN;
  process.env.XDG_CONFIG_HOME = home;
  delete process.env.FRELY_COMPUTER_BIN;
  try {
    await assert.rejects(runComputerCommand(["runtime", "use", "managed"]),
      /managed computer-use runtime has been removed.*npm i -g open-computer-use/su);
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    if (previousBin === undefined) delete process.env.FRELY_COMPUTER_BIN; else process.env.FRELY_COMPUTER_BIN = previousBin;
    await rm(home, { recursive: true, force: true });
  }
});

test("a missing-permission error is rewritten and starts doctor once per interval", async () => {
  const backend: OcuBackend = {
    listTools: async () => [],
    callTool: async () => ({ isError: true, content: [{ type: "text", text: "Accessibility permission is required. Run `open-computer-use doctor`." }] }),
    close: async () => undefined,
  };
  let doctorRuns = 0;
  const toolset = new ComputerToolset({ backend, isLocallyEnabled: async () => true, audit: async () => undefined, runDoctor: async () => { doctorRuns += 1; } });
  const first = await toolset.call("click", { app: "Safari", x: 1, y: 1 });
  await toolset.call("click", { app: "Safari", x: 1, y: 1 });
  assert.equal(first.isError, true);
  assert.match(first.content[0]!.text!, /frely doctor computer/);
  assert.doesNotMatch(first.content[0]!.text!, /open-computer-use doctor/);
  assert.equal(doctorRuns, 1);
});

test("Locked Use unavailable is explained with lease evidence; prepare runs throttled, never for list_apps", async () => {
  const backend: OcuBackend = {
    listTools: async () => [],
    callTool: async (name) => name === "list_apps"
      ? { content: [{ type: "text", text: "Safari — com.apple.Safari" }] }
      : { isError: true, content: [{ type: "text", text: "Locked Use is unavailable. Enable and validate it in Open Computer Use settings." }] },
    close: async () => undefined,
  };
  const audit: ComputerAuditEntry[] = [];
  let prepares = 0;
  const toolset = new ComputerToolset({
    backend, isLocallyEnabled: async () => true,
    audit: async (entry) => { audit.push(entry); },
    prepareLockedUse: async () => { prepares += 1; },
    lockedUseProbe: async () => ({
      lastAttemptEndedAt: "2026-12-24T15:56:53.000Z", outcome: "never-unlocked" as const, ageSeconds: 900, stopReason: "stopRequested",
    }),
    lockedUseRetryDelaysMs: [1, 1],
    lockedUseRetryWait: async () => undefined,
  });
  await toolset.call("list_apps", {});
  assert.equal(prepares, 0);
  const first = await toolset.call("get_app_state", { app: "Safari" });
  const second = await toolset.call("get_app_state", { app: "Safari" });
  // 1 throttled prepare + 2 retry prepares per call; the second call's initial prepare is throttled.
  assert.equal(prepares, 5);
  assert.equal(first.isError, true);
  assert.match(first.content[0]!.text!, /awaitingManualUnlock/);
  assert.match(first.content[0]!.text!, /2026-12-24T15:56:53/);
  assert.match(second.content[0]!.text!, /Unlock the Mac once by hand/);
  assert.deepEqual(audit.map((entry) => entry.reason), [undefined, "locked_use_unavailable", "locked_use_unavailable"]);
});

test("Locked Use stale parked state recovers via backend restart + prepare retry", async () => {
  let calls = 0;
  let restarts = 0;
  let prepares = 0;
  const backend: OcuBackend = {
    listTools: async () => [],
    callTool: async () => {
      calls += 1;
      return calls < 3
        ? { isError: true, content: [{ type: "text", text: "Locked Use is unavailable. Enable and validate it in Open Computer Use settings." }] }
        : { content: [{ type: "text", text: "window ok" }] };
    },
    close: async () => undefined,
    restart: async () => { restarts += 1; },
  };
  const toolset = new ComputerToolset({
    backend, isLocallyEnabled: async () => true, audit: async () => undefined,
    prepareLockedUse: async () => { prepares += 1; },
    lockedUseProbe: async () => ({
      lastAttemptEndedAt: "2026-12-25T04:44:31.000Z", outcome: "never-unlocked" as const, ageSeconds: 18_000,
    }),
    lockedUseLockedSince: async () => Date.parse("2026-12-25T09:50:00.000Z"),
    lockedUseRetryDelaysMs: [1, 1],
    lockedUseRetryWait: async () => undefined,
  });
  const result = await toolset.call("list_windows", { app: "Finder" });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0]!.text!, /window ok/);
  assert.equal(calls, 3);
  assert.equal(restarts, 2);
  assert.equal(prepares, 3);
});

test("Locked Use message does not claim parked broker for a pre-episode attempt", async () => {
  const backend: OcuBackend = {
    listTools: async () => [],
    callTool: async () => ({ isError: true, content: [{ type: "text", text: "Locked Use is unavailable." }] }),
    close: async () => undefined,
    restart: async () => undefined,
  };
  const toolset = new ComputerToolset({
    backend, isLocallyEnabled: async () => true, audit: async () => undefined,
    prepareLockedUse: async () => undefined,
    lockedUseProbe: async () => ({
      lastAttemptEndedAt: "2026-12-25T04:44:31.000Z", outcome: "never-unlocked" as const, ageSeconds: 18_000,
    }),
    lockedUseLockedSince: async () => Date.parse("2026-12-25T09:50:00.000Z"),
    lockedUseRetryDelaysMs: [],
    lockedUseRetryWait: async () => undefined,
  });
  const result = await toolset.call("list_windows", { app: "Finder" });
  assert.match(result.content[0]!.text!, /predates the current lock/);
  assert.doesNotMatch(result.content[0]!.text!, /awaitingManualUnlock/);
});

test("old lease failure: locked call still dispatches through RoutingBackend and restart reaches OCU", async () => {
  // Status as discover() sees it after applyLeaseProbe folded a current-episode failure.
  const status = parseLockedUseStatus(JSON.stringify({
    stage: "enabled", enabled: true, available: true,
    session: { state: "locked", userID: 501 }, clientApproved: true,
    brokerInstalled: true, pluginInstalled: true, blockers: [],
  }))!;
  const lockedSince = Date.parse("2026-12-29T10:00:00.000Z");
  const probe = parseLockedUseSessionLog(
    [{ event: "stopping", reason: "stopRequested" }, { event: "lockConfirmed" }]
      .map((row) => JSON.stringify(row)).join("\n"),
    lockedSince + 60_000, lockedSince + 120_000);
  const enriched = applyLeaseProbe(status, probe, lockedSince);
  assert.equal(enriched.available, false);
  assert.equal(lockedUseLeaseReady(enriched), true);

  let ocuCalls = 0;
  let ocuRestarts = 0;
  const ocu: OcuBackend = {
    listTools: async () => TOOLS,
    callTool: async () => {
      ocuCalls += 1;
      return ocuCalls < 2
        ? { isError: true, content: [{ type: "text", text: "Locked Use is unavailable." }] }
        : { content: [{ type: "text", text: "window ok" }] };
    },
    close: async () => undefined,
    restart: async () => { ocuRestarts += 1; },
  };
  const routing = new RoutingBackend({
    ocu,
    discover: async () => ({
      cua: { driver: "cua", installed: false, enabled: false, permissions: {} },
      ocu: {
        driver: "ocu", installed: true, version: "1.1.7", enabled: true,
        permissions: { accessibility: true, screenRecording: true },
        lockedUseReady: lockedUseLeaseReady(enriched),
      },
    }),
    lockState: async () => "locked",
  });
  const toolset = new ComputerToolset({
    backend: routing, isLocallyEnabled: async () => true, audit: async () => undefined,
    prepareLockedUse: async () => undefined,
    lockedUseProbe: async () => probe,
    lockedUseLockedSince: async () => lockedSince,
    lockedUseRetryDelaysMs: [1, 1],
    lockedUseRetryWait: async () => undefined,
  });
  const result = await toolset.call("list_windows", { app: "Finder" });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0]!.text!, /window ok/);
  assert.equal(ocuCalls, 2);
  assert.equal(ocuRestarts, 1);
});

test("retry outcome wording: fresh attempt vs no new lease, retries bounded", async () => {
  const before = {
    lastAttemptEndedAt: "2026-12-29T10:01:00.000Z", outcome: "never-unlocked" as const, ageSeconds: 86_400,
  };
  const run = async (after: typeof before) => {
    let calls = 0;
    let probes = 0;
    const backend: OcuBackend = {
      listTools: async () => [],
      callTool: async () => {
        calls += 1;
        return { isError: true, content: [{ type: "text", text: "Locked Use is unavailable." }] };
      },
      close: async () => undefined,
      restart: async () => undefined,
    };
    const toolset = new ComputerToolset({
      backend, isLocallyEnabled: async () => true, audit: async () => undefined,
      prepareLockedUse: async () => undefined,
      // First probe is the pre-call snapshot; later probes see the post-retry state.
      lockedUseProbe: async () => { probes += 1; return probes === 1 ? before : after; },
      lockedUseRetryDelaysMs: [1, 1],
      lockedUseRetryWait: async () => undefined,
    });
    const result = await toolset.call("list_windows", { app: "Finder" });
    return { text: result.content[0]!.text!, calls };
  };
  const parked = await run(before);
  assert.match(parked.text, /no new lease attempt was logged/);
  assert.match(parked.text, /awaitingManualUnlock/);
  assert.equal(parked.calls, 3); // 1 initial + 2 bounded retries, no storm
  const fresh = await run({
    lastAttemptEndedAt: "2027-01-02T02:00:00.000Z", outcome: "never-unlocked" as const, ageSeconds: 5,
  });
  assert.match(fresh.text, /fresh lease attempt ended at 2027-01-02T02:00:00/);
  assert.match(fresh.text, /current failure, not a stale cached one/);
  assert.equal(fresh.calls, 3);
});

test("thrown Locked Use unavailable (production OCU shape) also retries via restart", async () => {
  let calls = 0;
  let restarts = 0;
  const backend: OcuBackend = {
    listTools: async () => [],
    callTool: async () => {
      calls += 1;
      if (calls < 3) throw new Error("Locked Use is unavailable. Enable and validate it in Open Computer Use settings.");
      return { content: [{ type: "text", text: "window ok" }] };
    },
    close: async () => undefined,
    restart: async () => { restarts += 1; },
  };
  const toolset = new ComputerToolset({
    backend, isLocallyEnabled: async () => true, audit: async () => undefined,
    prepareLockedUse: async () => undefined,
    lockedUseProbe: async () => ({
      lastAttemptEndedAt: "2026-12-29T12:11:57.608Z", outcome: "guardian-failed" as const, ageSeconds: 312_592,
    }),
    lockedUseRetryDelaysMs: [1, 1],
    lockedUseRetryWait: async () => undefined,
  });
  const result = await toolset.call("list_windows", { app: "Finder" });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0]!.text!, /window ok/);
  assert.equal(calls, 3);
  assert.equal(restarts, 2);
});

test("thrown Locked Use unavailable exhausting retries reports no new lease", async () => {
  let calls = 0;
  const backend: OcuBackend = {
    listTools: async () => [],
    callTool: async () => {
      calls += 1;
      throw new Error("Locked Use is unavailable.");
    },
    close: async () => undefined,
    restart: async () => undefined,
  };
  const probe = {
    lastAttemptEndedAt: "2026-12-29T12:11:57.608Z", outcome: "guardian-failed" as const, ageSeconds: 312_592,
  };
  const toolset = new ComputerToolset({
    backend, isLocallyEnabled: async () => true, audit: async () => undefined,
    prepareLockedUse: async () => undefined,
    lockedUseProbe: async () => probe,
    lockedUseRetryDelaysMs: [1, 1],
    lockedUseRetryWait: async () => undefined,
  });
  const result = await toolset.call("list_windows", { app: "Finder" });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text!, /no new lease attempt was logged/);
  assert.equal(calls, 3);
});
