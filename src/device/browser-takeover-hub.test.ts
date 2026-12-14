import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect, type Socket } from "node:net";
import test from "node:test";
import { BROWSER_TAKEOVER_META_KEY, createBrowserTakeoverHub, type TakeoverLink } from "./browser-takeover-hub.js";
import { buildSessionScript, buildSpacesScript, listTakeoverSpaces, parseTakeoverInput } from "./ego-takeover-session.js";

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

test("scripts embed only JSON literals", () => {
  const script = buildSessionScript({ socketPath: "/tmp/a\"b/s", spaceId: 7 });
  assert.match(script, /const SOCKET = "\/tmp\/a\\"b\/s";/);
  assert.match(script, /const SPACE = 7;/);
  assert.match(script, /ownership !== "user" && ownership !== "agentDelegatedToUser"/);
  assert.match(buildSpacesScript(), /listTaskSpaces/);
});

test("space listing keeps known fields and marks what can be taken over", async () => {
  const out = "notice\n" + JSON.stringify([{ id: 1, name: "a", ownership: "user", controllable: true, title: "t", extra: 1 }, { id: 2, name: "b", ownership: "agent" }, { id: "x" }]) + "\n";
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
  const args = { action: "start", id: ID, spaceId: 35, expiresAt: Date.now() + 60_000 };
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
