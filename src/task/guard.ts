import { spawn } from "node:child_process";
import { statfs } from "node:fs/promises";

/** Limits for one turn (方案 §8.4). Exceeding any of them stops the turn; the buyer is told why and nothing is charged. */
export interface TurnLimits {
  readonly turnSeconds: number;
  readonly memoryBytes?: number;
  readonly instanceDiskBytes: number;
  /** Stop new sessions (and end this turn) when the disk has less than this free. */
  readonly freeFloorBytes: number;
}

export interface TurnSample { readonly elapsedSeconds: number; readonly memoryBytes?: number; readonly instanceBytes: number; readonly diskFreeBytes: number }

export type Verdict = { ok: true } | { ok: false; reason: "time" | "memory" | "instance-disk" | "disk-free"; message: string };

export function evaluate(sample: TurnSample, limits: TurnLimits): Verdict {
  if (sample.elapsedSeconds > limits.turnSeconds) return { ok: false, reason: "time", message: `The round took longer than the ${Math.round(limits.turnSeconds / 60)} minutes this agent allows.` };
  if (limits.memoryBytes !== undefined && sample.memoryBytes !== undefined && sample.memoryBytes > limits.memoryBytes) return { ok: false, reason: "memory", message: "The round used more memory than this agent allows." };
  if (sample.instanceBytes > limits.instanceDiskBytes) return { ok: false, reason: "instance-disk", message: "The round wrote more files than this agent allows." };
  if (sample.diskFreeBytes < limits.freeFloorBytes) return { ok: false, reason: "disk-free", message: "The provider\'s computer is short of disk space right now." };
  return { ok: true };
}

export async function diskFree(path: string): Promise<number> { const fs = await statfs(path); return fs.bavail * fs.bsize; }

/**
 * Keeps the computer awake while a turn runs (macOS `caffeinate -i -w <pid>`; Linux `systemd-inhibit` when present; Windows is not handled yet).
 * Returns a function that lets it sleep again. Never throws.
 */
export function preventSleep(pid: number = process.pid, platform: NodeJS.Platform = process.platform): () => void {
  try {
    const child = platform === "darwin" ? spawn("caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" })
      : platform === "linux" ? spawn("systemd-inhibit", ["--what=idle:sleep", "--why=Frely agent turn", "sleep", "infinity"], { stdio: "ignore" }) : undefined;
    child?.on("error", () => undefined);
    child?.unref();
    return () => { try { child?.kill(); } catch { /* already gone */ } };
  } catch { return () => undefined; }
}

/** Login failures: the agent could not sign in or was refused. Three in a row pause the shared task (the owner must look). */
export const LOGIN_FAILURE_LIMIT = 3;
const LOGIN_TEXT = /not logged in|please (log ?in|run .*login)|login required|invalid (api )?key|incorrect api key|unauthori[sz]ed|\b401\b|authentication (failed|error)|credit balance is too low|usage limit reached/iu;
export const looksLikeLoginFailure = (text: string, code?: string): boolean => code === "auth_required" || LOGIN_TEXT.test(text);

export class LoginWatch {
  private failures = 0;
  /** Returns true when the shared task should pause. */
  record(failedForLogin: boolean): boolean { this.failures = failedForLogin ? this.failures + 1 : 0; return this.failures >= LOGIN_FAILURE_LIMIT; }
  get count(): number { return this.failures; }
}
