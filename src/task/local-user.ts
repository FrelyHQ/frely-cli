import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { getDefinition, taskHash, type TaskDefinition } from "./definition.js";
import { nextCronTime, parseCron } from "./cron.js";
import type { TaskRunRecord, TaskTrigger } from "./run-store.js";

/** The local approval covers both the program and when it is allowed to run. Pausing keeps the approval but forbids starts. */
export function localUserApprovalKey(definition: TaskDefinition): string | undefined {
  const schedule = definition.schedule;
  if (!definition.localUser || !schedule || definition.root || definition.runner !== "script" ||
      definition.launch || definition.keepAlive || definition.worktree || definition.network.length || Object.keys(definition.env).length ||
      definition.model !== undefined || definition.fallbackModels?.length || definition.hash !== taskHash(definition)) return undefined;
  return createHash("sha256").update(JSON.stringify([definition.name, definition.hash, schedule.cron, schedule.timezone, schedule.catchUp ?? "once"])).digest("hex");
}

export type LocalUserRequest = { scheduledFor?: string; input?: string; workspace?: string; credentials?: readonly string[]; sessionDir?: string; resume?: string; sites?: readonly string[] };

export function localUserRefusal(definition: TaskDefinition, trigger: TaskTrigger, request: LocalUserRequest): string | undefined {
  if (trigger !== "schedule" || request.input !== undefined || request.workspace !== undefined || request.credentials !== undefined ||
      request.sessionDir !== undefined || request.resume !== undefined || request.sites?.length) return "Local-user tasks can run only from their local cron schedule, without caller input.";
  const slot = Date.parse(request.scheduledFor ?? "");
  const schedule = definition.schedule;
  if (!Number.isFinite(slot) || !schedule?.enabled || slot <= Date.parse(schedule.since) ||
      nextCronTime(parseCron(schedule.cron), schedule.timezone, slot - 1) !== slot) return "No valid local-user cron slot.";
  const key = localUserApprovalKey(definition);
  if (key === undefined || key !== definition.localUserApproval) return `The current task and schedule need local approval: frely task local approve ${definition.name} --local-user`;
  return undefined;
}

/** Read back the definition and approval before executing. Never run command text from a queued snapshot. */
export async function localUserRun(record: TaskRunRecord): Promise<{ command: string; cwd: string; timeoutSec: number; env: NodeJS.ProcessEnv }> {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error("Local-user tasks never run as root.");
  const definition = await getDefinition(record.snapshot.name);
  if (!definition || !definition.localUser || definition.hash !== record.snapshot.hash) throw new Error("The local-user task definition changed.");
  const refusal = localUserRefusal(definition, record.trigger, { ...record.snapshot, ...(record.scheduledFor === undefined ? {} : { scheduledFor: record.scheduledFor }) });
  if (refusal) throw new Error(refusal);
  return {
    command: definition.command, cwd: definition.cwd, timeoutSec: definition.timeoutSec,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir(), TMPDIR: tmpdir(), LANG: "en_US.UTF-8" },
  };
}
