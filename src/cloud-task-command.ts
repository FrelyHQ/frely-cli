// `frely task`: read and write the signed-in account's cloud tasks (a goal and a plan of steps) through the Frely task.* tools.
// The cloud is the only copy: the CLI needs a connection (it is online-by-default), and archived is the only delete.

import { readFile } from "node:fs/promises";
import { AGENT_IDS } from "./agents/registry.js";

type Call = (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface CloudTaskCommandIo {
  out: (text: string) => void;
  call: Call;
}

export const TASK_STATUSES = ["open", "in_progress", "done", "cancelled", "archived"] as const;
export const TASK_STEP_STATUSES = ["pending", "succeeded", "failed", "skipped", "cancelled"] as const;

const USAGE = "Usage: frely task list|show|add|update|archive|plan|step|condition|schedule. Run frely help --agent --json task for flags.";

interface Parsed { positional: string[]; flags: Map<string, string[]>; json: boolean }

/** `--flag value` pairs and bare words; a flag may repeat (`--step a --step b`). `--json` takes no value. */
export function parseCloudTaskArgs(args: readonly string[], valueFlags: readonly string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") { json = true; continue; }
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (!valueFlags.includes(arg)) throw new Error(`Unknown option ${arg}. ${USAGE}`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
    flags.set(arg, [...(flags.get(arg) ?? []), value]);
  }
  return { positional, flags, json };
}

const one = (parsed: Parsed, flag: string): string | undefined => parsed.flags.get(flag)?.at(-1);
const steps = (parsed: Parsed): Array<{ instruction: string; deviceId?: string }> => {
  const devices = parsed.flags.get("--device") ?? [];
  return (parsed.flags.get("--step") ?? []).map((instruction, index) => ({ instruction, ...(devices[index] ? { deviceId: devices[index]! } : {}) }));
};

function oneOf<T extends string>(list: readonly T[], value: string, flag: string): T {
  if (!(list as readonly string[]).includes(value)) throw new Error(`${flag} must be one of ${list.join(", ")}.`);
  return value as T;
}

type Task = { id?: string; title?: string; status?: string; description?: string; tags?: string[]; steps?: { total?: number; succeeded?: number } };
type Step = { id?: string; seq?: number; status?: string; instruction?: string; deviceId?: string | null; resultSummary?: string | null };

function line(task: Task): string {
  const progress = task.steps && task.steps.total ? `  ${task.steps.succeeded ?? 0}/${task.steps.total}` : "";
  const tags = task.tags?.length ? `  ${task.tags.map((tag) => `#${tag}`).join(" ")}` : "";
  return `${task.id}  ${(task.status ?? "").padEnd(11)} ${task.title}${progress}${tags}\n`;
}

function stepLine(step: Step): string {
  return `  ${step.seq}. [${step.status}] ${step.instruction}${step.deviceId ? `  (device ${step.deviceId})` : ""}  ${step.id}\n${step.resultSummary ? `     ${step.resultSummary.split("\n")[0]}\n` : ""}`;
}

/** Runs one `frely task` command; returns the exit code. */
export async function runCloudTaskCommand(args: readonly string[], io: CloudTaskCommandIo): Promise<number> {
  const action = args[0];
  const rest = args.slice(1);
  const emit = (value: unknown, json: boolean, text: () => string) => io.out(json ? `${JSON.stringify(value)}\n` : text());

  if (action === "list") {
    const parsed = parseCloudTaskArgs(rest, ["--status", "--q", "--sort", "--direction", "--page", "--page-size"]);
    const input: Record<string, unknown> = {};
    const status = one(parsed, "--status");
    if (status) input.status = [oneOf(TASK_STATUSES, status, "--status")];
    if (one(parsed, "--q")) input.q = one(parsed, "--q");
    if (one(parsed, "--sort")) input.sort = oneOf(["title", "status", "updated_at"] as const, one(parsed, "--sort")!, "--sort");
    if (one(parsed, "--direction")) input.direction = oneOf(["asc", "desc"] as const, one(parsed, "--direction")!, "--direction");
    if (one(parsed, "--page")) input.page = Number(one(parsed, "--page"));
    if (one(parsed, "--page-size")) input.pageSize = Number(one(parsed, "--page-size"));
    const result = await io.call("task.list", input) as { items?: Task[]; total?: number; page?: number; totalPages?: number };
    emit(result, parsed.json, () => (result.items?.length ? result.items.map(line).join("") + (result.totalPages && result.totalPages > 1 ? `Page ${result.page}/${result.totalPages} (${result.total} tasks); use --page.\n` : "") : "No tasks.\n"));
    return 0;
  }
  if (action === "show") {
    const parsed = parseCloudTaskArgs(rest, []);
    const taskId = parsed.positional[0];
    if (!taskId) throw new Error("Usage: frely task show <taskId> [--json]");
    const result = await io.call("task.read", { todoId: taskId }) as { todo?: Task; steps?: Step[] };
    emit(result, parsed.json, () => `${line(result.todo ?? {})}${result.todo?.description ? `${result.todo.description}\n` : ""}${(result.steps ?? []).map(stepLine).join("") || "  (no steps)\n"}`);
    return 0;
  }
  if (action === "add") {
    const parsed = parseCloudTaskArgs(rest, ["--description", "--step", "--device", "--tag"]);
    const title = parsed.positional.join(" ").trim();
    if (!title) throw new Error("Usage: frely task add <title> [--description <text>] [--step <instruction> [--device <id>]]... [--tag <tag>]... [--json]");
    const result = await io.call("task.create", { title, ...(one(parsed, "--description") ? { description: one(parsed, "--description") } : {}), ...(parsed.flags.has("--step") ? { steps: steps(parsed) } : {}), ...(parsed.flags.has("--tag") ? { tags: parsed.flags.get("--tag") } : {}) }) as { todo?: Task };
    emit(result, parsed.json, () => `Created ${result.todo?.id}\n`);
    return 0;
  }
  if (action === "update" || action === "archive") {
    const parsed = parseCloudTaskArgs(rest, ["--title", "--description", "--status", "--tag"]);
    const taskId = parsed.positional[0];
    if (!taskId) throw new Error(action === "archive" ? "Usage: frely task archive <taskId>" : "Usage: frely task update <taskId> [--title <t>] [--description <t>] [--status open|in_progress|done|cancelled|archived] [--tag <tag>]...");
    const input: Record<string, unknown> = { todoId: taskId };
    if (action === "archive") { const archived = await io.call("task.delete", { todoId: taskId }) as { todo?: Task }; emit(archived, parsed.json, () => `Deleted ${archived.todo?.id}\n`); return 0; }
    else {
      if (one(parsed, "--title") !== undefined) input.title = one(parsed, "--title");
      if (one(parsed, "--description") !== undefined) input.description = one(parsed, "--description");
      if (one(parsed, "--executor") !== undefined) input.executor = oneOf(AGENT_IDS, one(parsed, "--executor")!, "--executor");
      if (one(parsed, "--status")) input.status = oneOf(TASK_STATUSES, one(parsed, "--status")!, "--status");
      if (parsed.flags.has("--tag")) input.tags = parsed.flags.get("--tag"); // the full set: repeat --tag; the relay replaces the task's tags with it
      if (Object.keys(input).length === 1) throw new Error("Nothing to update: pass --title, --description, --status or --tag.");
    }
    const result = await io.call("task.update", input) as { todo?: Task };
    emit(result, parsed.json, () => `Updated ${result.todo?.id} (${result.todo?.status})\n`);
    return 0;
  }
  if (action === "plan") {
    const parsed = parseCloudTaskArgs(rest, ["--step", "--device"]);
    const taskId = parsed.positional[0];
    if (!taskId) throw new Error("Usage: frely task plan <taskId> [--step <instruction> [--device <id>]]... [--json] (replaces the steps that have not started; no --step clears them)");
    const result = await io.call("task.update", { todoId: taskId, steps: steps(parsed) }) as { steps?: Step[] };
    emit(result, parsed.json, () => (result.steps ?? []).map(stepLine).join("") || "  (no steps)\n");
    return 0;
  }
  if (action === "step") {
    const sub = rest[0];
    if (sub === "add") {
      const parsed = parseCloudTaskArgs(rest.slice(1), ["--device", "--executor"]);
      const [taskId, ...words] = parsed.positional;
      const instruction = words.join(" ").trim();
      if (!taskId || !instruction) throw new Error("Usage: frely task step add <taskId> <instruction> [--device <id>] [--json]");
      // task.update replaces the steps that have not started, so appending one means sending the pending ones again with the new one last.
      const current = await io.call("task.read", { todoId: taskId }) as { steps?: Array<{ status?: string; instruction?: string; deviceId?: string | null; executor?: string | null; scriptFiles?: string[] }> };
      const kept = (current.steps ?? []).filter((step) => step.status === "pending").map((step) => ({ instruction: step.instruction, ...(step.deviceId ? { deviceId: step.deviceId } : {}), ...(step.executor === "script" ? { script: true, files: step.scriptFiles ?? [] } : step.executor ? { executor: step.executor } : {}) }));
      const added = { instruction, ...(one(parsed, "--device") ? { deviceId: one(parsed, "--device") } : {}), ...(one(parsed, "--executor") ? { executor: oneOf(AGENT_IDS, one(parsed, "--executor")!, "--executor") } : {}) };
      const result = await io.call("task.update", { todoId: taskId, steps: [...kept, added] }) as { steps?: Step[] };
      emit(result, parsed.json, () => (result.steps ?? []).map(stepLine).join(""));
      return 0;
    }
    if (sub === "update") {
      const parsed = parseCloudTaskArgs(rest.slice(1), ["--instruction", "--device", "--executor", "--status", "--result"]);
      const [taskId, stepId] = parsed.positional;
      if (!taskId || !stepId) throw new Error("Usage: frely task step update <taskId> <stepId> [--instruction <t>] [--device <id>] [--executor <agent>] [--status pending|succeeded|failed|skipped|cancelled] [--result <text>] [--json]");
      const input: Record<string, unknown> = {};
      if (one(parsed, "--instruction") !== undefined) input.instruction = one(parsed, "--instruction");
      if (one(parsed, "--device") !== undefined) input.deviceId = one(parsed, "--device");
      if (one(parsed, "--status")) input.status = oneOf(TASK_STEP_STATUSES, one(parsed, "--status")!, "--status");
      if (one(parsed, "--result") !== undefined) input.resultSummary = one(parsed, "--result");
      if (Object.keys(input).length === 0) throw new Error("Nothing to update: pass --instruction, --device, --executor, --status or --result.");
      const result = await io.call("task.update", { todoId: taskId, steps: [{ id: stepId, ...input }] }) as { steps?: Step[] };
      emit(result, parsed.json, () => (result.steps ?? []).filter((step) => step.id === stepId).map(stepLine).join(""));
      return 0;
    }
    throw new Error("Usage: frely task step add|update");
  }
  if (action === "condition") {
    if (rest[0] !== "add") throw new Error("Usage: frely task condition add <taskId> --script <file> --device <id> --every <minutes> [--json]");
    const parsed = parseCloudTaskArgs(rest.slice(1), ["--script", "--device", "--every"]);
    const taskId = parsed.positional[0];
    const file = one(parsed, "--script"), deviceId = one(parsed, "--device"), every = Number(one(parsed, "--every"));
    if (!taskId || !file || !deviceId || !Number.isInteger(every)) throw new Error("Usage: frely task condition add <taskId> --script <file> --device <id> --every <minutes> [--json] (the script runs on that device in the sandbox, with no network and no credentials; exit code 0 means met)");
    const result = await io.call("task.update", { todoId: taskId, condition: { deviceId, script: await readFile(file, "utf8"), intervalMinutes: every } }) as { conditions?: Array<{ id?: string; type?: string }> };
    emit(result, parsed.json, () => `Set the script condition ${result.conditions?.find((item) => item.type === "script")?.id ?? ""}. Approve device access for this task on the web so the script's hash is signed; an edited script needs that approval again.\n`);
    return 0;
  }
  if (action === "schedule") {
    const parsed = parseCloudTaskArgs(rest, ["--cron", "--tz", "--until"]);
    const taskId = parsed.positional[0];
    const cron = one(parsed, "--cron"), timezone = one(parsed, "--tz");
    if (!taskId || !cron || !timezone) throw new Error("Usage: frely task schedule <taskId> --cron \"<m h dom mon dow>\" --tz <zone> [--until <iso>] [--json] (recurring, as often as every minute; the plan restarts on each fire; the owner approves device access on the web)");
    const result = await io.call("task.update", { todoId: taskId, schedule: { cron, timezone, ...(one(parsed, "--until") ? { until: one(parsed, "--until") } : {}) } }) as { conditions?: Array<{ id?: string; type?: string; nextCheckAt?: string | null }> };
    emit(result, parsed.json, () => { const cond = result.conditions?.find((item) => item.type === "cron"); return `Scheduled ${taskId} (condition ${cond?.id}${cond?.nextCheckAt ? `, next ${cond.nextCheckAt}` : ""}).\n`; });
    return 0;
  }
  io.out(`${USAGE}\n`);
  return action === undefined ? 0 : 1;
}
