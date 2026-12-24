import { VERSION } from "../version.js";
import { IS_STANDALONE } from "../cli-launch.js";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deviceStatePath, type DeviceBinding } from "./state.js";
import { diagnosticError } from "../runtime/diagnostics.js";
import { isDeviceTransportKind, type DeviceTransportKind } from "./transport.js";

export const HEARTBEAT_MAX_AGE_MS = 75_000;
export interface ConnectionStatus {
  version: 1;
  cliVersion?: string;
  autoRefresh?: boolean;
  entry?: string;
  startedAt?: string;
  pid: number;
  relayUrl: string;
  userId: string;
  deviceId: string;
  workspace?: string;
  authorizationId?: string | undefined;
  mcpEnabled: boolean;
  transport?: DeviceTransportKind | undefined;
  state: "connecting" | "connected" | "disconnected" | "stopped";
  updatedAt: string;
  connectedAt?: string | undefined;
  heartbeatAt?: string | undefined;
  lastError?: string;
}
export type ConnectionEvent =
  | { type: "upgrade_watch"; enabled: boolean }
  | { type: "connecting"; authorizationId?: string | undefined; mcpEnabled: boolean; transport?: DeviceTransportKind }
  | { type: "connected" | "heartbeat" | "mcp_disabled" | "stopped" }
  | { type: "disconnected" | "authorization_unavailable"; error: unknown };

export function connectionStatusPath(): string {
  return join(dirname(deviceStatePath()), "relay-status-v1.json");
}

/** Observability must never interrupt tool execution or serialize credentials/errors verbatim. */
export function connectionReporter(binding: DeviceBinding, workspace?: string) {
  let current: ConnectionStatus = {
    version: 1, cliVersion: VERSION, entry: realpathSync(IS_STANDALONE ? process.execPath : process.argv[1]!), startedAt: new Date().toISOString(), pid: process.pid, relayUrl: binding.relayUrl, userId: binding.userId,
    deviceId: binding.deviceId, ...(workspace ? { workspace } : {}),
    mcpEnabled: false, state: "connecting", updatedAt: new Date().toISOString(),
  };
  let pending = Promise.resolve();
  const path = connectionStatusPath();
  const report = (event: ConnectionEvent) => {
    const now = new Date().toISOString();
    current = { ...current, updatedAt: now };
    if (event.type === "upgrade_watch") {
      current = { ...current, autoRefresh: event.enabled };
    } else if (event.type === "connecting") {
      current = {
        ...current,
        state: "connecting",
        mcpEnabled: event.mcpEnabled,
        authorizationId: event.authorizationId,
        transport: event.transport,
        heartbeatAt: undefined,
        connectedAt: undefined,
      };
    } else if (event.type === "connected") {
      current = { ...current, state: "connected", connectedAt: now };
    } else if (event.type === "heartbeat") {
      current = { ...current, heartbeatAt: now };
    } else if (event.type === "mcp_disabled") {
      current = { ...current, mcpEnabled: false };
    } else if (event.type === "disconnected" || event.type === "authorization_unavailable") {
      const error = diagnosticError(event.error);
      current = {
        ...current,
        ...(event.type === "disconnected" ? { state: "disconnected" as const } : {}),
        mcpEnabled: false,
        lastError: [error.code, error.message].filter(Boolean).join(": "),
      };
    } else {
      current = { ...current, state: "stopped", mcpEnabled: false };
    }
    const content = JSON.stringify(current) + "\n";
    const terminal = event.type === "stopped";
    pending = pending.then(async () => {
      // The status file is last-writer-wins across transports; a terminal stop must not
      // erase a fresher record owned by another process that is still running.
      if (terminal && await foreignTransportLive(path)) return;
      const temp = path + "." + process.pid + "." + randomUUID() + ".tmp";
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(temp, content, { flag: "wx", mode: 0o600 });
        await rename(temp, path);
      } finally { await rm(temp, { force: true }).catch(() => undefined); }
    }).catch(() => undefined);
  };
  return { report, flush: () => pending };
}

/** True when the record on disk belongs to a different, still-running transport process. */
async function foreignTransportLive(path: string): Promise<boolean> {
  const raw = await readFile(path, "utf8").catch(() => null);
  if (!raw) return false;
  try {
    const record = JSON.parse(raw) as ConnectionStatus;
    if (!Number.isSafeInteger(record?.pid) || record.pid === process.pid) return false;
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function readConnectionStatus(binding: DeviceBinding): Promise<ConnectionStatus | null> {
  const raw = await readFile(connectionStatusPath(), "utf8").catch(() => null);
  if (!raw) return null;
  let value: ConnectionStatus;
  try { value = JSON.parse(raw) as ConnectionStatus; } catch { return null; }
  if (!value || value.version !== 1 || value.relayUrl !== binding.relayUrl || value.userId !== binding.userId
    || value.deviceId !== binding.deviceId || !Number.isSafeInteger(value.pid) || value.pid <= 0
    || !["connecting", "connected", "disconnected", "stopped"].includes(value.state)
    || typeof value.mcpEnabled !== "boolean" || !Number.isFinite(Date.parse(value.updatedAt))
    || (value.heartbeatAt !== undefined && !Number.isFinite(Date.parse(value.heartbeatAt)))
    || (value.connectedAt !== undefined && !Number.isFinite(Date.parse(value.connectedAt)))
    || (value.workspace !== undefined && typeof value.workspace !== "string")
    || (value.transport !== undefined && !isDeviceTransportKind(value.transport))
    || (value.authorizationId !== undefined && !/^mca_[a-f0-9]{32}$/u.test(value.authorizationId))) return null;
  return {
    version: 1,
    ...(typeof value.autoRefresh === "boolean" ? { autoRefresh: value.autoRefresh } : {}),
    ...(typeof value.cliVersion === "string" ? { cliVersion: value.cliVersion.slice(0, 80) } : {}),
    ...(typeof value.entry === "string" ? { entry: value.entry } : {}),
    ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}),
    pid: value.pid,
    relayUrl: binding.relayUrl,
    userId: binding.userId,
    deviceId: binding.deviceId,
    state: value.state,
    mcpEnabled: value.mcpEnabled,
    updatedAt: value.updatedAt,
    ...(value.workspace ? { workspace: value.workspace } : {}),
    ...(value.transport ? { transport: value.transport } : {}),
    ...(value.authorizationId ? { authorizationId: value.authorizationId } : {}),
    ...(value.heartbeatAt ? { heartbeatAt: value.heartbeatAt } : {}),
    ...(value.connectedAt ? { connectedAt: value.connectedAt } : {}),
    ...(typeof value.lastError === "string" ? { lastError: value.lastError.slice(0, 240) } : {}),
  };
}
export type ConnectionHealth = "live" | "stale" | "connecting" | "disconnected" | "stopped";
export interface ClassifiedConnection { health: ConnectionHealth; heartbeatAgeMs?: number; }

/**
 * One verdict for every caller (doctor, link on): a record that claims "connected" without a
 * recent relay pong, or a "connecting" record older than the heartbeat window, is stale — the
 * process may be alive, but nothing proves the relay still sees this device. Never report it
 * as connected.
 */
export function classifyConnection(status: ConnectionStatus, now = Date.now()): ClassifiedConnection {
  const heartbeatAgeMs = status.heartbeatAt ? now - Date.parse(status.heartbeatAt) : undefined;
  const age = heartbeatAgeMs !== undefined && Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs >= 0 ? { heartbeatAgeMs } : {};
  if (connectionIsLive(status, now)) return { health: "live", ...age };
  if (status.state === "connected") return { health: "stale", ...age };
  if (status.state === "connecting") {
    const connectingAgeMs = now - Date.parse(status.updatedAt);
    return { health: Number.isFinite(connectingAgeMs) && connectingAgeMs > HEARTBEAT_MAX_AGE_MS ? "stale" : "connecting", ...age };
  }
  return { health: status.state, ...age };
}

export function connectionIsLive(status: ConnectionStatus, now = Date.now()): boolean {
  if (status.state !== "connected" || !status.heartbeatAt) return false;
  const age = now - Date.parse(status.heartbeatAt);
  if (!Number.isFinite(age) || age < 0 || age > HEARTBEAT_MAX_AGE_MS) return false;
  try { process.kill(status.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
