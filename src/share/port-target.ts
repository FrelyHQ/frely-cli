import { isLoopbackHost } from "../provider/state.js";

/**
 * The shared half of "device port share", the one `port_share` tool for everything this computer shares: a model, MCP or A2A endpoint, a
 * loopback web page (http) and a read-only folder. Two channels reach it. The owner's web page confirms an exact target (see
 * `requirePortShareProof`), so model/MCP/A2A shares may name any address this computer can reach, an http share names a loopback port and a
 * folder share any absolute folder path; the owner channel also lists and stops shares. An AI client has no proof and is held to loopback
 * (or a workspace folder), with the owner's browser approval for http, folder, MCP and A2A shares.
 */
export type PortShareType = "model" | "mcp" | "a2a" | "http" | "folder";
export const PORT_SHARE_TYPES: readonly PortShareType[] = ["model", "mcp", "a2a", "http", "folder"];
/** The types the owner's web page can confirm: every type, each bound to its exact target (see `requirePortShareProof`). */
export const OWNER_PORT_SHARE_TYPES: readonly PortShareType[] = ["model", "mcp", "a2a", "http", "folder"];

/** The unified share tool, listed by the daemon; the owner's web calls arrive through the relay with a proof in `_meta`. */
export const PORT_SHARE_TOOL = "port_share";
/**
 * The owner's web confirmation, bound to one action and its exact target; the relay strips this key from client calls. The proof is
 * `{ approvalId, action, type?, url? | port? | path? | id? }`: model/MCP/A2A bind the confirmed URL, http binds the loopback port (as
 * `port`, or as `url: "http://127.0.0.1:<port>"`), folder binds the exact absolute path string the owner confirmed (as `path`, or as
 * `url`; the device resolves symlinks only after the proof checks out), stop binds the share `id`, and list binds the action alone.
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

export interface PortShareProofExpectation {
  readonly action: string;
  /** Required for probe/share; a list/stop proof may omit it (the action, and for stop the id, are the binding). */
  readonly type?: PortShareType;
  /** Model/MCP/A2A: the exact URL the owner confirmed. */
  readonly url?: string;
  /** Http: the loopback port; the proof may carry it as `port` or as `url: "http://127.0.0.1:<port>"` (both, if both are present). */
  readonly port?: number;
  /** Folder: the exact absolute path; the proof may carry it as `path` or as `url` (both, if both are present). */
  readonly path?: string;
  /** Stop: the exact share id. */
  readonly id?: string;
}

/** Whether the call carries an owner web confirmation at all. Its presence selects the owner channel; a wrong proof is refused, never downgraded to the agent channel. */
export function hasPortShareProof(meta: unknown): boolean {
  return Boolean(meta && typeof meta === "object" && (meta as Record<string, unknown>)[PORT_SHARE_META_KEY]);
}

/**
 * Checks that the call carries the owner's web confirmation for exactly this action and target. Every target field the proof carries
 * (`url`, `port`, `path`, `id`) must agree with the expected target: a field naming another kind of target is a mismatch, never ignored,
 * so a proof confirmed for one share cannot be replayed against another action, port, path or id.
 */
export function requirePortShareProof(meta: unknown, expected: PortShareProofExpectation): void {
  const fail = (): never => { throw new Error("This port share was not confirmed. Confirm it on the Frely web page for this device."); };
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[PORT_SHARE_META_KEY] : undefined;
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return fail();
  const fields = proof as Record<string, unknown>;
  if (typeof fields.approvalId !== "string" || !fields.approvalId || fields.approvalId.length > 128 || fields.action !== expected.action) return fail();
  if (expected.type !== undefined && fields.type !== expected.type) return fail();
  const { url, port, path, id } = fields;
  if (expected.url !== undefined) {
    if (url !== expected.url || port !== undefined || path !== undefined || id !== undefined) return fail();
  } else if (expected.port !== undefined) {
    if (path !== undefined || id !== undefined) return fail();
    if (port !== undefined && port !== expected.port) return fail();
    if (url !== undefined && url !== `http://127.0.0.1:${expected.port}`) return fail();
    if (port === undefined && url === undefined) return fail();
  } else if (expected.path !== undefined) {
    if (port !== undefined || id !== undefined) return fail();
    if (path !== undefined && path !== expected.path) return fail();
    if (url !== undefined && url !== expected.path) return fail();
    if (path === undefined && url === undefined) return fail();
  } else if (expected.id !== undefined) {
    if (id !== expected.id || url !== undefined || port !== undefined || path !== undefined) return fail();
  } else if (url !== undefined || port !== undefined || path !== undefined || id !== undefined) return fail();
}
