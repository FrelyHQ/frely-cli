import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopTakeoverHub, desktopTakeoverBinding, DESKTOP_TAKEOVER_APPROVAL_META_KEY, DESKTOP_TAKEOVER_META_KEY, type DesktopLink } from "./desktop-takeover-hub.js";
import type { DesktopHelper, DesktopHelperEvents, DesktopReady } from "./desktop-helper.js";
import { decodeDeviceRelayEnvelope, encodeDeviceRelayEnvelope, DEVICE_RELAY_PROTOCOL, isDesktopVideoFrame } from "./protocol.js";

const ID = "desk_0123456789abcdef";
const NOW = 1_800_000_000_000;
const frame = Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x67, 0x42]);

function fakeHelper(ready: Partial<DesktopReady> = {}) {
  const sent: unknown[] = [];
  let events: DesktopHelperEvents = {};
  let closed: string | undefined;
  const helper = {
    start: (display: unknown, settings: unknown) => { sent.push({ start: display, settings }); queueMicrotask(() => events.onStarted?.({ width: 1280, height: 800, codec: "avc1.42E01F" })); },
    settings: (value: unknown) => sent.push({ settings: value }),
    keyFrame: () => sent.push("keyframe"),
    input: (value: unknown) => sent.push({ input: value }),
    close: (reason: string) => { closed = reason; },
  } as unknown as DesktopHelper;
  const open = (async (next: DesktopHelperEvents) => {
    events = next;
    return { helper, ready: { screenCapture: true, accessibility: true, displays: [], ...ready } };
  }) as unknown as typeof DesktopHelper.open;
  return { open, sent, emit: () => events, closed: () => closed };
}

function link() {
  const connection = new AbortController();
  const published: Uint8Array[] = [];
  const ended: string[] = [];
  const value: DesktopLink = { publish: (lease, data) => { if (!lease.isCurrent()) return false; published.push(data); return true; }, end: (id) => ended.push(id), connection: connection.signal };
  return { value, published, ended, connection };
}

const startMeta = (display: "test" | number = "test", approval: unknown = { signed: true }) => ({
  [DESKTOP_TAKEOVER_META_KEY]: { approvalId: "ap_1", action: "start", id: ID, display },
  [DESKTOP_TAKEOVER_APPROVAL_META_KEY]: approval,
});

test("a desktop start needs the relay stamp and a passkey approval bound to its session, screen and end time", async () => {
  const helper = fakeHelper();
  const checked: unknown[] = [];
  const hub = createDesktopTakeoverHub({ available: () => true, now: () => NOW, openHelper: helper.open,
    verifyStart: async (approval, binding) => { checked.push({ approval, binding }); if (!approval) throw new Error("approval_missing"); } });
  const { value, published } = link();
  hub.attach(value);
  const expiresAt = NOW + 10 * 60_000;
  await assert.rejects(hub.handle({ action: "start", id: ID, display: "test", expiresAt }, {}, new AbortController().signal), /not requested from the Frely web page/u);
  await assert.rejects(hub.handle({ action: "start", id: ID, display: "test", expiresAt: NOW + 31 * 60_000 + 60_000 }, startMeta(), new AbortController().signal), /within 30 minutes/u);
  const result = await hub.handle({ action: "start", id: ID, display: "test", expiresAt, settings: { fps: 8, bitrate: 150_000, extra: 1 } }, startMeta(), new AbortController().signal);
  assert.deepEqual(result, { id: ID, width: 1280, height: 800, codec: "avc1.42E01F" });
  assert.deepEqual(checked, [{ approval: { signed: true }, binding: { id: ID, display: "test", expiresAt } }]);
  assert.deepEqual(helper.sent[0], { start: "test", settings: { fps: 8, bitrate: 150_000 } });
  helper.emit().onFrame?.(frame);
  assert.equal(published.length, 1);
  // One approval starts one session, once.
  await assert.rejects(hub.handle({ action: "start", id: ID, display: "test", expiresAt }, startMeta(), new AbortController().signal), /approval_used/u);
});

test("phone input reaches the helper only as known fields, and stop or a lost connection ends the session", async () => {
  const helper = fakeHelper();
  const hub = createDesktopTakeoverHub({ available: () => true, now: () => NOW, openHelper: helper.open, verifyStart: async () => undefined });
  const { value, ended, connection } = link();
  hub.attach(value);
  await hub.handle({ action: "start", id: ID, display: 5, expiresAt: NOW + 60_000 }, startMeta(5), new AbortController().signal);
  hub.receive({ type: "input", id: ID, input: { type: "click", x: 0.5, y: 0.25, count: 2, script: "x" } });
  hub.receive({ type: "input", id: ID, input: { type: "keyframe" } });
  hub.receive({ type: "input", id: ID, input: { type: "settings", maxWidth: 960, quality: 9 } });
  hub.receive({ type: "input", id: ID, input: { type: "eval", code: "x" } });
  hub.receive({ type: "input", id: "desk_other_session_00", input: { type: "click", x: 0, y: 0 } });
  assert.deepEqual(helper.sent.slice(1), [{ input: { type: "click", x: 0.5, y: 0.25, count: 2 } }, "keyframe", { settings: { type: "settings", maxWidth: 960 } }]);
  connection.abort();
  assert.equal(helper.closed(), "stopped_by_owner");
  assert.deepEqual(ended, []);
});

test("an end on the Mac (lock, menu bar Stop) is reported to the relay", async () => {
  const helper = fakeHelper();
  const hub = createDesktopTakeoverHub({ available: () => true, now: () => NOW, openHelper: helper.open, verifyStart: async () => undefined });
  const { value, ended } = link();
  hub.attach(value);
  await hub.handle({ action: "start", id: ID, display: "test", expiresAt: NOW + 60_000 }, startMeta(), new AbortController().signal);
  helper.emit().onEnd?.("screen_locked");
  assert.deepEqual(ended, [ID]);
});

test("a start without macOS permission fails with the command that grants it", async () => {
  const helper = fakeHelper({ screenCapture: false });
  const hub = createDesktopTakeoverHub({ available: () => true, now: () => NOW, openHelper: helper.open, verifyStart: async () => undefined });
  hub.attach(link().value);
  await assert.rejects(hub.handle({ action: "start", id: ID, display: "test", expiresAt: NOW + 60_000 }, startMeta(), new AbortController().signal), /frely link desktop on/u);
});

test("status says how to set up when the helper is missing", async () => {
  const hub = createDesktopTakeoverHub({ available: () => false });
  assert.deepEqual(await hub.handle({ action: "status" }, { [DESKTOP_TAKEOVER_META_KEY]: { approvalId: "ap", action: "status" } }, new AbortController().signal), { installed: false, setup: "frely link desktop on" });
});

test("the passkey binding changes with the session, screen or end time", () => {
  const base = desktopTakeoverBinding({ id: ID, display: "test", expiresAt: NOW });
  assert.notEqual(base, desktopTakeoverBinding({ id: ID, display: 1, expiresAt: NOW }));
  assert.notEqual(base, desktopTakeoverBinding({ id: ID, display: "test", expiresAt: NOW + 1 }));
});

test("desktop video frames are checked on the wire", () => {
  assert.equal(isDesktopVideoFrame(frame), true);
  assert.equal(isDesktopVideoFrame(Buffer.from([4, ...frame.subarray(1)])), false);
  const encoded = encodeDeviceRelayEnvelope({ protocol: DEVICE_RELAY_PROTOCOL, type: "desktop_takeover_frame", id: ID, data: frame.toString("base64url") });
  assert.equal(decodeDeviceRelayEnvelope(encoded).type, "desktop_takeover_frame");
  assert.throws(() => decodeDeviceRelayEnvelope(JSON.stringify({ protocol: DEVICE_RELAY_PROTOCOL, type: "desktop_takeover_frame", id: ID, data: Buffer.from("not video").toString("base64url") })));
});
