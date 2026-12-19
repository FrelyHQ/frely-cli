import { frpcTransportLines } from "./frpc-config.js";
import { SERVICE_HOST, type ServiceTarget } from "./port-target.js";
/** What the relay returns for a service session (`POST /api/user/device-relay/services`, action session). */
export interface ServiceGrant {
  readonly id: string;
  readonly serviceShareId: string;
  readonly expiresAt: string;
  readonly node: string;
  readonly bandwidthBytesPerSecond: number;
  readonly remainingBytes: number;
  readonly frpc: {
    readonly serverAddr: string;
    readonly serverPort: number;
    readonly user: string;
    readonly token: string;
    readonly proxyName: "svc";
    readonly proxyType: "stcp";
    readonly secretKey: string;
    readonly allowUsers: readonly string[];
  };
}

export type ServiceType = "mcp" | "a2a";

/** A registered service as `register` and `list` return it. The local port is never part of it, except that `services.register` echoes the approved `url` back once; it is checked against the proposal and never stored. */
export interface ServiceShareRecord { readonly id: string; readonly deviceId: string; readonly type: ServiceType; readonly label: string; readonly createdAt: string; readonly url?: string }

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:]{2,45}\])$/u;
const SECRET = /^[A-Za-z0-9_-]{20,128}$/u;
const VISITOR = /^[A-Za-z0-9_.-]{1,80}$/u;
export const SERVICE_SHARE_ID = /^svcs_[0-9a-f]{24}$/u;

/** Checks the grant's shape before anything of it reaches a process or a file; throws on anything unexpected. */
export function parseServiceGrant(value: unknown): ServiceGrant {
  const fail = (): never => { throw new Error("Frely returned an invalid service session."); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const grant = value as Record<string, unknown>, frpc = grant.frpc as Record<string, unknown> | undefined;
  if (typeof grant.id !== "string" || !/^frps_[0-9a-f]{24}$/u.test(grant.id)) return fail();
  if (typeof grant.serviceShareId !== "string" || !SERVICE_SHARE_ID.test(grant.serviceShareId)) return fail();
  if (typeof grant.expiresAt !== "string" || !Number.isFinite(Date.parse(grant.expiresAt)) || typeof grant.node !== "string" || grant.node.length < 1 || grant.node.length > 64) return fail();
  if (typeof grant.bandwidthBytesPerSecond !== "number" || !Number.isFinite(grant.bandwidthBytesPerSecond) || grant.bandwidthBytesPerSecond < 0) return fail();
  if (typeof grant.remainingBytes !== "number" || !Number.isFinite(grant.remainingBytes) || grant.remainingBytes < 0) return fail();
  if (!frpc || typeof frpc !== "object" || Array.isArray(frpc)) return fail();
  const { serverAddr, serverPort, user, token, proxyName, proxyType, secretKey, allowUsers } = frpc;
  if (typeof serverAddr !== "string" || !HOST.test(serverAddr)) return fail();
  if (typeof serverPort !== "number" || !Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) return fail();
  if (user !== grant.id || typeof token !== "string" || !/^frs_[A-Za-z0-9_-]{20,64}$/u.test(token)) return fail();
  if (proxyName !== "svc" || proxyType !== "stcp") return fail();
  if (typeof secretKey !== "string" || !SECRET.test(secretKey)) return fail();
  if (!Array.isArray(allowUsers) || allowUsers.length < 1 || allowUsers.length > 4 || allowUsers.some((entry) => typeof entry !== "string" || !VISITOR.test(entry) || entry === "*")) return fail();
  return {
    id: grant.id, serviceShareId: grant.serviceShareId, expiresAt: grant.expiresAt, node: grant.node,
    bandwidthBytesPerSecond: grant.bandwidthBytesPerSecond, remainingBytes: grant.remainingBytes,
    frpc: { serverAddr, serverPort, user, token, proxyName, proxyType, secretKey, allowUsers: [...allowUsers] as string[] },
  };
}

/** Checks a `register` / `list` row. The account route names the id `id`; `services.register` names it `serviceShareId` (and echoes the approved `url`). Both are read, and if both ids are present they must agree. */
export function parseServiceRecord(value: unknown): ServiceShareRecord {
  const fail = (): never => { throw new Error("Frely returned an invalid service."); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const row = value as Record<string, unknown>;
  if (row.serviceShareId !== undefined && row.id !== undefined && row.serviceShareId !== row.id) return fail();
  const id = row.serviceShareId ?? row.id;
  if (typeof id !== "string" || !SERVICE_SHARE_ID.test(id) || typeof row.deviceId !== "string" || !row.deviceId || row.deviceId.length > 64) return fail();
  if (row.type !== "mcp" && row.type !== "a2a") return fail();
  if (typeof row.label !== "string" || row.label.length < 1 || row.label.length > 60) return fail();
  if (row.url !== undefined && (typeof row.url !== "string" || !row.url || row.url.length > 2048)) return fail();
  return {
    id, deviceId: row.deviceId, type: row.type, label: row.label,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
    ...(typeof row.url === "string" ? { url: row.url } : {}),
  };
}

/**
 * The frpc config for a service: exactly one stcp proxy that points at the address the owner confirmed (a port on this computer unless a
 * target was given). The target comes from this computer's own state, never from the relay. An https target is reached through frp's
 * `http2https` plugin, because the visitor speaks plain http through the tunnel. No admin port and no other proxy type are written.
 * The stcp key and `allowUsers` (Frely's visitor) come from the grant.
 */
export function serviceFrpcConfigToml(grant: ServiceGrant, target: number | ServiceTarget, env: NodeJS.ProcessEnv = process.env): string {
  const { protocol, host, port } = typeof target === "number" ? { protocol: "http" as const, host: "127.0.0.1", port: target } : target;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local port.");
  if (!SERVICE_HOST.test(host)) throw new Error("Invalid service host.");
  const q = (text: string): string => JSON.stringify(text);
  return [
    `serverAddr = ${q(grant.frpc.serverAddr.replace(/^\[|\]$/gu, ""))}`,
    `serverPort = ${grant.frpc.serverPort}`,
    `user = ${q(grant.frpc.user)}`,
    `loginFailExit = true`,
    `metadatas.token = ${q(grant.frpc.token)}`,
    `transport.tls.enable = true`,
    ...frpcTransportLines(env),
    `log.to = "console"`,
    `log.level = "info"`,
    ``,
    `[[proxies]]`,
    `name = "svc"`,
    `type = "stcp"`,
    `secretKey = ${q(grant.frpc.secretKey)}`,
    `allowUsers = [${grant.frpc.allowUsers.map(q).join(", ")}]`,
    ...(protocol === "https" ? [] : [`localIP = ${q(host)}`, `localPort = ${port}`]),
    // The admission plugin forces encrypted work connections on the server; frpc must use the same setting.
    `transport.useEncryption = true`,
    ``,
    ...(protocol === "https" ? [`[proxies.plugin]`, `type = "http2https"`, `localAddr = ${q(`${host.includes(":") ? `[${host}]` : host}:${port}`)}`, `hostHeaderRewrite = ${q(host)}`, ``] : []),
  ].join("\n");
}
