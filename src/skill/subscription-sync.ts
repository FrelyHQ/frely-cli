import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CLOUD_SKILL_ID, CloudItemError, installCloudItem, PreflightNotReadyError, SEALED_LEASE_FILE, type CloudToolCaller } from "./cloud-item.js";
import { installsOfItem } from "./item-remove.js";
import { skillManifestExpansion, type SkillCapabilityManifest } from "./manifest-expansion.js";
import { readInstall, untouched, writeInstall, type InstallRecord } from "./registry.js";
import {
  readSkillSubscriptions, writeSkillSubscriptions, SUBSCRIPTION_REASONS,
  type SkillSubscriptionOutcome, type SkillSubscriptionRecord, type SkillSubscriptionState,
} from "./subscription-state.js";
import {
  noteSkillSyncPulled, readSkillSyncGlobal, readSkillSyncStates, skillFolderHash, skillFolderPath,
  skillSyncStateFor, type SkillSyncState,
} from "./skill-sync.js";
import { versionLineOf } from "./install-intent.js";

/**
 * Skills this account subscribed its own devices to (`skills.subscriptions.list`), the personal counterpart of the
 * Team-required sync in required-sync.ts and built on the same installer (`installCloudItem`, the code behind
 * `frely item install` / `frely item update <folder>`). Rules:
 *  - the folder follows the channel version both ways (switching beta → stable goes back to the stable version);
 *  - a folder edited since install is never overwritten (`modified`), the same as an update;
 *  - a new version whose capability manifest asks for more than the accepted one — new permissions, new
 *    dependencies, or a saved-data (config) widening or removal — is not installed automatically: it is kept as
 *    `pending_confirmation` with the notices until the user confirms that exact version
 *    (`frely item subscriptions confirm <username/name>`);
 *  - an update is downloaded and verified by the installer before anything is written; the previous folder is
 *    backed up in memory first, and a failure part-way restores it and its install record (rollback);
 *  - a Skill that is unpublished, no longer visible, or whose paid part needs a missing pass is skipped with the
 *    reason kept for `frely item subscriptions`;
 *  - a version whose declared requirements this computer does not meet (install preflight) is likewise skipped as
 *    `preflight_not_ready`, never installed half-ready; the user fixes what is missing and installs by hand once;
 *  - any failure of the list call itself (offline, signed out) is silent, like the Team sync.
 */
export interface SubscriptionSyncResult {
  readonly synced: boolean;
  readonly installed: readonly string[];
  readonly updated: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: SkillSubscriptionState }>;
  readonly pendingConfirmation: ReadonlyArray<{ readonly name: string; readonly version: number; readonly notices: readonly string[] }>;
  /** A newer version line on offer for an item that stays on its owned line: shown, never auto-installed or auto-charged. */
  readonly upgrades?: ReadonlyArray<{ readonly name: string; readonly line: string; readonly semver?: string; readonly upgradePriceUsd?: number; readonly buyUrl?: string }>;
}
const NOT_SYNCED: SubscriptionSyncResult = Object.freeze({ synced: false, installed: [], updated: [], skipped: [], pendingConfirmation: [] });

export type SubscriptionInstaller = (input: {
  readonly skillId?: string; readonly name?: string; readonly version: number;
  readonly target?: string; readonly call: CloudToolCaller; readonly home: string; readonly env?: NodeJS.ProcessEnv;
}) => Promise<unknown>;

function manifestOf(value: unknown): SkillCapabilityManifest {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parseSkillSubscriptions(value: unknown): SkillSubscriptionRecord[] | null {
  if (value === null || typeof value !== "object" || !Array.isArray((value as { items?: unknown }).items)) return null;
  const records: SkillSubscriptionRecord[] = [];
  for (const raw of (value as { items: unknown[] }).items) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.skillId !== "string" || !CLOUD_SKILL_ID.test(item.skillId)
      || typeof item.installName !== "string" || typeof item.version !== "number") continue;
    const upgrade = item.upgrade !== null && typeof item.upgrade === "object" && !Array.isArray(item.upgrade)
      ? item.upgrade as Record<string, unknown> : null;
    records.push({
      skillId: item.skillId,
      installName: item.installName,
      displayName: typeof item.displayName === "string" ? item.displayName : item.installName,
      channel: item.channel === "beta" ? "beta" : "stable",
      version: item.version,
      available: item.available !== false,
      needsPass: item.needsPass === true,
      capabilityManifest: manifestOf(item.capabilityManifest),
      ...(typeof item.semver === "string" && versionLineOf(item.semver) ? { semver: item.semver } : {}),
      ...(Array.isArray(item.ownedLines) ? { ownedLines: item.ownedLines.filter((line): line is string => typeof line === "string") } : {}),
      ...(upgrade && typeof upgrade.line === "string" ? { upgrade: {
        line: upgrade.line,
        ...(typeof upgrade.semver === "string" ? { semver: upgrade.semver } : {}),
        ...(typeof upgrade.upgradePriceUsd === "number" ? { upgradePriceUsd: upgrade.upgradePriceUsd } : {}),
        ...(typeof upgrade.buyUrl === "string" ? { buyUrl: upgrade.buyUrl } : {}),
      } } : {}),
    });
  }
  return records;
}

let running = false;

/** One pass. `call` must be read-only and non-interactive in the background service, like the Team sync. */
export async function syncSkillSubscriptions(input: {
  readonly call: CloudToolCaller; readonly home?: string; readonly env?: NodeJS.ProcessEnv;
  readonly install?: SubscriptionInstaller;
}): Promise<SubscriptionSyncResult> {
  if (running) return NOT_SYNCED;
  running = true;
  try {
    const home = input.home ?? homedir();
    const items = parseSkillSubscriptions(await input.call("skills.subscriptions.list", {}).catch(() => null));
    if (items === null) return NOT_SYNCED;
    const previous = await readSkillSubscriptions(home);
    const syncStates = await readSkillSyncStates(home).catch(() => [] as SkillSyncState[]);
    const syncGlobal = await readSkillSyncGlobal(home).catch(() => ({ version: 1 as const, paused: false, updatedAt: "" }));
    const install: SubscriptionInstaller = input.install ?? ((args) => installCloudItem(args));
    const outcomes: Record<string, SkillSubscriptionOutcome> = {};
    const installed: string[] = [], updated: string[] = [];
    const skipped: Array<{ name: string; reason: SkillSubscriptionState }> = [];
    const pendingConfirmation: Array<{ name: string; version: number; notices: readonly string[] }> = [];
    const upgrades = items.flatMap((item) => item.upgrade && item.ownedLines && !item.ownedLines.includes(item.upgrade.line)
      ? [{ name: item.installName, ...item.upgrade }] : []);
    for (const item of items) {
      const outcome = await syncOne(item, previous.outcomes[item.skillId], input.call, home, input.env, install,
        skillSyncStateFor(syncStates, item.installName), syncGlobal.paused);
      outcomes[item.skillId] = outcome;
      if (outcome.state === "installed") installed.push(item.installName);
      else if (outcome.state === "updated") updated.push(item.installName);
      else if (outcome.state === "pending_confirmation") {
        pendingConfirmation.push({ name: item.installName, version: outcome.pendingVersion ?? item.version, notices: outcome.pendingNotices ?? [] });
      } else if (outcome.state !== "current") skipped.push({ name: item.installName, reason: outcome.state });
    }
    await writeSkillSubscriptions({
      version: 1,
      subscriptions: Object.fromEntries(items.map(item => [item.skillId, item])),
      outcomes,
    }, home).catch(() => undefined);
    return { synced: true, installed, updated, skipped, pendingConfirmation, ...(upgrades.length > 0 ? { upgrades } : {}) };
  } finally { running = false; }
}

async function syncOne(
  item: SkillSubscriptionRecord, previous: SkillSubscriptionOutcome | undefined,
  call: CloudToolCaller, home: string, env: NodeJS.ProcessEnv | undefined, install: SubscriptionInstaller,
  syncState: SkillSyncState | null = null, syncPaused = false,
): Promise<SkillSubscriptionOutcome> {
  const at = new Date().toISOString();
  const keep = (state: SkillSubscriptionState, extra: Partial<SkillSubscriptionOutcome> = {}): SkillSubscriptionOutcome => ({
    ...(previous?.acceptedVersion === undefined ? {} : { acceptedVersion: previous.acceptedVersion, acceptedManifest: previous.acceptedManifest ?? null }),
    state, updatedAt: at, ...extra,
  });
  // Per-device pull switch / global pause (skill-sync.ts): this device does not follow, others still do.
  if (syncState !== null && (syncPaused || !syncState.pull)) return keep("paused");
  if (!item.available) return keep("unavailable");
  if (item.needsPass) return keep("needs_pass");
  // Automatic updates never cross a version line (DESIGN §2.5), whatever the channel points at:
  // a target in an unowned line is an upgrade offer for the person, not an install for the service.
  const targetLine = versionLineOf(item.semver);
  if (targetLine !== null && item.ownedLines !== undefined && !item.ownedLines.includes(targetLine)) {
    return keep("version_not_owned", {
      lastError: `Version ${item.semver} is in line ${targetLine}, which this account does not own (owned: ${item.ownedLines.join(", ") || "none"}). Not installed automatically. (reason: version_not_owned)`,
    });
  }
  const folders = (await installsOfItem(item.skillId, home)).filter(record => record.kind === "skill");
  try {
    if (folders.length === 0) {
      // Subscribing is the consent for the first install; later widenings still wait for confirmation below.
      await install({ name: item.installName, version: item.version, call, home, ...(env ? { env } : {}) });
      if (syncState !== null) await noteSkillSyncPulled({ installName: item.installName, version: item.version, home });
      return { state: "installed", acceptedVersion: item.version, acceptedManifest: item.capabilityManifest, updatedAt: at };
    }
    const behind = folders.filter(record => record.itemVersion !== item.version);
    if (behind.length === 0) {
      return { state: "current", acceptedVersion: item.version, acceptedManifest: item.capabilityManifest, updatedAt: at };
    }
    // Echo: this device published exactly this version from exactly this folder content (skill sync
    // push), so the install record lagging behind is not a local edit and needs no reinstall.
    if (syncState !== null && syncState.syncedVersion === item.version && syncState.syncedHash !== null) {
      const hash = await skillFolderHash(skillFolderPath(syncState.folder, home));
      if (hash === syncState.syncedHash) {
        return { state: "current", acceptedVersion: item.version, acceptedManifest: item.capabilityManifest, updatedAt: at };
      }
    }
    // What the installed version declared, when this device recorded accepting it. Unknown (installed by hand
    // before subscribing) counts as accepting nothing, so any declaration waits for one confirmation.
    const acceptedManifest = previous?.acceptedVersion !== undefined
      && folders.some(record => record.itemVersion === previous.acceptedVersion)
      ? previous.acceptedManifest ?? null : null;
    const notices = skillManifestExpansion(acceptedManifest, item.capabilityManifest);
    // A version one of the owner's own devices pushed (skill sync on this device, pull on) is
    // pre-authorized here: it installs without a confirmation round-trip. A widened capability
    // manifest still waits for the user, exactly as for any other subscription.
    const ownSyncPreauthorized = syncState !== null && syncState.pull && notices.length === 0;
    const confirmed = ownSyncPreauthorized || (previous?.confirmedVersion === item.version
      && JSON.stringify(previous.confirmedManifest ?? null) === JSON.stringify(item.capabilityManifest));
    if (notices.length > 0 && !confirmed) {
      return keep("pending_confirmation", { pendingVersion: item.version, pendingNotices: notices });
    }
    let changed = false, modified = false;
    for (const record of behind) {
      if (!await untouched(record)) { modified = true; continue; }
      await installWithRollback(record, () => install({
        skillId: item.skillId, version: item.version, target: record.path, call, home, ...(env ? { env } : {}),
      }), home);
      changed = true;
    }
    if (!changed && modified) return keep("modified");
    if (syncState !== null && changed) {
      await noteSkillSyncPulled({ installName: item.installName, version: item.version, home });
    }
    return { state: "updated", acceptedVersion: item.version, acceptedManifest: item.capabilityManifest, updatedAt: at };
  } catch (error) {
    if (error instanceof PreflightNotReadyError) return keep("preflight_not_ready", { lastError: error.message });
    if (error instanceof CloudItemError && error.code === "managed_item_modified") return keep("modified");
    return keep("failed", {
      lastError: error instanceof Error ? error.message : String(error),
      rolledBack: (error as { rolledBack?: unknown } | null)?.rolledBack === true,
    });
  }
}

/**
 * Runs one folder update with the previous folder held in memory: every file Frely wrote, the sealed lease, and
 * the install record. The installer downloads and verifies before writing, so most failures change nothing; a
 * failure part-way through writing restores the backup and the record, and the error is marked `rolledBack`.
 */
export async function installWithRollback(record: InstallRecord, run: () => Promise<unknown>, home: string): Promise<void> {
  const backup = new Map<string, Buffer>();
  for (const path of Object.keys(record.files)) {
    const content = await readFile(join(record.path, path)).catch(() => null);
    if (content !== null) backup.set(path, content);
  }
  const lease = await readFile(join(record.path, SEALED_LEASE_FILE)).catch(() => null);
  try {
    await run();
  } catch (error) {
    const current = await readInstall(record.path, home).catch(() => null);
    // Files the failed update added (recorded by it, not in the backup) go away again.
    for (const path of Object.keys(current?.files ?? {})) {
      if (!backup.has(path)) await rm(join(record.path, path), { force: true }).catch(() => undefined);
    }
    for (const [path, content] of backup) {
      await mkdir(dirname(join(record.path, path)), { recursive: true, mode: 0o700 }).catch(() => undefined);
      await writeFile(join(record.path, path), content, { mode: 0o600 }).catch(() => undefined);
    }
    if (lease !== null) {
      await mkdir(dirname(join(record.path, SEALED_LEASE_FILE)), { recursive: true, mode: 0o700 }).catch(() => undefined);
      await writeFile(join(record.path, SEALED_LEASE_FILE), lease, { mode: 0o600 }).catch(() => undefined);
    }
    await writeInstall(record, home).catch(() => undefined);
    if (error !== null && typeof error === "object") (error as { rolledBack?: boolean }).rolledBack = true;
    throw error;
  }
}

/** One line per outcome worth telling a person at a terminal. */
export function subscriptionSyncNotice(result: SubscriptionSyncResult): string {
  const lines: string[] = [];
  if (result.installed.length > 0) lines.push(`Installed ${result.installed.length} subscribed Skill${result.installed.length === 1 ? "" : "s"}: ${result.installed.join(", ")}.`);
  if (result.updated.length > 0) lines.push(`Updated ${result.updated.length} subscribed Skill${result.updated.length === 1 ? "" : "s"}: ${result.updated.join(", ")}.`);
  for (const pending of result.pendingConfirmation) {
    lines.push(`${pending.name} v${pending.version} ${SUBSCRIPTION_REASONS.pending_confirmation} ${pending.notices.join("; ")}. Confirm with: frely item subscriptions confirm ${pending.name}`);
  }
  for (const skip of result.skipped) lines.push(`${skip.name}: ${SUBSCRIPTION_REASONS[skip.reason]}`);
  for (const upgrade of result.upgrades ?? []) {
    lines.push(`${upgrade.name}: version line ${upgrade.line}${upgrade.semver ? ` (${upgrade.semver})` : ""} is available as a paid upgrade${upgrade.upgradePriceUsd !== undefined ? ` for $${upgrade.upgradePriceUsd}` : ""}; your owned line keeps getting its patches free.${upgrade.buyUrl ? ` Buy: ${upgrade.buyUrl}` : ""}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n${result.installed.length + result.updated.length > 0 ? "Restart your agent so it rescans Skills.\n" : ""}`;
}
