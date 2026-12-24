import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function computerDir(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely", "computer");
}

const auditPath = () => join(computerDir(), "audit.jsonl");

export interface ComputerAuditEntry { ts: string; tool: string; app?: string; ok: boolean; ms: number; reason?: string }

/** Metadata only: never the screenshot, the typed text or any tool output. Failures here never affect the call. */
export async function appendComputerAudit(entry: ComputerAuditEntry): Promise<void> {
  try {
    const path = auditPath();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await appendFile(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch { /* best effort */ }
}

/**
 * Which open-computer-use runtime Frely runs: the pinned managed download (default) or a copy the
 * user installed themselves and explicitly opted into with `frely link computer runtime use external`.
 * The choice is recorded only after signature/version verification; detection alone never selects it.
 */
export interface OcuRuntimeChoice {
  source: "managed" | "external";
  /** External only: absolute path of the verified binary. */
  binary?: string;
  /** External on macOS: the .app bundle that owns TCC permissions. */
  appPath?: string;
  version?: string;
  bundleId?: string;
  teamId?: string;
  optedAt?: string;
}

export const runtimeChoicePath = (): string => join(computerDir(), "runtime-choice.json");

export function readRuntimeChoiceSync(path: string = runtimeChoicePath()): OcuRuntimeChoice {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value !== "object" || !value) return { source: "managed" };
    const row = value as Partial<OcuRuntimeChoice>;
    if (row.source === "external" && typeof row.binary === "string" && row.binary.startsWith("/")) {
      return {
        source: "external", binary: row.binary,
        ...(typeof row.appPath === "string" ? { appPath: row.appPath } : {}),
        ...(typeof row.version === "string" ? { version: row.version } : {}),
        ...(typeof row.bundleId === "string" ? { bundleId: row.bundleId } : {}),
        ...(typeof row.teamId === "string" ? { teamId: row.teamId } : {}),
        ...(typeof row.optedAt === "string" ? { optedAt: row.optedAt } : {}),
      };
    }
  } catch { /* missing or unreadable choice means the managed runtime */ }
  return { source: "managed" };
}

/** Receipt proving Frely installed ~/Applications/Open Computer Use.app (see applications.ts). */
export const ocuApplicationsReceiptPath = (): string => join(computerDir(), "applications-ocu.json");
