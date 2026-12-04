import { isLoopbackHost } from "../provider/state.js";

/**
 * The shared half of "device port share": a model, MCP or A2A endpoint that this computer can reach (this computer, a LAN or Tailscale
 * address, a host name, or a public https address only this computer may use) is registered with Frely, and this computer forwards to that
 * one confirmed address and nothing else. Model shares forward through the Device Relay and finish as a Provider; MCP and A2A shares forward
 * through frp. Both use the same target rules, the same confirmation and the same web entry (the relay-made `port_share` tool).
 */
export type PortShareType = "model" | "mcp" | "a2a";
export const PORT_SHARE_TYPES: readonly PortShareType[] = ["model", "mcp", "a2a"];

/** Relay-made, never listed: the owner's port share from the Frely web page. */
export const PORT_SHARE_TOOL = "port_share";
/** The owner's web confirmation, bound to one action, type and exact URL; the relay strips this key from client calls. */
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

/** Checks that the call carries the owner's web confirmation for exactly this action, type and URL. A call without it (an AI client's) is refused. */
export function requirePortShareProof(meta: unknown, expected: PortShareProofExpectation): void {
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[PORT_SHARE_META_KEY] as Record<string, unknown> | undefined : undefined;
  if (!proof || typeof proof.approvalId !== "string" || !proof.approvalId || proof.action !== expected.action || proof.type !== expected.type || proof.url !== expected.url) {
    throw new Error("This port share was not confirmed. Confirm it on the Frely web page for this device.");
  }
}
