import { DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS } from "./protocol.js";
import { EgoTakeoverSession, listTakeoverSpaces, takeoverAvailable, type EgoTakeoverDeps, type TakeoverEndReason, type TakeoverSpace } from "./ego-takeover-session.js";

/**
 * The daemon's side of the relay-made `browser_takeover` tool: the owner, signed in on the Frely web page, watches and drives one Ego Lite tab
 * from a phone. Every call carries the relay's stamp of the owner's web request; a call without it (an AI client) is refused, and the relay
 * never lets a client name this tool. Frames go out only on the authenticated device connection that is current when they are taken.
 */
export const BROWSER_TAKEOVER_TOOL = "browser_takeover";
export const BROWSER_TAKEOVER_META_KEY = "frely/browserTakeover";
const LEASE_ID = /^[A-Za-z0-9_-]{16,96}$/u;
const READY_TIMEOUT_MS = 20_000;

export interface TakeoverLink {
  /** Sends one JPEG on the current connection; false when it was not sent (no queue, no retry). */
  publish(lease: { id: string; expiresAt: number; signal: AbortSignal; isCurrent: () => boolean }, jpeg: Uint8Array): boolean;
  /** Tells the relay the session ended on this side. */
  end(id: string): void;
  /** Aborts when this connection stops carrying takeover traffic. */
  connection: AbortSignal;
}
export type TakeoverMessage = { type: "input"; id: string; input: unknown } | { type: "stop"; id: string };

export interface BrowserTakeoverHub {
  handle(args: Record<string, unknown>, meta: unknown, signal: AbortSignal): Promise<unknown>;
  attach(link: TakeoverLink): void;
  receive(message: TakeoverMessage): void;
}

interface Proof { approvalId: string; action: string; id?: string; spaceId?: number }
function requireProof(meta: unknown, expected: { action: string; id?: string; spaceId?: number }): void {
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[BROWSER_TAKEOVER_META_KEY] as Partial<Proof> | undefined : undefined;
  if (!proof || typeof proof !== "object" || typeof proof.approvalId !== "string" || !proof.approvalId || proof.action !== expected.action ||
      proof.id !== expected.id || proof.spaceId !== expected.spaceId) {
    throw new Error("This browser takeover was not requested from the Frely web page for this device.");
  }
}

export interface BrowserTakeoverHubOptions extends EgoTakeoverDeps {
  available?: () => boolean;
  now?: () => number;
  startSession?: typeof EgoTakeoverSession.start;
}

export function createBrowserTakeoverHub(options: BrowserTakeoverHubOptions = {}): BrowserTakeoverHub {
  const available = options.available ?? (() => takeoverAvailable());
  const now = options.now ?? Date.now;
  const start = options.startSession ?? EgoTakeoverSession.start;
  let link: TakeoverLink | undefined;
  let current: { id: string; session: EgoTakeoverSession | undefined; stop: AbortController } | undefined;

  const endCurrent = (id: string) => {
    if (current?.id !== id) return;
    const ending = current;
    current = undefined;
    ending.stop.abort();
    ending.session?.stop();
  };

  return {
    attach(next) {
      link = next;
      // Frames cannot follow a session to another connection: losing this one ends it.
      next.connection.addEventListener("abort", () => { if (link === next) { link = undefined; if (current) endCurrent(current.id); } }, { once: true });
    },

    receive(message) {
      if (!current || message.id !== current.id) return;
      if (message.type === "stop") endCurrent(message.id);
      else current.session?.input(message.input);
    },

    async handle(args, meta, signal) {
      if (!available()) throw new Error("Browser takeover needs Ego Lite (ego-browser) on this computer (macOS).");
      const action = args.action;
      if (action === "spaces") {
        requireProof(meta, { action });
        const spaces: TakeoverSpace[] = await listTakeoverSpaces(options, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
        return { spaces };
      }
      const id = args.id;
      if (typeof id !== "string" || !LEASE_ID.test(id)) throw new Error("id is required.");
      if (action === "stop") {
        requireProof(meta, { action, id });
        endCurrent(id);
        return { stopped: true };
      }
      if (action !== "start") throw new Error("action must be one of spaces, start, stop.");
      const spaceId = args.spaceId, expiresAt = args.expiresAt;
      if (!Number.isSafeInteger(spaceId) || (spaceId as number) < 0) throw new Error("spaceId is required.");
      if (!Number.isSafeInteger(expiresAt) || (expiresAt as number) <= now() || (expiresAt as number) - now() > DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS) throw new Error("expiresAt must be within two hours.");
      requireProof(meta, { action, id, spaceId: spaceId as number });
      const live = link;
      if (!live || live.connection.aborted) throw new Error("This device is not connected for browser takeover.");
      if (current) endCurrent(current.id);

      const stop = new AbortController();
      const entry: { id: string; session: EgoTakeoverSession | undefined; stop: AbortController } = { id, session: undefined, stop };
      current = entry;
      const isCurrent = () => current === entry && !stop.signal.aborted && (expiresAt as number) > now() && link === live && !live.connection.aborted;
      const expiry = setTimeout(() => endCurrent(id), (expiresAt as number) - now());
      expiry.unref();
      stop.signal.addEventListener("abort", () => clearTimeout(expiry), { once: true });

      let readyResolve!: (size: { width: number; height: number }) => void;
      let readyReject!: (error: Error) => void;
      const ready = new Promise<{ width: number; height: number }>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
      const readyTimer = setTimeout(() => readyReject(new Error("Ego Lite did not show the tab in time.")), READY_TIMEOUT_MS);
      readyTimer.unref();
      const onEnd = (reason: TakeoverEndReason) => {
        readyReject(new Error(endMessage(reason)));
        // Only an end the relay did not ask for is reported back.
        if (current !== entry) return;
        current = undefined;
        stop.abort();
        if (link === live && !live.connection.aborted) live.end(id);
      };
      try {
        entry.session = await start(spaceId as number, {
          onReady: (size) => readyResolve(size),
          onFrame: (jpeg) => { if (isCurrent()) live.publish({ id, expiresAt: expiresAt as number, signal: stop.signal, isCurrent }, jpeg); },
          onEnd,
        }, options, AbortSignal.any([stop.signal]));
        if (stop.signal.aborted) entry.session.stop();
        const size = await Promise.race([ready, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }))]);
        return { id, width: size.width, height: size.height };
      } catch (error) {
        endCurrent(id);
        throw error;
      } finally {
        clearTimeout(readyTimer);
      }
    },
  };
}

function endMessage(reason: TakeoverEndReason): string {
  switch (reason) {
    case "space_missing": return "That Ego Lite space no longer exists.";
    case "space_busy": return "An agent is working in that Ego Lite space right now; try again when it hands the space to you.";
    case "no_tab": return "That Ego Lite space has no open tab.";
    case "page_gone": return "The tab closed or stopped responding.";
    default: return "The browser takeover ended.";
  }
}
