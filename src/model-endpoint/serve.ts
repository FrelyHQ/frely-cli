import type { IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { startModelProxy, type ModelProxy } from "../agent/local/model-proxy.js";
import { endpointSecrets, listModelEndpoints, DEFAULT_ENDPOINT_NAME, type EndpointSecrets, type ModelEndpoint } from "./state.js";

const POLL_MS = 10_000;

export function serveCommandOf(name: string): string {
  return name === DEFAULT_ENDPOINT_NAME ? "frely model serve" : `frely model serve --name ${name}`;
}

function presentedToken(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim());
    if (match) return match[1];
  }
  const key = request.headers["x-api-key"];
  return typeof key === "string" ? key.trim() : undefined;
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Who may use a local endpoint: a program on this computer that calls 127.0.0.1 or localhost on this port. A request with a browser
 * `Origin`, or with any other `Host` (a web page reaching the port through DNS rebinding), is refused. With a local token, only a request
 * that carries it (`Authorization: Bearer <token>` or `x-api-key`) is let through; `token` is null when the token was asked for but is missing.
 */
export function localAdmission(port: number, token: string | null | undefined): (request: IncomingMessage) => { status: number; message: string } | undefined {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  return (request) => {
    if (request.headers.origin !== undefined) return { status: 403, message: "Requests from a web page are refused. Call this endpoint from a program on this computer." };
    if (!hosts.includes((request.headers.host ?? "").toLowerCase())) return { status: 403, message: `Call this endpoint as http://127.0.0.1:${port} or http://localhost:${port}.` };
    if (token === undefined) return undefined;
    const presented = presentedToken(request);
    if (token === null || presented === undefined || !sameToken(presented, token)) return { status: 401, message: "This endpoint needs its local token as the API key. `frely model status` shows it." };
    return undefined;
  };
}

/** For the gateway's 401 and 402: its own reason, then what to run. Other statuses pass through as they are. */
export function reauthorizeMessage(endpoint: Pick<ModelEndpoint, "name">): (status: number, upstream: string | undefined) => string | undefined {
  return (status, upstream) => {
    if (status !== 401 && status !== 402) return undefined;
    const reason = upstream ? `${upstream.replace(/\s+$/u, "")}${/[.!?]$/u.test(upstream.trim()) ? "" : "."} ` : "";
    return `${reason}This authorization has expired, reached its spend limit or was revoked. Run \`${serveCommandOf(endpoint.name)}\` to authorize again.`;
  };
}

/** Starts the listener of one endpoint on 127.0.0.1:<port>. The key is read from secure storage on every call. */
export async function startModelEndpoint(endpoint: ModelEndpoint, secrets: EndpointSecrets = endpointSecrets(), fetchFn?: typeof fetch): Promise<ModelProxy> {
  const token = endpoint.localToken ? await secrets.token(endpoint).catch(() => null) : undefined;
  return startModelProxy({
    socketPath: "",
    tcp: true,
    port: endpoint.port,
    upstream: endpoint.origin,
    authorization: async () => {
      const key = await secrets.key(endpoint);
      if (!key) throw new Error(`No key is saved for this authorization. Run \`${serveCommandOf(endpoint.name)}\` to authorize again.`);
      return `Bearer ${key}`;
    },
    admit: localAdmission(endpoint.port, token),
    upstreamRefusal: reauthorizeMessage(endpoint),
    ...(fetchFn ? { fetchFn } : {}),
  });
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Runs inside the device daemon: every saved endpoint gets its listener; a removed or changed one is closed (and a changed one opened
 * again). A port that cannot be opened is logged once and tried again on the next pass.
 */
export async function superviseModelEndpoints(options: {
  signal: AbortSignal; log: (text: string) => void; pollMs?: number;
  list?: () => Promise<ModelEndpoint[]>; start?: (endpoint: ModelEndpoint) => Promise<ModelProxy>;
}): Promise<void> {
  const list = options.list ?? listModelEndpoints;
  const start = options.start ?? ((endpoint: ModelEndpoint) => startModelEndpoint(endpoint));
  const running = new Map<string, { signature: string; proxy: ModelProxy }>();
  const failed = new Map<string, string>();
  const signatureOf = (endpoint: ModelEndpoint) => JSON.stringify(endpoint);
  while (!options.signal.aborted) {
    const endpoints = await list().catch(() => null);
    if (endpoints) {
      const wanted = new Map(endpoints.map((endpoint) => [endpoint.name, endpoint]));
      for (const [name, run] of running) {
        const next = wanted.get(name);
        if (next && signatureOf(next) === run.signature) continue;
        await run.proxy.close().catch(() => undefined);
        running.delete(name);
        if (!next) options.log(`Model endpoint ${name} stopped.`);
      }
      for (const endpoint of endpoints) {
        if (running.has(endpoint.name) || options.signal.aborted) continue;
        const signature = signatureOf(endpoint);
        try {
          running.set(endpoint.name, { signature, proxy: await start(endpoint) });
          failed.delete(endpoint.name);
          options.log(`Model endpoint ${endpoint.name} on http://127.0.0.1:${endpoint.port}.`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (failed.get(endpoint.name) !== `${signature}${message}`) options.log(`Model endpoint ${endpoint.name} could not open 127.0.0.1:${endpoint.port}: ${message}`);
          failed.set(endpoint.name, `${signature}${message}`);
        }
      }
    }
    await abortableSleep(options.pollMs ?? POLL_MS, options.signal);
  }
  await Promise.all([...running.values()].map((run) => run.proxy.close().catch(() => undefined)));
}
