import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import test from "node:test";
import { DesktopHelper } from "./desktop-helper.js";

// The helper runs on macOS only and talks over a Unix socket; Windows has no such socket path.
const unixSockets = { skip: process.platform === "win32" };

/** Stands in for the Swift helper: connects back, answers the token check with `ready`, then stays until told to stop. */
function fakeLaunch(seen: { stop: number }) {
  return (_appPath: string, env: Record<string, string>): ChildProcess => {
    const child = new EventEmitter() as ChildProcess;
    const socket = connect(env.FRELY_DESKTOP_SOCKET!);
    let buffer = Buffer.alloc(0);
    const send = (message: Record<string, unknown>) => {
      const body = Buffer.from(JSON.stringify(message));
      const head = Buffer.alloc(5);
      head.writeUInt32BE(body.length + 1);
      head[4] = 1;
      socket.write(Buffer.concat([head, body]));
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0);
        const message = JSON.parse(buffer.subarray(5, 4 + length).toString("utf8")) as { type: string; token?: string };
        buffer = buffer.subarray(4 + length);
        if (message.type === "hello" && message.token === env.FRELY_DESKTOP_TOKEN) send({ type: "ready", screenCapture: true, accessibility: true, displays: [] });
        if (message.type === "stop") { seen.stop++; socket.end(); }
      }
    });
    socket.on("error", () => undefined);
    return child;
  };
}

test("the start signal bounds only the start: aborting it later does not end a running helper", unixSockets, async () => {
  const seen = { stop: 0 };
  const start = new AbortController();
  const ends: string[] = [];
  const { helper, ready } = await DesktopHelper.open({ onEnd: (reason) => ends.push(reason) }, { appPath: "/fake", launch: fakeLaunch(seen) }, start.signal);
  assert.equal(ready.screenCapture, true);
  start.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(ends, []);
  assert.equal(seen.stop, 0);
  helper.close("test_done");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(ends, ["test_done"]);
});

test("an abort before the helper answers cancels the start", unixSockets, async () => {
  const start = new AbortController();
  start.abort();
  await assert.rejects(DesktopHelper.open({}, { appPath: "/fake", launch: fakeLaunch({ stop: 0 }) }, start.signal), /cancelled/u);
});
