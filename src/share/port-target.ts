import { isLoopbackHost } from "../provider/state.js";

/**
 * The shared half of "device port share", the one `port_share` tool for everything this computer shares: a model, MCP or A2A endpoint, a
 * loopback web page (http) and a read-only folder. Two channels reach it. The owner's web page confirms an exact target (see
 * `requirePortShareProof`), so model/MCP/A2A shares may name any address this computer can reach, an http share names a loopback port and a
 * folder share any absolute folder path. An AI client has no proof and is held to loopback (or a workspace folder), with the owner's
 * browser approval for http, folder, MCP and A2A shares.
 */
export type PortShareType = "model" | "mcp" | "a2a" | "http" | "folder";
export const PORT_SHARE_TYPES: readonly PortShareType[] = ["model", "mcp", "a2a", "http", "folder"];
/** The types the owner's web page can confirm: every type, each bound to its exact target string (see `requirePortShareProof`). */
export const OWNER_PORT_SHARE_TYPES: readonly PortShareType[] = ["model", "mcp", "a2a", "http", "folder"];

/** The unified share tool, listed by the daemon; the owner's web calls arrive through the relay with a proof in `_meta`. */
export const PORT_SHARE_TOOL = "port_share";
/**
 * The owner's web confirmation, bound to one action, type and exact target string; the relay strips this key from client calls. The target
 * string is the model/MCP/A2A URL as confirmed, `http://127.0.0.1:<port>` for an http share, and the exact absolute path string the owner
 * confirmed for a folder share (the device resolves symlinks only after the proof checks out).
 */
export const PORT_SHARE_META_KEY = "frely/port-share";

/** Where an MCP or A2A service listens. The default is a port on this computer. */
export interface ServiceTarget { readonly protocol: "http" | "https"; readonly host: string; readonly port: number }

export const SERVICE_HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|[0-9A-Fa-f:]{2,45})$/u;

/** `host` as it goes into frp's `localIP` / an address: IPv6 without brackets. */
function bareHost(hostname: string): string { return hostname.replace(/^\[|\]$/gu, ""); }

/** Parses `http(s)://host[:port]` (a path is ignored: only the address is forwarded) or a bare port number on this computer. */
export function parseServiceTarget(input: string | number): ServiceTarget {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < 1 || input > 65535) throw new Error("The port must be a number from 1 to 65535.");
    return { protocol: "http", host: "127.0.0.1", port: input };
  }
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("The address must be a URL such as http://192.168.1.5:8080."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("The address must use http or https.");
  if (url.username || url.password) throw new Error("The address cannot contain credentials.");
  const host = bareHost(url.hostname);
  if (!SERVICE_HOST.test(host)) throw new Error("The address has an invalid host.");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { protocol: url.protocol === "https:" ? "https" : "http", host, port };
}

/** The address the owner confirms for a service: protocol, host and port, no path. */
export function serviceTargetUrl(target: ServiceTarget): string {
  return `${target.protocol}://${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`;
}

export function isLoopbackTarget(target: Pick<ServiceTarget, "host">): boolean {
  return isLoopbackHost(target.host.includes(":") ? `[${target.host}]` : target.host);
}

export interface PortShareProofExpectation { readonly action: string; readonly type: PortShareType; readonly url: string }

/** Whether the call carries an owner web confirmation at all. Its presence selects the owner channel; a wrong proof is refused, never downgraded to the agent channel. */
export function hasPortShareProof(meta: unknown): boolean {
  return Boolean(meta && typeof meta === "object" && (meta as Record<string, unknown>)[PORT_SHARE_META_KEY]);
}

/** Checks that the call carries the owner's web confirmation for exactly this action, type and URL. */
export function requirePortShareProof(meta: unknown, expected: PortShareProofExpectation): void {
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[PORT_SHARE_META_KEY] as Record<string, unknown> | undefined : undefined;
  if (!proof || typeof proof.approvalId !== "string" || !proof.approvalId || proof.action !== expected.action || proof.type !== expected.type || proof.url !== expected.url) {
    throw new Error("This port share was not confirmed. Confirm it on the Frely web page for this device.");
  }
}
