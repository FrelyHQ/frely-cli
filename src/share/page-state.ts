import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseShareGrant, type ShareGrant } from "./frpc-config.js";

/**
 * A web-page share (`frely service share --type http --background`) that the owner approved and the background service keeps connected.
 * The session grant holds the frps token, so the file is private (0600) and a record is dropped as soon as its link has expired.
 * The port is local-only and always 127.0.0.1: nothing here lets a client choose another address.
 */
export interface PageShare {
  readonly port: number;
  readonly rewriteHost: boolean;
  readonly grant: ShareGrant;
}

interface State { version: 1; shares: PageShare[] }

export function pageShareStatePath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely", "page-shares.json");
}

export async function listPageShares(now: number = Date.now()): Promise<PageShare[]> {
  return (await readState()).shares.filter((share) => Date.parse(share.grant.expiresAt) > now);
}

export async function savePageShare(share: PageShare): Promise<void> {
  const state = await readState();
  const shares = state.shares.filter((candidate) => candidate.grant.id !== share.grant.id && Date.parse(candidate.grant.expiresAt) > Date.now());
  shares.push(share);
  await writeState({ version: 1, shares });
}

export async function removePageShare(sessionId: string): Promise<void> {
  const state = await readState();
  const shares = state.shares.filter((share) => share.grant.id !== sessionId);
  if (shares.length !== state.shares.length) await writeState({ version: 1, shares });
}

async function readState(): Promise<State> {
  const raw = await readFile(pageShareStatePath(), "utf8").catch(() => null);
  if (!raw) return { version: 1, shares: [] };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { version: 1, shares: [] }; }
  const record = value as { version?: unknown; shares?: unknown } | null;
  if (!record || record.version !== 1 || !Array.isArray(record.shares)) return { version: 1, shares: [] };
  const shares: PageShare[] = [];
  for (const entry of record.shares) {
    const row = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const port = Number(row.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    try { shares.push({ port, rewriteHost: row.rewriteHost === true, grant: parseShareGrant(row.grant) }); } catch { /* a damaged record is dropped */ }
  }
  return { version: 1, shares };
}

async function writeState(state: State): Promise<void> {
  const path = pageShareStatePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700).catch(() => undefined);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
}
