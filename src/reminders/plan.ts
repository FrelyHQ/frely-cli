// The rules of the Apple Reminders link, as pure functions: which tasks appear in the "Frely" list and what one sync pass does.
// No I/O here. The link is one-way for content (task -> reminder). The only thing that flows back is a tick: a reminder ticked off
// completes a task that has no steps; for a task with steps the tick is only a confirmation, so a stray tap on a phone cannot
// start or finish work on a computer.

export const REMINDER_LIST = "Frely";
const MARKER = /frely:todo:([A-Za-z0-9_-]{1,64})/u;

export interface TaskFacts {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly steps: number;
  /** The next time a date or schedule condition fires; null when the task has none. */
  readonly nextFireAt: string | null;
}

export interface ReminderFacts {
  readonly externalId: string;
  readonly title: string;
  readonly isCompleted: boolean;
  readonly dueDate: string | null;
  readonly notes: string | null;
}

export type SyncAction =
  | { readonly type: "add"; readonly taskId: string; readonly title: string; readonly due: string | null; readonly notes: string }
  | { readonly type: "retitle"; readonly reminderId: string; readonly title: string }
  | { readonly type: "replace"; readonly reminderId: string; readonly taskId: string; readonly title: string; readonly due: string | null; readonly notes: string }
  | { readonly type: "complete"; readonly reminderId: string }
  | { readonly type: "uncomplete"; readonly reminderId: string }
  | { readonly type: "delete"; readonly reminderId: string }
  | { readonly type: "finish_task"; readonly taskId: string }
  | { readonly type: "confirmed"; readonly taskId: string };

export const reminderNotes = (taskId: string, origin = "https://frely.cloud"): string => `${origin}/user/tasks\nfrely:todo:${taskId}`;
export const taskIdOf = (reminder: Pick<ReminderFacts, "notes">): string | null => MARKER.exec(reminder.notes ?? "")?.[1] ?? null;

/** Only a task that has a date or schedule, or is in progress, is worth a reminder; the list stays short. */
export function wantsReminder(task: TaskFacts): boolean {
  return (task.status === "open" || task.status === "in_progress") && (task.nextFireAt !== null || task.status === "in_progress");
}

const sameMinute = (a: string | null, b: string | null): boolean => (a === null || b === null ? a === b : Math.floor(Date.parse(a) / 60_000) === Math.floor(Date.parse(b) / 60_000));

/** One sync pass: what to do so the list matches the tasks. `reminders` holds every item of the list, completed ones too. */
export function planSync(tasks: readonly TaskFacts[], reminders: readonly ReminderFacts[]): SyncAction[] {
  const actions: SyncAction[] = [];
  const byTask = new Map(tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  for (const reminder of reminders) {
    const taskId = taskIdOf(reminder);
    if (taskId === null) continue; // the owner's own reminder in the list: never touched
    const task = byTask.get(taskId);
    if (seen.has(taskId)) { actions.push({ type: "delete", reminderId: reminder.externalId }); continue; } // a duplicate left by an interrupted sync
    seen.add(taskId);
    if (reminder.isCompleted) {
      if (task && (task.status === "open" || task.status === "in_progress")) {
        if (task.steps === 0) actions.push({ type: "finish_task", taskId });
        else { actions.push({ type: "confirmed", taskId }, { type: "uncomplete", reminderId: reminder.externalId }); }
      }
      continue;
    }
    if (!task || !wantsReminder(task)) {
      actions.push({ type: !task || task.status === "done" ? "complete" : "delete", reminderId: reminder.externalId });
      continue;
    }
    if (!sameMinute(reminder.dueDate, task.nextFireAt)) actions.push({ type: "replace", reminderId: reminder.externalId, taskId, title: task.title, due: task.nextFireAt, notes: reminderNotes(taskId) });
    else if (reminder.title !== task.title) actions.push({ type: "retitle", reminderId: reminder.externalId, title: task.title });
  }
  for (const task of tasks) {
    if (!seen.has(task.id) && wantsReminder(task)) actions.push({ type: "add", taskId: task.id, title: task.title, due: task.nextFireAt, notes: reminderNotes(task.id) });
  }
  return actions;
}

/** The next time one of a task's conditions fires: the earliest check time of an unfired date or schedule. */
export function nextFireOf(conditions: ReadonlyArray<{ type?: string; fired?: boolean; nextCheckAt?: string | null }>): string | null {
  const times = conditions.filter((c) => (c.type === "after" || c.type === "cron") && c.nextCheckAt && !(c.type === "after" && c.fired)).map((c) => c.nextCheckAt!).sort();
  return times[0] ?? null;
}
