import { homedir } from "node:os";
import { CLOUD_SKILL_ID, CloudItemError, installCloudItem, PreflightNotReadyError, type CloudToolCaller } from "./cloud-item.js";
import { installsOfItem } from "./item-remove.js";
import { untouched, type InstallRecord } from "./registry.js";
import { readRequiredSkills, writeRequiredSkills, REASONS, type RequiredSkillRecord, type RequiredSkillState, type RequiredSyncResult } from "./required-state.js";

/**
 * Skills the account's Teams require on this computer (`skills.required`). A required Skill is installed, and kept at the version the Team
 * wants (the locked one, or the current one), by the same code `frely item install` and `frely item update <folder>` use. Rules:
 *  - a folder edited since install is never overwritten (`managed_item_modified`), the same as an update;
 *  - a Skill the person removed with `frely item remove` is dismissed: the sync does not put it back until they install it again by hand;
 *  - a Skill whose paid part needs a pass the account lacks is skipped, with the reason kept for `frely item status`;
 *  - a Skill whose declared requirements this computer does not meet (install preflight) is skipped the same way
 *    (`preflight_not_ready`); it installs once the user fixes what is missing and installs by hand;
 *  - a Skill the Team stops requiring stays installed; it only stops following the Team;
 *  - any failure of the call itself (offline, signed out) is silent: the sync never gets in the way of the command that triggered it.
 */
const NOT_SYNCED: RequiredSyncResult = Object.freeze({ synced: false, installed: [], updated: [], skipped: [] });

function parseItems(value: unknown): RequiredSkillRecord[] | null {
  if (value === null || typeof value !== "object" || !Array.isArray((value as { items?: unknown }).items)) return null;
  const records: RequiredSkillRecord[] = [];
  for (const raw of (value as { items: unknown[] }).items) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.skillId !== "string" || !CLOUD_SKILL_ID.test(item.skillId) || typeof item.installName !== "string" || typeof item.version !== "number") continue;
    records.push({
      skillId: item.skillId, installName: item.installName, displayName: typeof item.displayName === "string" ? item.displayName : item.installName,
      version: item.version, pinned: item.pinned === true, needsPass: item.needsPass === true,
      teams: Array.isArray(item.teams) ? item.teams.flatMap((team) => team !== null && typeof team === "object" && typeof (team as { name?: unknown }).name === "string" ? [(team as { name: string }).name] : []) : [],
    });
  }
  return records;
}

let running = false;

/** One pass. `call` must be read-only and non-interactive: the background service passes the login's reader, so nothing here can ask for an approval. */
export async function syncRequiredSkills(input: { readonly call: CloudToolCaller; readonly home?: string; readonly env?: NodeJS.ProcessEnv }): Promise<RequiredSyncResult> {
  if (running) return NOT_SYNCED;
  running = true;
  try {
    const home = input.home ?? homedir();
    const items = parseItems(await input.call("skills.required", {}).catch(() => null));
    if (items === null) return NOT_SYNCED;
    const previous = await readRequiredSkills(home);
    // A dismissal belongs to a requirement: once the Teams stop requiring the Skill it is forgotten.
    const dismissed = previous.dismissed.filter((id) => items.some((item) => item.skillId === id));
    const state: Record<string, RequiredSkillState> = {};
    const installed: string[] = [];
    const updated: string[] = [];
    const skipped: Array<{ name: string; reason: RequiredSkillState }> = [];
    for (const item of items) {
      const outcome = await syncOne(item, dismissed.includes(item.skillId), input.call, home, input.env);
      state[item.skillId] = outcome;
      if (outcome === "installed") installed.push(item.installName);
      else if (outcome === "updated") updated.push(item.installName);
      else if (outcome !== "current") skipped.push({ name: item.installName, reason: outcome });
    }
    await writeRequiredSkills({ version: 1, required: Object.fromEntries(items.map((item) => [item.skillId, item])), state, dismissed }, home).catch(() => undefined);
    return { synced: true, installed, updated, skipped };
  } finally { running = false; }
}

async function syncOne(item: RequiredSkillRecord, dismissed: boolean, call: CloudToolCaller, home: string, env: NodeJS.ProcessEnv | undefined): Promise<RequiredSkillState> {
  if (dismissed) return "dismissed";
  if (item.needsPass) return "needs_pass";
  const folders = (await installsOfItem(item.skillId, home)).filter((record) => record.kind === "skill");
  const pin = item.pinned ? { version: item.version } : {};
  try {
    if (folders.length === 0) {
      await installCloudItem({ name: item.installName, ...pin, call, home, ...(env ? { env } : {}) });
      return "installed";
    }
    let changed = false;
    let modified = false;
    for (const record of folders) {
      if (!isBehind(record, item)) continue;
      if (!await untouched(record)) { modified = true; continue; }
      await installCloudItem({ skillId: item.skillId, ...pin, call, target: record.path, home, ...(env ? { env } : {}) });
      changed = true;
    }
    return changed ? "updated" : modified ? "modified" : "current";
  } catch (error) {
    if (error instanceof PreflightNotReadyError) return "preflight_not_ready";
    if (error instanceof CloudItemError && error.code === "managed_item_modified") return "modified";
    return "failed";
  }
}

/** A pinned Skill follows its version both ways; an unpinned one only moves up. A folder of unknown version is refreshed. */
function isBehind(record: InstallRecord, item: RequiredSkillRecord): boolean {
  if (record.itemVersion === undefined) return true;
  return item.pinned ? record.itemVersion !== item.version : record.itemVersion < item.version;
}

/** One line per outcome worth telling a person at a terminal. */
export function requiredSyncNotice(result: RequiredSyncResult): string {
  const lines: string[] = [];
  if (result.installed.length > 0) lines.push(`Installed ${result.installed.length} Skill${result.installed.length === 1 ? "" : "s"} your Team requires: ${result.installed.join(", ")}.`);
  if (result.updated.length > 0) lines.push(`Updated ${result.updated.length} Skill${result.updated.length === 1 ? "" : "s"} your Team requires: ${result.updated.join(", ")}.`);
  for (const skip of result.skipped) lines.push(`${skip.name}: ${REASONS[skip.reason]}`);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n${result.installed.length + result.updated.length > 0 ? "Restart your agent so it rescans Skills.\n" : ""}`;
}

