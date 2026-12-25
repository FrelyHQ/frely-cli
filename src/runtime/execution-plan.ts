import { CommandFailedError } from "./process-tree.js";

/**
 * An execution plan: several shell commands run one after the other in a single call, each with its own timeout and output limit, and a
 * result per step. A ten-command survey of a machine is one round trip instead of ten, and a failure is pinned to its step instead of
 * being found by reading one merged output.
 */

export const PLAN_MAX_STEPS = 20;
export const PLAN_DEFAULT_BUDGET_MS = 120_000;
const STEP_TIMEOUT = { default: 30_000, min: 100, max: 120_000 };
const STEP_OUTPUT = { default: 65_536, min: 1024, max: 1_048_576 };
const MAX_COMMAND_CHARS = 32_768;
const MAX_NAME_CHARS = 80;
/** Below this much budget left, a step is not started: it would be cut off before it could do anything. */
const MIN_STEP_BUDGET_MS = 100;

export interface PlanStep {
  command: string;
  name?: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

export type PlanOnFailure = "stop" | "continue";
export type PlanStepStatus = "ok" | "failed" | "timed_out" | "cancelled" | "skipped";

export interface PlanStepResult {
  index: number;
  name?: string;
  command: string;
  status: PlanStepStatus;
  /** The exit status of a command that ran to its end; absent when it timed out, was cancelled or never started. */
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  /** True when stdout or stderr was cut to the step's maxOutputBytes. */
  truncated?: boolean;
  durationMs: number;
  /** Why a step failed without an exit status, or why it was skipped. */
  reason?: string;
}

export interface PlanResult {
  ok: boolean;
  onFailure: PlanOnFailure;
  /** Steps that were started. */
  ran: number;
  /** The first step that did not finish ok. */
  failedAt?: number;
  durationMs: number;
  steps: PlanStepResult[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function boundedInt(value: unknown, label: string, range: { default: number; min: number; max: number }): number {
  if (value === undefined) return range.default;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < range.min || value > range.max) throw new Error(`${label} must be an integer between ${range.min} and ${range.max}.`);
  return value;
}

/** Checks the `steps` argument and fills in each step's defaults. */
export function parsePlanSteps(value: unknown): PlanStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > PLAN_MAX_STEPS) throw new Error(`steps must be an array of 1 to ${PLAN_MAX_STEPS} steps.`);
  return value.map((item, index) => {
    const label = `steps[${index}]`;
    if (!isRecord(item)) throw new Error(`${label} must be an object with a command.`);
    for (const key of Object.keys(item)) if (!["command", "name", "timeoutMs", "maxOutputBytes"].includes(key)) throw new Error(`${label} has an unknown property: ${key}.`);
    if (typeof item.command !== "string" || !item.command.trim()) throw new Error(`${label}.command must be a non-empty string.`);
    if (item.command.length > MAX_COMMAND_CHARS) throw new Error(`${label}.command is longer than ${MAX_COMMAND_CHARS} characters.`);
    if (item.name !== undefined && (typeof item.name !== "string" || item.name.length > MAX_NAME_CHARS)) throw new Error(`${label}.name must be a string of at most ${MAX_NAME_CHARS} characters.`);
    return {
      command: item.command,
      ...(item.name === undefined ? {} : { name: item.name as string }),
      timeoutMs: boundedInt(item.timeoutMs, `${label}.timeoutMs`, STEP_TIMEOUT),
      maxOutputBytes: boundedInt(item.maxOutputBytes, `${label}.maxOutputBytes`, STEP_OUTPUT),
    };
  });
}

export function parsePlanOnFailure(value: unknown): PlanOnFailure {
  if (value === undefined) return "stop";
  if (value !== "stop" && value !== "continue") throw new Error("onFailure must be stop or continue.");
  return value;
}

/** Keeps the start of `text` up to `maxBytes` of UTF-8, without leaving half a character at the cut. */
function clip(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, cut: false };
  return { text: Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/u, ""), cut: true };
}

export interface RunPlanOptions {
  onFailure: PlanOnFailure;
  /** Time for the whole plan; a step never gets more than what is left. */
  budgetMs: number;
  signal: AbortSignal;
  /** Runs one command to its end with this timeout; rejects with a CommandFailedError for a non-zero exit. */
  runStep: (command: string, timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
}

export async function runPlan(steps: readonly PlanStep[], options: RunPlanOptions): Promise<PlanResult> {
  const startedAt = performance.now();
  const results: PlanStepResult[] = [];
  let failedAt: number | undefined;
  let skipReason: string | undefined;

  for (const [index, step] of steps.entries()) {
    const base = { index, ...(step.name === undefined ? {} : { name: step.name }), command: step.command };
    const skip = (reason: string): PlanStepResult => ({ ...base, status: "skipped", stdout: "", stderr: "", durationMs: 0, reason });
    if (skipReason) { results.push(skip(skipReason)); continue; }
    const left = options.budgetMs - (performance.now() - startedAt);
    // Only a step that was running when the call was cancelled is "cancelled"; the ones that never started are skipped.
    if (options.signal.aborted) { skipReason = "the call was cancelled"; results.push(skip(skipReason)); failedAt ??= index; continue; }
    if (left < MIN_STEP_BUDGET_MS) { skipReason = "the time for the whole plan ran out"; results.push(skip(skipReason)); continue; }

    const stepStarted = performance.now();
    let result: PlanStepResult;
    try {
      const output = await options.runStep(step.command, Math.min(step.timeoutMs, Math.floor(left)));
      result = { ...base, status: "ok", exitCode: 0, ...finish(output.stdout, output.stderr, step), durationMs: 0 };
    } catch (error) {
      if (error instanceof CommandFailedError) {
        result = { ...base, status: "failed", exitCode: error.exitCode, ...finish(error.stdout, error.stderr, step), durationMs: 0, reason: error.exitCode === null ? "the command ended without an exit status" : `exited with status ${error.exitCode}` };
      } else {
        const message = error instanceof Error ? error.message : String(error);
        const status: PlanStepStatus = options.signal.aborted ? "cancelled" : /timed out/iu.test(message) ? "timed_out" : "failed";
        result = { ...base, status, stdout: "", stderr: "", durationMs: 0, reason: message.split("\n")[0]!.slice(0, 300) };
      }
    }
    result.durationMs = Math.round(performance.now() - stepStarted);
    results.push(result);
    if (result.status !== "ok") {
      failedAt ??= index;
      if (options.onFailure === "stop") skipReason = `step ${index} did not finish ok`;
    }
  }

  return {
    ok: failedAt === undefined,
    onFailure: options.onFailure,
    ran: results.filter((step) => step.status !== "skipped").length,
    ...(failedAt === undefined ? {} : { failedAt }),
    durationMs: Math.round(performance.now() - startedAt),
    steps: results,
  };
}

function finish(stdout: string, stderr: string, step: PlanStep): { stdout: string; stderr: string; truncated?: true } {
  const out = clip(stdout, step.maxOutputBytes);
  const err = clip(stderr, step.maxOutputBytes);
  return { stdout: out.text, stderr: err.text, ...(out.cut || err.cut ? { truncated: true as const } : {}) };
}
