/** What the relay returns for a share session (`POST /api/user/device-relay/shares`, action create). */
export interface ShareGrant {
  readonly id: string;
  readonly url: string;
  readonly expiresAt: string;
  readonly node: string;
  readonly bandwidthBytesPerSecond: number;
  readonly remainingBytes: number;
  /** Set for a folder share: the `/f/<code>` link people open it through. The raw share address is not a way in. */
  /** Set for a web-page share: who may open it (after signing in to Frely). */
  readonly share?: { readonly visibility: string };
  readonly folder?: { readonly code: string; readonly url: string; readonly visibility: string; /** When the link itself ends; later than `expiresAt` for a link that lasts days. */ readonly expiresAt?: string };
  readonly frpc: {
    readonly serverAddr: string;
    readonly serverPort: number;
    readonly user: string;
    readonly token: string;
    readonly proxyName: string;
    readonly subdomain: string;
  };
}

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:]{2,45}\])$/u;

/** Checks the grant's shape before anything of it reaches a process or a file; throws on anything unexpected. */
export function parseShareGrant(value: unknown): ShareGrant {
  const fail = (): never => { throw new Error("Frely returned an invalid share session."); };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const grant = value as Record<string, unknown>, frpc = grant.frpc as Record<string, unknown> | undefined;
  if (typeof grant.id !== "string" || !/^frps_[0-9a-f]{24}$/u.test(grant.id)) return fail();
  if (typeof grant.url !== "string" || typeof grant.expiresAt !== "string" || typeof grant.node !== "string") return fail();
  if (typeof grant.bandwidthBytesPerSecond !== "number" || typeof grant.remainingBytes !== "number") return fail();
  if (!frpc || typeof frpc !== "object") return fail();
  const { serverAddr, serverPort, user, token, proxyName, subdomain } = frpc;
  if (typeof serverAddr !== "string" || !HOST.test(serverAddr)) return fail();
  if (typeof serverPort !== "number" || !Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535) return fail();
  if (user !== grant.id || typeof token !== "string" || !/^frs_[A-Za-z0-9_-]{20,64}$/u.test(token)) return fail();
  if (proxyName !== "share" || typeof subdomain !== "string" || !/^s[0-9a-f]{14}$/u.test(subdomain)) return fail();
  let link: URL;
  try { link = new URL(grant.url); } catch { return fail(); }
  if (link.protocol !== "https:" || !link.hostname.startsWith(`${subdomain}.`)) return fail();
  let folder: ShareGrant["folder"];
  if (grant.folder !== undefined) {
    const f = grant.folder as Record<string, unknown> | null;
    if (!f || typeof f.code !== "string" || !/^[0-9A-Za-z]{10}$/u.test(f.code) || typeof f.url !== "string" || typeof f.visibility !== "string") return fail();
    try { if (new URL(f.url).protocol !== "https:") return fail(); } catch { return fail(); }
    folder = { code: f.code, url: f.url, visibility: f.visibility, ...(typeof f.expiresAt === "string" && !Number.isNaN(Date.parse(f.expiresAt)) ? { expiresAt: f.expiresAt } : {}) };
  }
  const shareInfo = grant.share as Record<string, unknown> | null | undefined;
  const share = shareInfo && typeof shareInfo.visibility === "string" ? { visibility: shareInfo.visibility } : undefined;
  return { id: grant.id, url: grant.url, expiresAt: grant.expiresAt, node: grant.node, bandwidthBytesPerSecond: grant.bandwidthBytesPerSecond, remainingBytes: grant.remainingBytes, ...(folder ? { folder } : {}), ...(share ? { share } : {}), frpc: { serverAddr, serverPort, user, token, proxyName, subdomain } };
}

/**
 * The frpc config for a share: one http proxy that points at the local gateway on loopback. No client plugin, no admin port and no
 * other proxy type are ever written, and `localIP` is fixed here, never taken from the relay.
 */
export function frpcConfigToml(grant: ShareGrant, gatewayPort: number, env: NodeJS.ProcessEnv = process.env): string {
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1 || gatewayPort > 65535) throw new Error("Invalid gateway port.");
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
    `name = ${q(grant.frpc.proxyName)}`,
    `type = "http"`,
    `localIP = "127.0.0.1"`,
    `localPort = ${gatewayPort}`,
    `subdomain = ${q(grant.frpc.subdomain)}`,
    // Frely's admission plugin switches the proxy to encrypted work connections on the server; frpc decides from its own config, so it must match or every page is garbage.
    `transport.useEncryption = true`,
    ``,
  ].join("\n");
}

/**
 * frpc dials frps with a raw TCP connection, which the command sandbox (SANDBOX_RUNTIME=1) only allows through its own local proxy:
 * outside that proxy the dial fails after about 10 seconds. Inside the sandbox frpc is therefore pointed at the proxy the sandbox
 * advertises (it accepts HTTP CONNECT to any host and port). Outside the sandbox nothing changes: no proxy variable is read.
 */
export function sandboxProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.SANDBOX_RUNTIME !== "1") return undefined;
  for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    const value = env[name]?.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) && url.hostname) return value;
    } catch { /* not a URL: try the next variable */ }
  }
  return undefined;
}

export function frpcTransportLines(env: NodeJS.ProcessEnv = process.env): string[] {
  const proxy = sandboxProxyUrl(env);
  return proxy ? [`transport.proxyURL = ${JSON.stringify(proxy.replace(/^socks5h:/u, "socks5:"))}`] : [];
}
