import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BROWSER_TAKEOVER_META_KEY, createBrowserTakeoverHub, type TakeoverLink } from "./browser-takeover-hub.js";
import { buildSessionScript, buildSpacesScript, listTakeoverSpaces, parseTakeoverInput } from "./ego-takeover-session.js";
import { DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS } from "./protocol.js";

const JPEG = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const ID = "11111111-2222-4333-8444-555555555555";

test("only bounded clicks, scrolls, plain text and a few keys pass", () => {
  assert.deepEqual(parseTakeoverInput({ type: "click", x: 3, y: 4 }), { type: "click", x: 3, y: 4 });
  assert.deepEqual(parseTakeoverInput({ type: "scroll", dx: 0, dy: -120 }), { type: "scroll", dx: 0, dy: -120 });
  assert.deepEqual(parseTakeoverInput({ type: "text", text: "你好" }), { type: "text", text: "你好" });
  assert.deepEqual(parseTakeoverInput({ type: "text", text: "\n" }), { type: "key", key: "Enter" });
  assert.deepEqual(parseTakeoverInput({ type: "key", key: "Backspace" }), { type: "key", key: "Backspace" });
  for (const bad of [
    null, [], { type: "click", x: -1, y: 0 }, { type: "click", x: 1.5, y: 0 }, { type: "click", x: 1, y: 1, button: "right" },
    { type: "scroll", dx: 5000, dy: 0 }, { type: "text", text: "" }, { type: "text", text: "a\u0000" }, { type: "text", text: "x".repeat(1025) },
    { type: "key", key: "Meta" }, { type: "eval", code: "1" },
  ]) assert.equal(parseTakeoverInput(bad), undefined);
});

test("picture settings and viewports pass only with exact keys and in range", () => {
  assert.deepEqual(parseTakeoverInput({ type: "settings", width: 480, quality: 25, fps: 8 }), { type: "settings", width: 480, quality: 25, fps: 8 });
  assert.deepEqual(parseTakeoverInput({ type: "settings", width: 240, quality: 10, fps: 1 }), { type: "settings", width: 240, quality: 10, fps: 1 });
  assert.deepEqual(parseTakeoverInput({ type: "settings", width: 1280, quality: 80, fps: 10 }), { type: "settings", width: 1280, quality: 80, fps: 10 });
  assert.deepEqual(parseTakeoverInput({ type: "viewport", mode: "phone", width: 390, height: 844 }), { type: "viewport", mode: "phone", width: 390, height: 844 });
  assert.deepEqual(parseTakeoverInput({ type: "viewport", mode: "phone", width: 1024, height: 2048 }), { type: "viewport", mode: "phone", width: 1024, height: 2048 });
  assert.deepEqual(parseTakeoverInput({ type: "viewport", mode: "desktop" }), { type: "viewport", mode: "desktop" });
  for (const bad of [
    { type: "settings", width: 239, quality: 25, fps: 8 }, { type: "settings", width: 1281, quality: 25, fps: 8 },
    { type: "settings", width: 480, quality: 9, fps: 8 }, { type: "settings", width: 480, quality: 81, fps: 8 },
    { type: "settings", width: 480, quality: 25, fps: 0 }, { type: "settings", width: 480, quality: 25, fps: 11 },
    { type: "settings", width: 480.5, quality: 25, fps: 8 }, { type: "settings", width: "480", quality: 25, fps: 8 },
    { type: "settings", width: 480, quality: 25 }, { type: "settings", width: 480, quality: 25, fps: 8, scale: 2 },
    { type: "viewport", mode: "phone", width: 239, height: 844 }, { type: "viewport", mode: "phone", width: 1025, height: 844 },
    { type: "viewport", mode: "phone", width: 390, height: 319 }, { type: "viewport", mode: "phone", width: 390, height: 2049 },
    { type: "viewport", mode: "phone", width: 390 }, { type: "viewport", mode: "phone", width: 390, height: 844, userAgent: "x" },
    { type: "viewport", mode: "phone", width: 390, height: 844, mobile: true }, { type: "viewport", mode: "desktop", width: 1200, height: 800 },
    { type: "viewport", mode: "tablet", width: 800, height: 1000 }, { type: "viewport", mode: "desktop", extra: 1 }, { type: "viewport" },
  ]) assert.equal(parseTakeoverInput(bad), undefined, JSON.stringify(bad));
});

test("scripts embed only JSON literals", () => {
  const script = buildSessionScript({ socketPath: "/tmp/a\"b/s", spaceId: 7 });
  assert.match(script, /const SOCKET = "\/tmp\/a\\"b\/s";/);
  assert.match(script, /const SPACE = 7;/);
  assert.match(script, /ownership !== "user" && ownership !== "agentDelegatedToUser"/);
  assert.match(script, /let MAX_WIDTH = 720;/);
  assert.match(script, /let FRAME_MS = 250;/);
  assert.match(script, /let QUALITY = 35;/);
  assert.match(script, /const SETTINGS = \{"width":\[240,1280\],"quality":\[10,80\],"fps":\[1,10\]\};/);
  assert.match(script, /const PHONE = \{"width":\[240,1024\],"height":\[320,2048\]\};/);
  assert.match(script, /FRAME_MS = Math\.round\(1000 \/ input\.fps\)/);
  assert.match(script, /"Emulation\.setDeviceMetricsOverride", \{ width: input\.width, height: input\.height, deviceScaleFactor: 0, mobile: true \}/);
  assert.match(script, /"Emulation\.clearDeviceMetricsOverride"/);
  assert.match(script, /quality: QUALITY/);
  assert.doesNotMatch(script, /setUserAgentOverride/);
  assert.match(buildSpacesScript(), /listTaskSpaces/);
});

/** Runs the real session script against a stand-in for the ego lite page API and a local socket, the way `ego-browser nodejs` would. */
test("the session script wakes on input, applies settings and viewports, and gives the tab back at its own size", {
  timeout: 15_000,
  // Takeover runs only on macOS; the stand-in listens on a Unix socket path, which Windows does not have.
  skip: process.platform === "win32" ? "takeover is macOS-only" : false,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-takeover-test-"));
  const socketPath = join(dir, "s");
  const calls: Array<{ method: string; params: Record<string, unknown>; at: number }> = [];
  let override: { width: number; height: number } | undefined;
  let finished = 0;
  const page = {
    async cdp(method: string, params: Record<string, unknown>) {
      calls.push({ method, params, at: Date.now() });
      if (method === "Page.getLayoutMetrics") {
        // In a phone view a desktop page lays out 980 CSS pixels wide and is zoomed out to fit the phone, as Chrome does.
        if (override) return { cssVisualViewport: { clientWidth: 980, clientHeight: Math.round(override.height * 980 / override.width), pageX: 0, pageY: 0, scale: override.width / 980 } };
        return { cssVisualViewport: { clientWidth: 1200, clientHeight: 800, pageX: 0, pageY: 0, scale: 1 } };
      }
      if (method === "Emulation.setDeviceMetricsOverride") override = { width: params.width as number, height: params.height as number };
      if (method === "Emulation.clearDeviceMetricsOverride") override = undefined;
      if (method === "Page.captureScreenshot") return { data: "AAAA" }; // always the same picture
      return {};
    },
    async evaluate() { return 2; },
  };
  const task = { pages: async () => [page], finish: async () => { finished++; }, handOff: async () => { throw new Error("not delegated"); } };
  const server = createServer();
  const connected = new Promise<Socket>((resolve) => server.once("connection", resolve));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>;
    // A long pause between frames shows that input does not wait for it.
    const run = new AsyncFunction("listTaskSpaces", "claimTaskSpace", "takeOverTaskSpace", buildSessionScript({ socketPath, spaceId: 7, frameMs: 5_000 }));
    const done = run(async () => [{ id: 7, ownership: "user" }], async () => task, async () => task);
    const socket = await connected;
    const lines: Array<{ message: Record<string, unknown>; at: number }> = [];
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { buffer += chunk; let i; while ((i = buffer.indexOf("\n")) >= 0) { lines.push({ message: JSON.parse(buffer.slice(0, i)) as Record<string, unknown>, at: Date.now() }); buffer = buffer.slice(i + 1); } });
    const waitFor = async <T>(find: () => T | undefined, ms = 2_000): Promise<T> => {
      const end = Date.now() + ms;
      for (;;) { const found = find(); if (found !== undefined) return found; if (Date.now() > end) throw new Error("timed out"); await new Promise((resolve) => setTimeout(resolve, 5)); }
    };
    const after = (from: number, t: string) => waitFor(() => lines.slice(from).find((line) => line.message.t === t));
    const sendInput = (input: unknown) => { const mark = lines.length, at = Date.now(); socket.write(JSON.stringify({ t: "input", input }) + "\n"); return { mark, at }; };

    assert.deepEqual((await after(0, "ready")).message, { t: "ready", w: 720, h: 480 });
    await after(0, "frame");

    const click = sendInput({ type: "click", x: 72, y: 48 });
    const pressed = await waitFor(() => calls.find((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === "mousePressed"));
    assert.deepEqual([pressed.params.x, pressed.params.y], [120, 80]);
    assert.ok(pressed.at - click.at < 1_000, `click waited ${pressed.at - click.at} ms`);

    const settings = sendInput({ type: "settings", width: 480, quality: 25, fps: 8 });
    const resized = await after(settings.mark, "ready");
    assert.deepEqual(resized.message, { t: "ready", w: 480, h: 320 });
    assert.ok(resized.at - settings.at < 1_000);
    const forced = await after(lines.indexOf(resized), "frame"); // the picture is unchanged, but the first one at the new size goes out
    assert.ok(forced.at >= resized.at);
    assert.equal(calls.filter((call) => call.method === "Page.captureScreenshot").at(-1)!.params.quality, 25);

    const phone = sendInput({ type: "viewport", mode: "phone", width: 390, height: 844 });
    assert.deepEqual((await after(phone.mark, "ready")).message, { t: "ready", w: 390, h: 844 });
    await after(phone.mark, "frame");
    assert.deepEqual(calls.find((call) => call.method === "Emulation.setDeviceMetricsOverride")!.params, { width: 390, height: 844, deviceScaleFactor: 0, mobile: true });
    // The whole zoomed-out page is captured into a picture the size of the phone.
    assert.deepEqual(calls.filter((call) => call.method === "Page.captureScreenshot").at(-1)!.params.clip, { x: 0, y: 0, width: 980, height: 2121, scale: 390 / 980 / 2 });

    // A tap in the phone picture maps to CSS pixels for CDP: the picture center is the page center (490, 1061),
    // not the screen-pixel center (195, 422), which would land toward the top-left and miss.
    const pressesBefore = calls.filter((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === "mousePressed").length;
    sendInput({ type: "click", x: 195, y: 422 });
    const phonePressed = await waitFor(() => calls.filter((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === "mousePressed")[pressesBefore]);
    assert.deepEqual([phonePressed.params.x, phonePressed.params.y], [490, 1061]);

    const desktop = sendInput({ type: "viewport", mode: "desktop" });
    assert.deepEqual((await after(desktop.mark, "ready")).message, { t: "ready", w: 480, h: 320 });

    // Out-of-range values that slipped past the host are ignored by the script itself.
    const bad = sendInput({ type: "settings", width: 5000, quality: 25, fps: 8 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(lines.slice(bad.mark).some((line) => line.message.t === "ready"), false);

    // Stopping while a phone view is on gives the tab back at its own size.
    const again = sendInput({ type: "viewport", mode: "phone", width: 400, height: 900 });
    await after(again.mark, "ready");
    const clearsBefore = calls.filter((call) => call.method === "Emulation.clearDeviceMetricsOverride").length;
    socket.write(JSON.stringify({ t: "stop" }) + "\n");
    assert.deepEqual((await after(again.mark, "end")).message, { t: "end", reason: "stopped" });
    await done;
    assert.equal(calls.filter((call) => call.method === "Emulation.clearDeviceMetricsOverride").length, clearsBefore + 1);
    assert.equal(override, undefined);
    assert.equal(finished, 1);
    socket.destroy();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("space listing keeps known fields and marks what can be taken over", async () => {
  const out = "[ego-browser:notice] ego lite update is available\n" + JSON.stringify([{ id: 1, name: "a", ownership: "user", controllable: true, title: "t", extra: 1 }, { id: 2, name: "b", ownership: "agent" }, { id: "x" }]) + "\n";
  assert.deepEqual(await listTakeoverSpaces({ readSpaces: async () => out }), [
    { id: 1, name: "a", ownership: "user", controllable: true, title: "t" },
    { id: 2, name: "b", ownership: "agent", controllable: false },
  ]);
});

/** A stand-in for `ego-browser nodejs`: connects to the session socket from the script and plays a fixed exchange. */
function fakeEgo(play: (socket: Socket, lines: string[]) => void) {
  const scripts: string[] = [];
  const spawnEgo = ({ script, signal }: { script: string; signal: AbortSignal }) => {
    scripts.push(script);
    const child = new EventEmitter() as ChildProcess;
    const path = JSON.parse(/const SOCKET = (".*?");/.exec(script)![1]!) as string;
    const socket = connect(path);
    const lines: string[] = [];
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { buffer += chunk; let i; while ((i = buffer.indexOf("\n")) >= 0) { lines.push(buffer.slice(0, i)); buffer = buffer.slice(i + 1); } });
    socket.on("connect", () => play(socket, lines));
    socket.on("close", () => setImmediate(() => child.emit("close", 0)));
    socket.on("error", () => undefined);
    signal.addEventListener("abort", () => socket.destroy(), { once: true });
    return child;
  };
  return { spawnEgo, scripts };
}

function link() {
  const connection = new AbortController();
  const frames: Array<{ id: string; jpeg: Uint8Array }> = [];
  const ended: string[] = [];
  const value: TakeoverLink = { publish: (lease, jpeg) => { if (!lease.isCurrent()) return false; frames.push({ id: lease.id, jpeg }); return true; }, end: (id) => { ended.push(id); }, connection: connection.signal };
  return { value, frames, ended, connection };
}
const proof = (action: string, extra: Record<string, unknown> = {}) => ({ [BROWSER_TAKEOVER_META_KEY]: { approvalId: "apr_1", action, ...extra } });
const signal = () => new AbortController().signal;

test("calls without the relay's stamp of an owner request are refused", async () => {
  const hub = createBrowserTakeoverHub({ available: () => true, readSpaces: async () => "[]" });
  await assert.rejects(hub.handle({ action: "spaces" }, {}, signal()), /not requested from the Frely web page/);
  await assert.rejects(hub.handle({ action: "start", id: ID, spaceId: 3, expiresAt: Date.now() + 60_000 }, proof("start", { id: ID, spaceId: 4 }), signal()), /not requested/);
  assert.deepEqual(await hub.handle({ action: "spaces" }, proof("spaces"), signal()), { spaces: [] });
  await assert.rejects(createBrowserTakeoverHub({ available: () => false }).handle({ action: "spaces" }, proof("spaces"), signal()), /needs Ego Lite/);
});

test("a session starts on the live link, forwards checked input, streams frames and ends on stop", { timeout: 5000 }, async () => {
  let script!: { socket: Socket; lines: string[] };
  const ego = fakeEgo((socket, lines) => {
    script = { socket, lines };
    socket.write(JSON.stringify({ t: "ready", w: 960, h: 497 }) + "\n");
    socket.write(JSON.stringify({ t: "frame", data: JPEG.toString("base64") }) + "\n");
    socket.write(JSON.stringify({ t: "frame", data: Buffer.from("not a jpeg").toString("base64") }) + "\n");
  });
  const hub = createBrowserTakeoverHub({ available: () => true, spawnEgo: ego.spawnEgo });
  const args = { action: "start", id: ID, spaceId: 35, expiresAt: Date.now() + 2 * 60 * 60_000 }; // a two-hour lease
  await assert.rejects(hub.handle(args, proof("start", { id: ID, spaceId: 35 }), signal()), /not connected/);
  const live = link();
  hub.attach(live.value);
  assert.deepEqual(await hub.handle(args, proof("start", { id: ID, spaceId: 35 }), signal()), { id: ID, width: 960, height: 497 });
  assert.match(ego.scripts[0]!, /const SPACE = 35;/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(live.frames.map((frame) => Buffer.from(frame.jpeg)), [JPEG]);
  hub.receive({ type: "input", id: "other-session-id-0000", input: { type: "click", x: 1, y: 1 } });
  hub.receive({ type: "input", id: ID, input: { type: "click", x: 9000, y: 1 } });
  hub.receive({ type: "input", id: ID, input: { type: "text", text: "你好" } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(script.lines.map((line) => JSON.parse(line)), [{ t: "input", input: { type: "text", text: "你好" } }]);
  hub.receive({ type: "stop", id: ID });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(JSON.parse(script.lines.at(-1)!), { t: "stop" });
  script.socket.end(JSON.stringify({ t: "end", reason: "stopped" }) + "\n");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(live.ended, []); // the relay asked for the stop, so nothing is reported back
});

test("a busy space fails the start, and losing the connection ends a running session", { timeout: 5000 }, async () => {
  const busy = fakeEgo((socket) => { socket.end(JSON.stringify({ t: "end", reason: "space_busy" }) + "\n"); });
  const live = link();
  const hub = createBrowserTakeoverHub({ available: () => true, spawnEgo: busy.spawnEgo });
  hub.attach(live.value);
  await assert.rejects(hub.handle({ action: "start", id: ID, spaceId: 32, expiresAt: Date.now() + 60_000 }, proof("start", { id: ID, spaceId: 32 }), signal()), /agent is working/);
  assert.deepEqual(live.ended, [ID]);

  let lines!: string[];
  const running = fakeEgo((socket, received) => { lines = received; socket.write(JSON.stringify({ t: "ready", w: 10, h: 10 }) + "\n"); });
  const second = link();
  const hub2 = createBrowserTakeoverHub({ available: () => true, spawnEgo: running.spawnEgo });
  hub2.attach(second.value);
  await hub2.handle({ action: "start", id: ID, spaceId: 35, expiresAt: Date.now() + 60_000 }, proof("start", { id: ID, spaceId: 35 }), signal());
  second.connection.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ t: "stop" }]);
  hub2.receive({ type: "input", id: ID, input: { type: "click", x: 1, y: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(lines.length, 1);
});

test("a lease may run for up to two hours", async () => {
  const hub = createBrowserTakeoverHub({ available: () => true });
  hub.attach(link().value);
  const tooLong = Date.now() + DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS + 60_000;
  await assert.rejects(hub.handle({ action: "start", id: ID, spaceId: 35, expiresAt: tooLong }, proof("start", { id: ID, spaceId: 35 }), signal()), /within two hours/);
  await assert.rejects(hub.handle({ action: "start", id: ID, spaceId: 35, expiresAt: Date.now() - 1 }, proof("start", { id: ID, spaceId: 35 }), signal()), /within two hours/);
  assert.equal(DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS, 2 * 60 * 60_000 + 60_000);
});
