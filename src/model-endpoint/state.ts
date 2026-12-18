import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { credentialStore as secureCredentialStore, type CredentialStore } from "../credential-store.js";

/**
 * A local model endpoint (`frely model serve`): the background service listens on 127.0.0.1:<port> and adds this authorization's own
 * Frely key to every model call, so the application on this computer needs no key. The key and the optional local token live only in
 * this computer's secure storage; this file (0600) holds what is safe to show. A record stays after its key expires, so the port keeps
 * answering with the reason until `frely model stop` removes it.
 */
export interface ModelEndpoint {
  /** "default" for the device's own authorization; any other name was made with `--name`. */
  readonly name: string;
  readonly port: number;
  /** The gateway origin the key belongs to, for example https://api.frely.cloud. */
  readonly origin: string;
  readonly keyId: string;
  readonly prefix: string | null;
  readonly expiresAt: string | null;
  /** When true the endpoint accepts only requests that carry the local token (`--local-token`). */
  readonly localToken: boolean;
  readonly createdAt: string;
}

export const DEFAULT_ENDPOINT_NAME = "default";
export const DEFAULT_ENDPOINT_PORT = 4141;
/** Ports for named authorizations are taken from here up, the first free one. */
export const NAMED_ENDPOINT_FIRST_PORT = 4142;
const KEY_SERVICE = "frely-cli-model-endpoint-key-v1";
const TOKEN_SERVICE = "frely-cli-model-endpoint-token-v1";

interface State { version: 1; endpoints: ModelEndpoint[] }

export function modelEndpointStatePath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely", "model-endpoints.json");
}

export async function listModelEndpoints(): Promise<ModelEndpoint[]> {
  return (await readState()).endpoints;
}

export async function saveModelEndpoint(endpoint: ModelEndpoint): Promise<void> {
  const state = await readState();
  await writeState({ version: 1, endpoints: [...state.endpoints.filter((candidate) => candidate.name !== endpoint.name), endpoint] });
}

export async function removeModelEndpoint(name: string): Promise<void> {
  const state = await readState();
  const endpoints = state.endpoints.filter((endpoint) => endpoint.name !== name);
  if (endpoints.length !== state.endpoints.length) await writeState({ version: 1, endpoints });
}

/** The secrets of one endpoint, by its origin and name. */
export interface EndpointSecrets {
  key(endpoint: Pick<ModelEndpoint, "origin" | "name">): Promise<string | null>;
  token(endpoint: Pick<ModelEndpoint, "origin" | "name">): Promise<string | null>;
  save(endpoint: Pick<ModelEndpoint, "origin" | "name">, values: { key: string; token?: string }): Promise<void>;
  clear(endpoint: Pick<ModelEndpoint, "origin" | "name">): Promise<void>;
}

export function endpointSecrets(store: CredentialStore = secureCredentialStore): EndpointSecrets {
  const account = (endpoint: Pick<ModelEndpoint, "origin" | "name">) => `${endpoint.origin}#${endpoint.name}`;
  return {
    key: (endpoint) => store.getPassword(KEY_SERVICE, account(endpoint)),
    token: (endpoint) => store.getPassword(TOKEN_SERVICE, account(endpoint)),
    save: async (endpoint, values) => {
      await store.setPassword(KEY_SERVICE, account(endpoint), values.key);
      if (values.token !== undefined) await store.setPassword(TOKEN_SERVICE, account(endpoint), values.token);
      else await store.deletePassword(TOKEN_SERVICE, account(endpoint)).catch(() => false);
    },
    clear: async (endpoint) => {
      await store.deletePassword(KEY_SERVICE, account(endpoint)).catch(() => false);
      await store.deletePassword(TOKEN_SERVICE, account(endpoint)).catch(() => false);
    },
  };
}

async function readState(): Promise<State> {
  const raw = await readFile(modelEndpointStatePath(), "utf8").catch(() => null);
  if (!raw) return { version: 1, endpoints: [] };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { version: 1, endpoints: [] }; }
  const record = value as { version?: unknown; endpoints?: unknown } | null;
  if (!record || record.version !== 1 || !Array.isArray(record.endpoints)) return { version: 1, endpoints: [] };
  const endpoints: ModelEndpoint[] = [];
  for (const entry of record.endpoints) {
    const row = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const port = Number(row.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (typeof row.name !== "string" || !row.name || typeof row.origin !== "string" || typeof row.keyId !== "string" || !row.keyId) continue;
    endpoints.push({
      name: row.name, port, origin: row.origin, keyId: row.keyId,
      prefix: typeof row.prefix === "string" ? row.prefix : null,
      expiresAt: typeof row.expiresAt === "string" ? row.expiresAt : null,
      localToken: row.localToken === true,
      createdAt: typeof row.createdAt === "string" ? row.createdAt : new Date(0).toISOString(),
    });
  }
  return { version: 1, endpoints };
}

async function writeState(state: State): Promise<void> {
  const path = modelEndpointStatePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700).catch(() => undefined);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
}
