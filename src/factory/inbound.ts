import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { basename, join } from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isBlockedAddress } from "../runtime/web-fetch.js";

export interface InboundFile { readonly name: string; readonly bytes: number }

const safeName = (raw: string, fallback: string): string => {
  const cleaned = basename(raw).replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/u, "").slice(0, 120);
  return cleaned === "" ? fallback : cleaned;
};

/**
 * Downloads one file a buyer sent (A2A file part with an https link) into the session\'s in/ folder. Refused: other schemes, redirects,
 * names that resolve to a private or local address, and anything over `maxBytes` (the per-turn budget left). Nothing is kept on failure.
 */
export async function downloadInbound(uri: string, inDir: string, options: { maxBytes: number; name?: string; fetchFn?: typeof fetch; resolve?: (host: string) => Promise<string[]> }): Promise<InboundFile> {
  const url = new URL(uri);
  if (url.protocol !== "https:") throw new Error("Only https links can be received.");
  const resolveHost = options.resolve ?? (async (host: string) => (await lookup(host, { all: true })).map((entry) => entry.address));
  const addresses = await resolveHost(url.hostname);
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address))) throw new Error("That link points at a private or local address.");
  const response = await (options.fetchFn ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(10 * 60_000) });
  if (!response.ok || response.body === null) throw new Error(`The link answered ${response.status}.`);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > options.maxBytes) throw new Error("The file is larger than this turn allows.");
  await mkdir(inDir, { recursive: true });
  const name = safeName(options.name ?? basename(url.pathname), "file");
  const target = join(inDir, name);
  let bytes = 0;
  const limiter = new TransformStreamLimit(options.maxBytes, (n) => { bytes = n; });
  try {
    await pipeline(Readable.fromWeb(response.body as never), limiter, createWriteStream(target, { flags: "wx", mode: 0o600 }));
  } catch (error) { await rm(target, { force: true }).catch(() => undefined); throw error; }
  return { name, bytes };
}

class TransformStreamLimit extends Transform {
  private seen = 0;
  constructor(private readonly max: number, private readonly report: (bytes: number) => void) { super(); }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.seen += chunk.length;
    this.report(this.seen);
    if (this.seen > this.max) { done(new Error("The file is larger than this turn allows.")); return; }
    done(null, chunk);
  }
}
