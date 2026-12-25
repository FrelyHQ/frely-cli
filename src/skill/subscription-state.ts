import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SkillCapabilityManifest } from "./manifest-expansion.js";

export type SkillSubscriptionChannel = "stable" | "beta";

/** One subscription as `skills.subscriptions.list` reports it. */
export interface SkillSubscriptionRecord {
  readonly skillId: string;
  readonly installName: string;
  readonly displayName: string;
  readonly channel: SkillSubscriptionChannel;
  /** The version the channel points at: stable = current, beta = newest existing. */
  readonly version: number;
  readonly available: boolean;
  readonly needsPass: boolean;
  readonly capabilityManifest: SkillCapabilityManifest;
  /** Version-buyout items: the public semver the channel points at, the lines this account owns, and a newer unowned line on offer. */
  readonly semver?: string;
  readonly ownedLines?: readonly string[];
  readonly upgrade?: { readonly line: string; readonly semver?: string; readonly upgradePriceUsd?: number; readonly buyUrl?: string };
}

export type SkillSubscriptionState =
  | "installed" | "updated" | "current" | "needs_pass" | "unavailable" | "modified" | "failed" | "pending_confirmation" | "preflight_not_ready" | "paused" | "version_not_owned";

/** What this device last did (or is waiting on) for one subscription. */
export interface SkillSubscriptionOutcome {
  readonly state: SkillSubscriptionState;
  /** The version on this device that the user has effectively accepted, and the manifest it declared. */
  readonly acceptedVersion?: number;
  readonly acceptedManifest?: SkillCapabilityManifest;
  /** A newer version waiting for the user, with why it was not installed automatically. */
  readonly pendingVersion?: number;
  readonly pendingNotices?: readonly string[];
  /** The exact pending version+manifest the user confirmed with `frely item subscriptions confirm`. */
  readonly confirmedVersion?: number;
  readonly confirmedManifest?: SkillCapabilityManifest;
  readonly lastError?: string;
  readonly rolledBack?: boolean;
  readonly updatedAt?: string;
}

export interface SkillSubscriptionsFile {
  readonly version: 1;
  readonly subscriptions: Readonly<Record<string, SkillSubscriptionRecord>>;
  readonly outcomes: Readonly<Record<string, SkillSubscriptionOutcome>>;
}

const EMPTY: SkillSubscriptionsFile = Object.freeze({ version: 1, subscriptions: {}, outcomes: {} });

export function skillSubscriptionsPath(home = homedir()): string {
  return join(home, ".config", "frely", "skill-subscriptions.json");
}

export async function readSkillSubscriptions(home = homedir()): Promise<SkillSubscriptionsFile> {
  const text = await readFile(skillSubscriptionsPath(home), "utf8").catch(() => null);
  if (text === null) return EMPTY;
  try {
    const value = JSON.parse(text) as Partial<SkillSubscriptionsFile> | null;
    if (value === null || typeof value !== "object" || value.version !== 1) return EMPTY;
    return {
      version: 1,
      subscriptions: value.subscriptions && typeof value.subscriptions === "object" ? value.subscriptions : {},
      outcomes: value.outcomes && typeof value.outcomes === "object" ? value.outcomes : {},
    };
  } catch { return EMPTY; }
}

export async function writeSkillSubscriptions(file: SkillSubscriptionsFile, home: string): Promise<void> {
  const path = skillSubscriptionsPath(home);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path).catch(async (error: unknown) => { await unlink(temporary).catch(() => undefined); throw error; });
}

/** Records the user's confirmation of exactly this pending version and manifest; the next sync installs it. */
export async function confirmSkillSubscription(
  item: SkillSubscriptionRecord, home = homedir(),
): Promise<SkillSubscriptionOutcome> {
  const file = await readSkillSubscriptions(home);
  const outcome: SkillSubscriptionOutcome = {
    ...(file.outcomes[item.skillId] ?? { state: "pending_confirmation" as const }),
    confirmedVersion: item.version,
    confirmedManifest: item.capabilityManifest,
    updatedAt: new Date().toISOString(),
  };
  await writeSkillSubscriptions({
    version: 1,
    subscriptions: { ...file.subscriptions, [item.skillId]: item },
    outcomes: { ...file.outcomes, [item.skillId]: outcome },
  }, home);
  return outcome;
}

export const SUBSCRIPTION_REASONS: Readonly<Record<SkillSubscriptionState, string>> = Object.freeze({
  installed: "installed",
  updated: "updated",
  current: "up to date",
  needs_pass: "subscribed, but its paid part needs a pass you do not have, so it was not updated.",
  unavailable: "subscribed, but it is unpublished or no longer visible to you, so it was not updated.",
  modified: "subscribed, but the folder was edited, so it was left as it is.",
  failed: "subscribed, but the update failed and the previous version was kept; it will be tried again.",
  pending_confirmation: "subscribed, but the new version asks for more than the installed one, so it waits for your confirmation.",
  preflight_not_ready: "subscribed, but this computer is missing something the Skill declares it needs (or cannot run it), so it was not installed. See what is missing with frely item recheck <username/name>, fix it, then install by hand once.",
  paused: "subscribed, but skill sync pull is off or paused on this device, so it was not updated here. Other devices still follow it; turn pull back on with frely item sync enable <name> --pull.",
  version_not_owned: "subscribed, but the newest version is in a version line this account does not own, so it was not installed automatically; automatic updates stay inside owned lines. The installed version keeps working.",
});
