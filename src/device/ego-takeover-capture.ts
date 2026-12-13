import { setTimeout as sleep } from "node:timers/promises";
import { DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES, isTakeoverJpeg } from "./protocol.js";
import type { TakeoverPublisher } from "./relay-client.js";

type CaptureOptions = { format: "jpeg"; quality: number; captureBeyondViewport: false };
export interface EgoTakeoverPage {
  cdp(method: "Page.captureScreenshot", options: CaptureOptions): Promise<unknown>;
}

/** The bound Page and lease come from trusted local handoff, not a remote message. */
export type ApprovedEgoTakeover = Parameters<TakeoverPublisher>[0] & { readonly page: EgoTakeoverPage };
const MAX_BASE64 = Math.ceil(DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES / 3) * 4;

function jpegFromCapture(result: unknown): Buffer | undefined {
  if (!result || typeof result !== "object" || !("data" in result) || typeof result.data !== "string") return;
  const data = result.data;
  if (data.length > MAX_BASE64 || data.length % 4 !== 0) return;
  const jpeg = Buffer.from(data, "base64");
  if (isTakeoverJpeg(jpeg) && jpeg.toString("base64") === data) return jpeg;
}

/** By default nothing runs. An authenticated connection and an explicit local lease are both required. */
export class EgoTakeoverCapture {
  private running = false;

  constructor(
    private readonly publish: TakeoverPublisher,
    private readonly connection: AbortSignal,
    private readonly wait: (signal: AbortSignal) => Promise<unknown> = (signal) => sleep(250, undefined, { signal }),
    private readonly now: () => number = Date.now,
  ) {}

  async run(approved: ApprovedEgoTakeover): Promise<void> {
    const until = approved.expiresAt - this.now();
    if (this.running || !Number.isFinite(until) || until <= 0 || until > 300_000) return;
    const expired = new AbortController();
    const signal = AbortSignal.any([this.connection, approved.signal, expired.signal]);
    const current = () => !signal.aborted && approved.expiresAt > this.now() && approved.isCurrent();
    if (!current()) return;
    const page = approved.page;
    const stop = setTimeout(() => expired.abort(), until);
    stop.unref();
    this.running = true;
    try {
      while (current()) {
        const frame = jpegFromCapture(await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: 52, captureBeyondViewport: false }));
        if (!current()) break;
        if (frame) this.publish({ id: approved.id, expiresAt: approved.expiresAt, signal, isCurrent: current }, frame);
        // No queue: there is at most one screenshot in flight and a backpressured frame is dropped.
        if (current()) await this.wait(signal);
      }
    } catch { /* A removed tab, revoked lease, or capture failure terminates rather than changing targets. */ }
    finally {
      clearTimeout(stop);
      expired.abort();
      this.running = false;
    }
  }
}
