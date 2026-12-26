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
 * The externally installed open-computer-use copy the owner explicitly
 * pinned with `frely link computer runtime use external`, recorded only
 * after signature/version verification. Without a pin, Frely discovers and
 * verifies a user-installed copy on each use; there is no managed runtime
 * to fall back to. A choice file written by an older CLI with
 * `source: "managed"` reads as no pin.
 */
export interface OcuRuntimeChoice {
  source: "external";
  /** Absolute path of the verified binary. */
  binary: string;
  /** macOS: the .app bundle that owns TCC permissions. */
  appPath?: string;
  version?: string;
  bundleId?: string;
  teamId?: string;
  optedAt?: string;
}

export const runtimeChoicePath = (): string => join(computerDir(), "runtime-choice.json");

export function readRuntimeChoiceSync(path: string = runtimeChoicePath()): OcuRuntimeChoice | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value !== "object" || !value) return null;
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
  } catch { /* missing or unreadable choice means discover, never a managed fallback */ }
  return null;
}

/** Legacy receipt proving an older Frely installed ~/Applications/Open Computer Use.app. */
export const ocuApplicationsReceiptPath = (): string => join(computerDir(), "applications-ocu.json");
