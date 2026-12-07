import { connect as netConnect, type Socket } from "node:net";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";
import { transportKey, type DeviceTransportGrant } from "./transport.js";

/** An entry that just failed to connect is skipped by new connection attempts for this long, unless a probe shows it is back sooner. */
export const ENTRY_DOWN_MS = 5 * 60_000;
/** A failed entry must have failed this fast (a connection that held longer than this and then dropped is a network drop, not a dead entry). */
export const ENTRY_FAST_FAIL_MS = 30_000;
/** Time allowed for the WebSocket handshake on an entry that has another entry behind it; the last entry keeps the long default. */
export const ENTRY_HANDSHAKE_MS = 5_000;
export const ENTRY_PROBE_INTERVAL_MS = 30_000;
/** Consecutive good probes before a connection moves back to a better entry. */
export const ENTRY_RECOVERY_PROBES = 2;
const PROBE_TIMEOUT_MS = 4_000;

/** Remembers which entries failed recently, so a device that fell back to the direct address does not retry the dead edge on every reconnect. */
export class EntryTracker {
  private readonly downUntil = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now, private readonly downMs = ENTRY_DOWN_MS) {}

  markDown(key: string): void { this.downUntil.set(key, this.now() + this.downMs); }
  markUp(key: string): void { this.downUntil.delete(key); }
  isDown(key: string): boolean {
    const until = this.downUntil.get(key);
    if (until === undefined) return false;
    if (until <= this.now()) { this.downUntil.delete(key); return false; }
    return true;
  }

  /** The key to start a connection attempt on: the first entry not marked down, or the first one when all are. */
  pick(transports: readonly DeviceTransportGrant[]): string | undefined {
    const usable = transports.find((transport) => !this.isDown(transportKey(transport)));
    return transportKey(usable ?? transports[0]!);
  }
}

/** The handshake time for the entry at `key`: short while another entry is behind it, so a dead one costs seconds. */
export function handshakeTimeoutFor(transports: readonly DeviceTransportGrant[], key: string): number | undefined {
  const index = transports.findIndex((transport) => transportKey(transport) === key);
  return index >= 0 && index < transports.length - 1 ? ENTRY_HANDSHAKE_MS : undefined;
}

function splitAddress(address: string): { host: string; port: number } {
  const index = address.lastIndexOf(":");
  const host = address.slice(0, index);
  return { host: host.startsWith("[") ? host.slice(1, -1) : host, port: Number(address.slice(index + 1)) };
}

/**
 * A `createConnection` for ws/https that opens the TCP connection at `address` while TLS still names the URL's host,
 * so the certificate checked is the relay's own one, forwarded byte for byte by the edge.
 */
export function connectVia(address: string, secure: boolean): (options: ConnectionOptions & { host?: string }) => Socket {
  const target = splitAddress(address);
  return (options) => secure
    ? tlsConnect({ ...options, host: target.host, port: target.port, servername: options.servername || options.host || "" })
    : netConnect({ host: target.host, port: target.port });
}

/**
 * Is the entry's relay reachable? `GET /device-relay/connect` answers 405 (it only takes POST) from a live Device Relay, so any other result,
 * including an edge error page, counts as down. Nothing secret is sent.
 */
export async function probeEntry(websocketUrl: string, fetchImpl: typeof fetch = fetch, timeoutMs = PROBE_TIMEOUT_MS, address?: string): Promise<boolean> {
  if (address) return await probeVia(websocketUrl, address, timeoutMs);
  const url = new URL(websocketUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/device-relay/connect";
  url.search = "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal });
    return response.status === 405;
  } catch { return false; } finally { clearTimeout(timer); }
}

/** {@link probeEntry} through a forwarding address: same request, the TCP connection goes to `address`, TLS and Host name the URL's host. */
function probeVia(websocketUrl: string, address: string, timeoutMs: number): Promise<boolean> {
  const url = new URL(websocketUrl);
  const secure = url.protocol === "wss:";
  return new Promise((resolve) => {
    const request = (secure ? httpsRequest : httpRequest)({
      host: url.hostname, port: url.port || (secure ? 443 : 80), path: "/device-relay/connect", method: "GET", timeout: timeoutMs, headers: { host: url.host },
      createConnection: connectVia(address, secure) as never,
    }, (response) => { response.resume(); resolve(response.statusCode === 405); });
    request.once("timeout", () => request.destroy());
    request.once("error", () => resolve(false));
    request.end();
  });
}

/** Lets the connection loop ask a live connection to move to another entry (it uses the same zero-drop migration as a relay restart). */
export class EntrySwitch {
  private listeners = new Set<(key: string) => void>();
  subscribe(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  request(key: string): void { for (const listener of [...this.listeners]) listener(key); }
}

/**
 * While connected on a lower-priority entry, probes the better ones that were marked down; after {@link ENTRY_RECOVERY_PROBES} good probes in a row
 * the entry is marked up and `onRecovered` is told, so the connection can move back. Call `tick` from a timer (`start`) or directly in tests.
 */
export class EntryRecovery {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly good = new Map<string, number>();
  private busy = false;
  constructor(private readonly options: {
    transports: readonly DeviceTransportGrant[];
    currentKey: string;
    tracker: EntryTracker;
    probe: (transport: DeviceTransportGrant) => Promise<boolean>;
    onRecovered: (key: string) => void;
    intervalMs?: number;
  }) {}

  start(): void {
    if (this.timer || this.better().length === 0) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.intervalMs ?? ENTRY_PROBE_INTERVAL_MS);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** Entries listed before the current one that are marked down, best first. */
  private better(): DeviceTransportGrant[] {
    const index = this.options.transports.findIndex((transport) => transportKey(transport) === this.options.currentKey);
    return this.options.transports.slice(0, Math.max(index, 0)).filter((transport) => this.options.tracker.isDown(transportKey(transport)));
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const transport of this.better()) {
        const key = transportKey(transport);
        if (!await this.options.probe(transport)) { this.good.set(key, 0); continue; }
        const count = (this.good.get(key) ?? 0) + 1;
        this.good.set(key, count);
        if (count >= ENTRY_RECOVERY_PROBES) {
          this.options.tracker.markUp(key);
          this.stop();
          this.options.onRecovered(key);
          return;
        }
      }
    } finally { this.busy = false; }
  }
}
