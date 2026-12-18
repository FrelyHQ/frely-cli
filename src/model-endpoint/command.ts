// `frely model serve|status|stop`: a model endpoint on 127.0.0.1 that needs no key. `serve` creates a Frely key with `keys.create` (the
// owner approves it on the web, with its expiry and spend limits in the same approval), keeps it only in this computer's secure storage and
// hands the endpoint to the background service, which adds the key to each model call. `stop` revokes the key (another approval).
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import {
  DEFAULT_ENDPOINT_NAME, DEFAULT_ENDPOINT_PORT, NAMED_ENDPOINT_FIRST_PORT,
  endpointSecrets, listModelEndpoints, removeModelEndpoint, saveModelEndpoint, type EndpointSecrets, type ModelEndpoint,
} from "./state.js";
import { serveCommandOf } from "./serve.js";

type Call = (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface ModelCommandIo {
  out: (text: string) => void;
  /** A Cloud tool call that waits for the owner's approval. */
  call: Call;
  /** The gateway origin of the logged-in instance. */
  origin: () => Promise<string>;
  /** Starts the background service when it is not running, so it picks the endpoint up. */
  ensureDaemon: () => Promise<void>;
  /** Whether something on this computer already listens on 127.0.0.1:<port>. */
  portInUse: (port: number) => Promise<boolean>;
  /** Whether the background service is running (for `status`). */
  daemonActive?: () => Promise<boolean>;
  secrets?: EndpointSecrets;
  list?: () => Promise<ModelEndpoint[]>;
  save?: (endpoint: ModelEndpoint) => Promise<void>;
  remove?: (name: string) => Promise<void>;
  now?: () => number;
  hostName?: string;
}

export const MODEL_USAGE = "Usage: frely model serve [--name <name>] [--hours <n> | --until <time>] [--limit <USD>] [--period <USD>/<n>h|d|w] [--port <n>] [--local-token] [--json] | frely model status [--json] | frely model stop [--name <name> | --all]";
const DEFAULT_HOURS = 24;
const UNIT_SECONDS: Readonly<Record<string, number>> = { m: 60, h: 3600, d: 86_400, w: 604_800 };

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value. ${MODEL_USAGE}`);
  return value;
}

function checkFlags(args: readonly string[], valued: readonly string[], plain: readonly string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (valued.includes(arg)) { index += 1; continue; }
    if (!plain.includes(arg)) throw new Error(`Unknown argument ${arg}. ${MODEL_USAGE}`);
  }
}

function endpointName(args: readonly string[]): string {
  const name = option(args, "--name") ?? DEFAULT_ENDPOINT_NAME;
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)) throw new Error("--name takes lowercase letters, digits and hyphens (at most 40).");
  return name;
}

function positiveAmount(value: string, flag: string): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`${flag} must be an amount in USD above 0.`);
  return amount;
}

/** `--period 5/1d`: at most 5 USD in any 1 day (also m, h, w; the number before the unit may be left out). */
export function parsePeriod(value: string): { amount: number; windowSeconds: number } {
  const match = /^([0-9]*\.?[0-9]+)\/([0-9]*)([mhdw])$/u.exec(value.trim());
  if (!match) throw new Error("--period must look like 5/1d (USD per window; the window in m, h, d or w).");
  const count = match[2] === "" ? 1 : Number(match[2]);
  if (!Number.isInteger(count) || count < 1) throw new Error("--period needs a window of at least 1.");
  return { amount: positiveAmount(match[1]!, "--period"), windowSeconds: count * UNIT_SECONDS[match[3]!]! };
}

function expiryOf(args: readonly string[], now: number): string {
  const hours = option(args, "--hours");
  const until = option(args, "--until");
  if (hours !== undefined && until !== undefined) throw new Error("Give --hours or --until, not both.");
  if (until !== undefined) {
    const time = Date.parse(until);
    if (!Number.isFinite(time) || time <= now) throw new Error("--until must be a date and time in the future, for example 2026-12-31T18:00:00+08:00.");
    return new Date(time).toISOString();
  }
  const count = hours === undefined ? DEFAULT_HOURS : Number(hours);
  if (!Number.isFinite(count) || count <= 0) throw new Error("--hours must be a number above 0.");
  return new Date(now + count * 3_600_000).toISOString();
}

function active(endpoint: ModelEndpoint, now: number): boolean {
  return endpoint.expiresAt === null || Date.parse(endpoint.expiresAt) > now;
}

function baseUrls(port: number): { openai: string; anthropic: string } {
  return { openai: `http://127.0.0.1:${port}/v1`, anthropic: `http://127.0.0.1:${port}` };
}

async function choosePort(name: string, requested: string | undefined, others: readonly ModelEndpoint[], portInUse: (port: number) => Promise<boolean>): Promise<number> {
  const taken = new Set(others.map((endpoint) => endpoint.port));
  if (requested !== undefined) {
    const port = Number(requested);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be a whole number from 1024 to 65535.");
    if (taken.has(port)) throw new Error(`Port ${port} is used by another model endpoint (frely model status).`);
    if (await portInUse(port)) throw new Error(`Something on this computer already listens on 127.0.0.1:${port}. Pick another with --port.`);
    return port;
  }
  if (name === DEFAULT_ENDPOINT_NAME) {
    if (taken.has(DEFAULT_ENDPOINT_PORT) || await portInUse(DEFAULT_ENDPOINT_PORT)) throw new Error(`Port ${DEFAULT_ENDPOINT_PORT} is already in use. Pick another with --port.`);
    return DEFAULT_ENDPOINT_PORT;
  }
  for (let port = NAMED_ENDPOINT_FIRST_PORT; port < NAMED_ENDPOINT_FIRST_PORT + 200; port += 1) {
    if (!taken.has(port) && !(await portInUse(port))) return port;
  }
  throw new Error("No free port found from 4142. Pick one with --port.");
}

async function serve(args: readonly string[], io: ModelCommandIo, deps: Required<Pick<ModelCommandIo, "secrets" | "list" | "save" | "remove" | "now">>): Promise<number> {
  checkFlags(args, ["--name", "--hours", "--until", "--limit", "--period", "--port"], ["--local-token", "--json"]);
  const now = deps.now();
  const name = endpointName(args);
  const expiresAt = expiryOf(args, now);
  const limit = option(args, "--limit");
  const period = option(args, "--period");
  const lifetimeAmount = limit === undefined ? undefined : positiveAmount(limit, "--limit");
  const periodicAmount = period === undefined ? undefined : parsePeriod(period);
  const all = await deps.list();
  const existing = all.find((endpoint) => endpoint.name === name);
  if (existing && active(existing, now)) {
    throw new Error(`The ${name === DEFAULT_ENDPOINT_NAME ? "default authorization" : `authorization "${name}"`} is active until ${existing.expiresAt ?? "it is revoked"}. Run \`frely model stop${name === DEFAULT_ENDPOINT_NAME ? "" : ` --name ${name}`}\` first to replace it.`);
  }
  const others = all.filter((endpoint) => endpoint.name !== name);
  // An expired record keeps its port: the background service already holds it.
  const port = existing && option(args, "--port") === undefined ? existing.port : await choosePort(name, option(args, "--port"), others, io.portInUse);
  const origin = await io.origin();

  const created = await io.call("keys.create", {
    name: `frely model ${name} on ${io.hostName ?? hostname()}`.slice(0, 120),
    expiresAt,
    ...(lifetimeAmount === undefined ? {} : { lifetimeAmount }),
    ...(periodicAmount === undefined ? {} : { periodicAmount }),
  });
  const rawKey = created.rawKey;
  const apiKey = created.apiKey && typeof created.apiKey === "object" ? created.apiKey as Record<string, unknown> : {};
  if (typeof rawKey !== "string" || !rawKey || typeof apiKey.id !== "string") throw new Error("Frely did not return a key, so no endpoint was set up.");
  const token = args.includes("--local-token") ? `frely-local-${randomBytes(24).toString("base64url")}` : undefined;
  const endpoint: ModelEndpoint = {
    name, port, origin, keyId: apiKey.id, prefix: typeof apiKey.prefix === "string" ? apiKey.prefix : null,
    expiresAt: typeof apiKey.expiresAt === "string" ? apiKey.expiresAt : expiresAt, localToken: token !== undefined, createdAt: new Date(now).toISOString(),
  };
  try {
    if (existing && existing.origin !== origin) await deps.secrets.clear(existing);
    await deps.secrets.save(endpoint, { key: rawKey, ...(token === undefined ? {} : { token }) });
    await deps.save(endpoint);
    await io.ensureDaemon();
  } catch (error) {
    await deps.remove(name).catch(() => undefined);
    await deps.secrets.clear(endpoint).catch(() => undefined);
    throw new Error(`${(error as Error).message} The new key ${endpoint.keyId} was created but is not in use; revoke it on the Keys page or with frely api call keys.revoke.`);
  }
  const urls = baseUrls(port);
  if (args.includes("--json")) {
    io.out(`${JSON.stringify({ name, port, keyId: endpoint.keyId, prefix: endpoint.prefix, expiresAt: endpoint.expiresAt, lifetimeAmount: lifetimeAmount ?? null, periodicAmount: periodicAmount ?? null, localToken: endpoint.localToken, openaiBaseUrl: urls.openai, anthropicBaseUrl: urls.anthropic })}\n`);
    return 0;
  }
  const limits = [lifetimeAmount === undefined ? null : `${lifetimeAmount} USD in total`, periodicAmount === undefined ? null : `${periodicAmount.amount} USD per ${periodicAmount.windowSeconds} s`].filter(Boolean);
  io.out(`Model endpoint ${name} on http://127.0.0.1:${port}, kept by the background service until ${endpoint.expiresAt}. Spend limit: ${limits.length > 0 ? limits.join(", ") : "none"}.\n`);
  io.out(`OPENAI_BASE_URL=${urls.openai}\nANTHROPIC_BASE_URL=${urls.anthropic}\n`);
  io.out(token === undefined ? "Any non-empty API key works; the endpoint adds the real one.\n" : `Use the local token as the API key: ${token}\n`);
  return 0;
}

async function status(args: readonly string[], io: ModelCommandIo, deps: Required<Pick<ModelCommandIo, "secrets" | "list" | "now">>): Promise<number> {
  checkFlags(args, [], ["--json"]);
  const now = deps.now();
  const endpoints = [...await deps.list()].sort((a, b) => a.port - b.port);
  const daemon = io.daemonActive ? await io.daemonActive().catch(() => false) : true;
  const rows = await Promise.all(endpoints.map(async (endpoint) => ({
    name: endpoint.name, port: endpoint.port, keyId: endpoint.keyId, prefix: endpoint.prefix, expiresAt: endpoint.expiresAt,
    active: active(endpoint, now), ...baseUrls(endpoint.port),
    localToken: endpoint.localToken ? await deps.secrets.token(endpoint).catch(() => null) : null,
  })));
  if (args.includes("--json")) { io.out(`${JSON.stringify({ daemon, endpoints: rows.map(({ openai, anthropic, ...row }) => ({ ...row, openaiBaseUrl: openai, anthropicBaseUrl: anthropic })) })}\n`); return 0; }
  if (rows.length === 0) { io.out("No model endpoint. Run `frely model serve` to authorize one.\n"); return 0; }
  for (const row of rows) {
    io.out(`${row.name}: ${row.openai} (Anthropic: ${row.anthropic}) key ${row.prefix ?? row.keyId}… ${row.active ? `until ${row.expiresAt ?? "revoked"}` : `expired ${row.expiresAt}; run \`${serveCommandOf(row.name)}\``}${row.localToken ? `, local token ${row.localToken}` : ""}\n`);
  }
  if (!daemon) io.out("The background service is not running, so these ports are closed. Start it with `frely link on` or run `frely model serve` again.\n");
  return 0;
}

async function stop(args: readonly string[], io: ModelCommandIo, deps: Required<Pick<ModelCommandIo, "secrets" | "list" | "remove" | "now">>): Promise<number> {
  checkFlags(args, ["--name"], ["--all"]);
  const all = await deps.list();
  if (args.includes("--all") && args.includes("--name")) throw new Error("Give --name or --all, not both.");
  const chosen = args.includes("--all") ? all : all.filter((endpoint) => endpoint.name === endpointName(args));
  if (chosen.length === 0) { io.out(args.includes("--all") ? "No model endpoint.\n" : `No model endpoint named ${endpointName(args)}.\n`); return 0; }
  for (const endpoint of chosen) {
    // A key past its expiry cannot be used, so it needs no approval to retire.
    const live = active(endpoint, deps.now());
    if (live) await io.call("keys.revoke", { keyId: endpoint.keyId });
    await deps.remove(endpoint.name);
    await deps.secrets.clear(endpoint);
    io.out(`Model endpoint ${endpoint.name} stopped; its key ${endpoint.prefix ?? endpoint.keyId}… ${live ? "was revoked" : "had already expired"}. Port ${endpoint.port} closes within a few seconds.\n`);
  }
  return 0;
}

/** Runs one `frely model` command; returns the exit code. */
export async function runModelCommand(args: readonly string[], io: ModelCommandIo): Promise<number> {
  const deps = {
    secrets: io.secrets ?? endpointSecrets(), list: io.list ?? listModelEndpoints, save: io.save ?? saveModelEndpoint,
    remove: io.remove ?? removeModelEndpoint, now: io.now ?? Date.now,
  };
  const [sub, ...rest] = args;
  if (sub === "serve") return serve(rest, io, deps);
  if (sub === "status") return status(rest, io, deps);
  if (sub === "stop") return stop(rest, io, deps);
  throw new Error(MODEL_USAGE);
}
