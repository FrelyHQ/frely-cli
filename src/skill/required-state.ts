import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface RequiredSkillRecord {
  readonly skillId: string;
  readonly installName: string;
  readonly displayName: string;
  readonly version: number;
  readonly pinned: boolean;
  readonly teams: readonly string[];
  readonly needsPass: boolean;
}
export type RequiredSkillState = "installed" | "updated" | "current" | "needs_pass" | "dismissed" | "modified" | "failed" | "preflight_not_ready";
export interface RequiredSkillsFile {
  readonly version: 1;
  /** What the Teams required at the last successful sync, by item id. */
  readonly required: Readonly<Record<string, RequiredSkillRecord>>;
  /** The outcome for each at that sync. */
  readonly state: Readonly<Record<string, RequiredSkillState>>;
  /** Item ids the person removed by hand while they were required. */
  readonly dismissed: readonly string[];
}
export interface RequiredSyncResult {
  /** False when the call failed or nothing could be read: no state was changed. */
  readonly synced: boolean;
  readonly installed: readonly string[];
  readonly updated: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: RequiredSkillState }>;
}

const EMPTY: RequiredSkillsFile = Object.freeze({ version: 1, required: {}, state: {}, dismissed: [] });

export function requiredSkillsPath(home = homedir()): string { return join(home, ".config", "frely", "required-skills.json"); }

export async function readRequiredSkills(home = homedir()): Promise<RequiredSkillsFile> {
  const text = await readFile(requiredSkillsPath(home), "utf8").catch(() => null);
  if (text === null) return EMPTY;
  try {
    const value = JSON.parse(text) as Partial<RequiredSkillsFile> | null;
    if (value === null || typeof value !== "object" || value.version !== 1 || typeof value.required !== "object" || value.required === null) return EMPTY;
    return {
      version: 1, required: value.required, state: value.state && typeof value.state === "object" ? value.state : {},
      dismissed: Array.isArray(value.dismissed) ? value.dismissed.filter((id): id is string => typeof id === "string") : [],
    };
  } catch { return EMPTY; }
}

export async function writeRequiredSkills(file: RequiredSkillsFile, home: string): Promise<void> {
  const path = requiredSkillsPath(home);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path).catch(async (error: unknown) => { await unlink(temporary).catch(() => undefined); throw error; });
}

/** The person removed these items by hand: when the Teams still require one, the sync leaves it off until it is installed again. */
export async function dismissRequiredItems(itemIds: readonly string[], home = homedir()): Promise<void> {
  const file = await readRequiredSkills(home);
  const add = itemIds.filter((id) => file.required[id] !== undefined && !file.dismissed.includes(id));
  if (add.length === 0) return;
  await writeRequiredSkills({ ...file, dismissed: [...file.dismissed, ...add], state: { ...file.state, ...Object.fromEntries(add.map((id) => [id, "dismissed" as const])) } }, home);
}

/** An install by hand ends a dismissal. */
export async function undismissRequiredItem(itemId: string, home = homedir()): Promise<void> {
  const file = await readRequiredSkills(home);
  if (!file.dismissed.includes(itemId)) return;
  const { [itemId]: _gone, ...state } = file.state;
  await writeRequiredSkills({ ...file, dismissed: file.dismissed.filter((id) => id !== itemId), state }, home);
}


export const REASONS: Readonly<Record<RequiredSkillState, string>> = Object.freeze({
  installed: "installed", updated: "updated", current: "up to date",
  needs_pass: "required by your Team, but its paid part needs a pass you do not have, so it was not installed.",
  dismissed: "required by your Team, but you removed it; run frely item install to bring it back.",
  modified: "required by your Team, but the folder was edited, so it was left as it is.",
  failed: "required by your Team, but it could not be installed this time; it will be tried again.",
  preflight_not_ready: "required by your Team, but this computer is missing something the Skill declares it needs (or cannot run it), so it was not installed. See what is missing with frely item recheck <username/name>, fix it, then install by hand once.",
});

/** What `frely item status` adds for an item the Teams require, or null. `target` is the name the person typed, or an item id of an installed folder. */
export async function requiredStatusOf(target: string, itemIds: readonly string[], home = homedir()): Promise<{ readonly teams: readonly string[]; readonly version: number; readonly pinned: boolean; readonly state: RequiredSkillState; readonly reason: string } | null> {
  const file = await readRequiredSkills(home);
  const found = Object.values(file.required).find((item) => itemIds.includes(item.skillId) || item.installName.toLowerCase() === target.toLowerCase());
  if (found === undefined) return null;
  const state = REASONS[file.state[found.skillId] as RequiredSkillState] === undefined ? "current" : file.state[found.skillId]!;
  return { teams: found.teams, version: found.version, pinned: found.pinned, state, reason: REASONS[state] };
}
