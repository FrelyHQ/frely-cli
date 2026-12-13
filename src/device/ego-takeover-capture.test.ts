import assert from "node:assert/strict";
import test from "node:test";
import { EgoTakeoverCapture, type ApprovedEgoTakeover } from "./ego-takeover-capture.js";

const bytes = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
const jpeg = { data: bytes.toString("base64") };

test("only an explicit local approved Ego Lite Page captures; one bounded frame at a time", async () => {
  const owner = new AbortController();
  const connection = new AbortController();
  const frames: Uint8Array[] = [];
  const calls: unknown[] = [];
  const service = new EgoTakeoverCapture(
    (_lease, frame) => { frames.push(frame); return false; },
    connection.signal,
    async () => { owner.abort(); },
    () => 1,
  );
  const approved: ApprovedEgoTakeover = {
    id: "takeover_cap123", expiresAt: 1000, signal: owner.signal, isCurrent: () => true,
    page: { cdp: async (...args) => { calls.push(args); return jpeg; } },
  };
  assert.deepEqual(calls, []);
  await service.run({ ...approved, expiresAt: 300_002 });
  await service.run({ ...approved, expiresAt: 1 });
  await service.run({ ...approved, isCurrent: () => false });
  assert.deepEqual(calls, []);
  await service.run(approved);
  assert.deepEqual(calls, [["Page.captureScreenshot", { format: "jpeg", quality: 52, captureBeyondViewport: false }]]);
  assert.deepEqual(frames, [bytes]);
  await service.run(approved);
  assert.equal(calls.length, 1);
});

for (const event of ["connection", "owner", "epoch"] as const) {
  test(`${event} loss during capture prevents late publication and prevents overlap`, async () => {
    const owner = new AbortController();
    const connection = new AbortController();
    let captures = 0;
    let sends = 0;
    let tabCurrent = true;
    let resolveFrame!: (value: unknown) => void;
    const frame = new Promise((resolve) => { resolveFrame = resolve; });
    const service = new EgoTakeoverCapture(
      () => { sends++; return true; }, connection.signal, async () => assert.fail("no retry"), () => 1,
    );
    const approved: ApprovedEgoTakeover = {
      id: "takeover_cap123", expiresAt: 1000, signal: owner.signal, isCurrent: () => tabCurrent,
      page: { cdp: async () => { captures++; return frame; } },
    };
    const running = service.run(approved);
    await service.run({ ...approved, id: "takeover_other123" });
    if (event === "owner") owner.abort();
    else if (event === "connection") connection.abort();
    else tabCurrent = false;
    resolveFrame(jpeg);
    await running;
    await service.run(approved);
    assert.equal(captures, 1);
    assert.equal(sends, 0);
  });
}
