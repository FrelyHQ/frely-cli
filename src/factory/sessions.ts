import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

/** A buyer session, kept across restarts (replaces the in-memory A2A entries, E4). */
export interface FactorySession {
  readonly contextId: string;
  readonly factory: string;
  /** Irreversible buyer mark sent by the gateway; never an account id. */
  readonly buyer: string;
  readonly copyDir: string;
  /** The agent's own session id, so the next turn resumes it. */
  readonly agentSessionId?: string;
  readonly turns: number;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
  readonly delivered: boolean;
}

export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;

const fileOf = (dir: string): string => join(dir, "factory-sessions.json");

export async function listSessions(dir: string): Promise<FactorySession[]> {
  const raw = await readFile(fileOf(dir), "utf8").catch(() => undefined);
  if (raw === undefined) return [];
  try { const value = JSON.parse(raw) as unknown; return Array.isArray(value) ? (value as FactorySession[]) : []; } catch { return []; }
}

async function write(dir: string, sessions: readonly FactorySession[]): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${fileOf(dir)}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(sessions, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, fileOf(dir));
  await chmod(fileOf(dir), 0o600).catch(() => undefined);
}

export async function saveSession(dir: string, session: FactorySession): Promise<void> {
  await write(dir, [...(await listSessions(dir)).filter((item) => item.contextId !== session.contextId), session]);
}

export async function removeSession(dir: string, contextId: string): Promise<void> {
  await write(dir, (await listSessions(dir)).filter((item) => item.contextId !== contextId));
}

export const newSession = (input: { contextId: string; factory: string; buyer: string; copyDir: string }, now = Date.now()): FactorySession => ({
  ...input, turns: 0, delivered: false, createdAt: new Date(now).toISOString(), lastUsedAt: new Date(now).toISOString(), expiresAt: new Date(now + SESSION_IDLE_MS).toISOString(),
});

/** After a turn: one more turn, idle timer restarted, agent session id kept. */
export const touchSession = (session: FactorySession, update: { agentSessionId?: string; delivered?: boolean }, now = Date.now()): FactorySession => ({
  ...session, turns: session.turns + 1, lastUsedAt: new Date(now).toISOString(), expiresAt: new Date(now + SESSION_IDLE_MS).toISOString(),
  ...(update.agentSessionId === undefined ? {} : { agentSessionId: update.agentSessionId }), delivered: session.delivered || update.delivered === true,
});

export const isExpired = (session: FactorySession, now = Date.now()): boolean => Date.parse(session.expiresAt) <= now;

/** The same buyer under the same agent always gets the same mark; it cannot be turned back into an account. */
export const buyerMark = (accountId: string, agentId: string, salt: string): string => createHash("sha256").update(`${salt}\0${agentId}\0${accountId}`).digest("hex").slice(0, 24);
