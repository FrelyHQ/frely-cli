import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CloudItemError, type CloudToolCaller } from "./cloud-item.js";
import { parseFrelySkillIdentity } from "./frely-identity.js";
import { skillManifestExpansion, type SkillCapabilityManifest } from "./manifest-expansion.js";
import { buildZip, contentHashOfFiles, packageSkillFolder, publishSkillFolder, type PackagedSkill } from "./publish.js";

/**
 * Skill sync, the up direction (`frely item sync`): a Skill the user owns, installed at
 * `~/.agents/skills/<name>` and declaring `metadata.frely {ref, channel}` in SKILL.md, can be kept in
 * sync with Frely as the original. The down direction is the existing subscriptions sync
 * (subscription-sync.ts); this module adds:
 *  - per-Skill × per-device `push` (local edits auto-publish) and `pull` (follow the channel) switches,
 *    plus a per-device global pause. The conversion device turns both on; another device defaults to
 *    pull only, so an old copy there cannot overwrite a newer version just by starting up;
 *  - the daemon watches push-enabled folders, debounces 45 s of quiet, prechecks locally (denylist,
 *    the engineering bound on the zipped package, frontmatter / quick-validate), and only then publishes
 *    with `baseVersion` / `sourceDevice` / `contentHash` so the relay can order versions by its own
 *    sequence (never a device clock) and mark a conflict when the base is stale;
 *  - a precheck failure is `blocked`: no request is sent and the local folder is untouched. A publish
 *    failure (offline, signed out) queues only the final state — the next pass publishes whatever the
 *    folder holds then, never one version per intermediate edit;
 *  - echo suppression: the synced content hash is kept outside the Skill folder
 *    (`~/.agents/skill-sync/<name>.json`), so our own publish or a pulled install whose hash matches
 *    never triggers another publish; installs also get a short quiet window;
 *  - the first push enable on a device is the one approval (scope: this Skill + this device +
 *    auto-publish under the gate and the account storage pool, recorded locally and asked of the relay as a
 *    device authorization); later publishes are silent until the capability manifest widens, which
 *    pauses auto-publish until the user re-approves with `frely item sync enable <name> --push`;
 *  - deleting the local folder only stops sync on this device; unpublishing stays an explicit action.
 */
/** Engineering bound for one sync package zip; the account storage pool (storage.bytes) governs on the server. */
export const SKILL_SYNC_LIMIT_BYTES = 64 * 1024 * 1024;
export const SKILL_SYNC_DEBOUNCE_MS = 45_000;
const QUIET_MS = 15_000;
/** Packaging bounds for a sync publish; the hard cap itself is the zipped size, checked in the precheck. */
const SYNC_PACKAGE_LIMITS = Object.freeze({
  maxFiles: 2048, maxFileBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024, maxZipBytes: SKILL_SYNC_LIMIT_BYTES,
});

export interface SkillSyncDevice {
  readonly id: string | null;
  readonly name: string;
}

export interface SkillSyncConflict {
  /** The version this publish overwrote, kept by the relay for rollback. */
  readonly preservedVersion?: number;
  readonly baseVersion?: number;
  readonly sourceDevice?: string;
  readonly at: string;
}

export interface SkillSyncState {
  readonly version: 1;
  /** Slug (the part after the slash in the ref); also the state file name. */
  readonly name: string;
  ref: string;
  channel: "stable" | "beta";
  /** Folder name under `~/.agents/skills`. */
  folder: string;
  push: boolean;
  pull: boolean;
  /** The one push approval on this device, with the manifest it approved; null until push is first enabled. */
  authorized: { readonly at: string; readonly manifest: SkillCapabilityManifest; readonly server: "granted" | "local-only" } | null;
  syncedVersion: number | null;
  syncedHash: string | null;
  lastSourceDevice: string | null;
  lastPublishAt: string | null;
  /** Offline queue: only the final state is kept, as the hash waiting to publish. */
  queue: { readonly pendingHash: string; readonly queuedAt: string; readonly attempts: number; readonly lastError: string } | null;
  blocked: { readonly reason: string; readonly at: string } | null;
  conflict: SkillSyncConflict | null;
  quietUntil: string | null;
  updatedAt: string;
}

export interface SkillSyncGlobal {
  readonly version: 1;
  paused: boolean;
  updatedAt: string;
}

export interface SkillSyncPassResult {
  readonly published: ReadonlyArray<{ readonly name: string; readonly version: number; readonly conflict: boolean }>;
  readonly blocked: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  readonly queued: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  readonly skipped: readonly string[];
  readonly paused: boolean;
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;

export function skillSyncDir(home = homedir()): string {
  return join(home, ".agents", "skill-sync");
}
export function skillSyncStatePath(name: string, home = homedir()): string {
  return join(skillSyncDir(home), `${name}.json`);
}
export function skillFolderPath(folder: string, home = homedir()): string {
  return join(home, ".agents", "skills", folder);
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path).catch(async (error: unknown) => { await unlink(temporary).catch(() => undefined); throw error; });
}

function parseState(value: unknown): SkillSyncState | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || typeof raw.name !== "string" || !NAME.test(raw.name)
    || typeof raw.ref !== "string" || typeof raw.folder !== "string" || basename(raw.folder) !== raw.folder) return null;
  const record = (v: unknown): Record<string, unknown> | null =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  const authorized = record(raw.authorized);
  const queue = record(raw.queue);
  const blocked = record(raw.blocked);
  const conflict = record(raw.conflict);
  return {
    version: 1,
    name: raw.name,
    ref: raw.ref,
    channel: raw.channel === "beta" ? "beta" : "stable",
    folder: raw.folder,
    push: raw.push === true,
    pull: raw.pull === true,
    authorized: authorized && typeof authorized.at === "string"
      ? {
          at: authorized.at,
          manifest: record(authorized.manifest) as SkillCapabilityManifest,
          server: authorized.server === "granted" ? "granted" : "local-only",
        }
      : null,
    syncedVersion: typeof raw.syncedVersion === "number" ? raw.syncedVersion : null,
    syncedHash: typeof raw.syncedHash === "string" ? raw.syncedHash : null,
    lastSourceDevice: typeof raw.lastSourceDevice === "string" ? raw.lastSourceDevice : null,
    lastPublishAt: typeof raw.lastPublishAt === "string" ? raw.lastPublishAt : null,
    queue: queue && typeof queue.pendingHash === "string"
      ? {
          pendingHash: queue.pendingHash,
          queuedAt: typeof queue.queuedAt === "string" ? queue.queuedAt : "",
          attempts: typeof queue.attempts === "number" ? queue.attempts : 0,
          lastError: typeof queue.lastError === "string" ? queue.lastError : "",
        }
      : null,
    blocked: blocked && typeof blocked.reason === "string"
      ? { reason: blocked.reason, at: typeof blocked.at === "string" ? blocked.at : "" }
      : null,
    conflict: conflict && typeof conflict.at === "string"
      ? {
          ...(typeof conflict.preservedVersion === "number" ? { preservedVersion: conflict.preservedVersion } : {}),
          ...(typeof conflict.baseVersion === "number" ? { baseVersion: conflict.baseVersion } : {}),
          ...(typeof conflict.sourceDevice === "string" ? { sourceDevice: conflict.sourceDevice } : {}),
          at: conflict.at,
        }
      : null,
    quietUntil: typeof raw.quietUntil === "string" ? raw.quietUntil : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

export async function readSkillSyncState(name: string, home = homedir()): Promise<SkillSyncState | null> {
  if (!NAME.test(name)) return null;
  try { return parseState(JSON.parse(await readFile(skillSyncStatePath(name, home), "utf8"))); } catch { return null; }
}

export async function readSkillSyncStates(home = homedir()): Promise<SkillSyncState[]> {
  const names = await readdir(skillSyncDir(home)).catch(() => [] as string[]);
  const states: SkillSyncState[] = [];
  for (const file of names.sort()) {
    if (!file.endsWith(".json") || file.startsWith("_")) continue;
    const state = await readSkillSyncState(file.slice(0, -".json".length), home);
    if (state) states.push(state);
  }
  return states;
}

export async function writeSkillSyncState(state: SkillSyncState, home = homedir()): Promise<void> {
  state.updatedAt = new Date().toISOString();
  await writeJsonAtomic(skillSyncStatePath(state.name, home), state);
}

export async function readSkillSyncGlobal(home = homedir()): Promise<SkillSyncGlobal> {
  try {
    const raw = JSON.parse(await readFile(join(skillSyncDir(home), "_global.json"), "utf8")) as Partial<SkillSyncGlobal>;
    return { version: 1, paused: raw.paused === true, updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "" };
  } catch { return { version: 1, paused: false, updatedAt: "" }; }
}

export async function setSkillSyncPaused(paused: boolean, home = homedir()): Promise<SkillSyncGlobal> {
  const global: SkillSyncGlobal = { version: 1, paused, updatedAt: new Date().toISOString() };
  await writeJsonAtomic(join(skillSyncDir(home), "_global.json"), global);
  return global;
}

/** The sync state governing a subscription item, matched by ref (`username/name`) or bare slug. */
export function skillSyncStateFor(states: readonly SkillSyncState[], installName: string): SkillSyncState | null {
  const wanted = installName.toLowerCase();
  return states.find(state => state.ref.toLowerCase() === wanted)
    ?? states.find(state => state.name === wanted.split("/").pop())
    ?? null;
}

// --- local precheck -----------------------------------------------------------

/** Secret-shaped strings that must never ride an auto-publish. The error names the file, never the value. */
const SECRET_SHAPES: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: "a private key", pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u },
  { label: "an AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  { label: "a GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/u },
  { label: "an API secret key", pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/u },
  { label: "a Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u },
  { label: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/u },
];

/**
 * Scans the raw folder (dotfiles included, `.git` left alone) for what must never be packaged:
 * `skills-config/`, `_raw/`, `*.local.yaml`, `.env*` (templates excepted) and secret-shaped strings.
 * Packaging itself excludes dotfiles and `skills-config`, but sync refuses instead of silently
 * dropping them: in a synced Skill those files mean config or secrets are in the wrong place.
 */
async function assertNoDeniedFiles(folder: string): Promise<void> {
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "__MACOSX") continue;
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const lower = entry.name.toLowerCase();
      if (lower === "skills-config") {
        throw new CloudItemError("input_invalid", `The Skill folder contains ${path}/: Skill config syncs separately and must live in ~/.agents/skills-config/<name>, not inside the Skill. Nothing was published; the local folder is untouched.`);
      }
      if (lower === "_raw") {
        throw new CloudItemError("input_invalid", `The Skill folder contains ${path}/: raw working data (_raw/) must not be published. Nothing was published; the local folder is untouched.`);
      }
      if (entry.isDirectory()) { await walk(join(directory, entry.name), path); continue; }
      if (!entry.isFile()) continue;
      if (lower.endsWith(".local.yaml") || lower.endsWith(".local.yml")) {
        throw new CloudItemError("input_invalid", `The Skill folder contains ${path}: local config files (*.local.yaml) hold private data and must not be published. Nothing was published; the local folder is untouched.`);
      }
      if ((lower === ".env" || lower.startsWith(".env.")) && !/\.(?:example|sample|template)$/u.test(lower)) {
        throw new CloudItemError("input_invalid", `The Skill folder contains ${path}: environment files hold secrets and must not be published. Move the values to skills-config. Nothing was published; the local folder is untouched.`);
      }
      if (entry.name.startsWith(".")) continue;
      const content = await readFile(join(directory, entry.name)).catch(() => null);
      if (content === null || content.length > 1024 * 1024) continue;
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(content); } catch { continue; }
      if (text.includes("\0")) continue;
      for (const shape of SECRET_SHAPES) {
        if (shape.pattern.test(text)) {
          throw new CloudItemError("input_invalid", `The file ${path} contains ${shape.label}; secrets belong in skills-config (secrets.local.yaml), never in a published Skill. Nothing was published; the local folder is untouched.`);
        }
      }
    }
  };
  await walk(resolve(folder), "");
}

export interface SkillSyncPrecheck {
  readonly packaged: PackagedSkill;
  readonly contentHash: string;
  readonly zipBytes: number;
  readonly manifest: SkillCapabilityManifest;
}

/**
 * Everything that must hold before an auto-publish request exists: the denylist, valid frontmatter
 * with a description (quick-validate), a declared `metadata.frely` identity, and the engineering bound
 * on the zipped package. Throws `CloudItemError` naming the cause; the caller marks the Skill blocked.
 */
export async function precheckSkillSyncFolder(folder: string): Promise<SkillSyncPrecheck> {
  await assertNoDeniedFiles(folder);
  const packaged = await packageSkillFolder(folder, SYNC_PACKAGE_LIMITS);
  if (packaged.description === undefined) {
    throw new CloudItemError("input_invalid", "SKILL.md frontmatter needs a description (quick-validate). Nothing was published; the local folder is untouched.");
  }
  if (packaged.identity === null) {
    throw new CloudItemError("input_invalid", "SKILL.md declares no metadata.frely {ref, channel}, so this Skill does not take part in sync. Nothing was published; the local folder is untouched.");
  }
  const zipBytes = buildZip(packaged.files).length;
  if (zipBytes > SKILL_SYNC_LIMIT_BYTES) {
    throw new CloudItemError("input_invalid", `The Skill package is ${zipBytes} bytes zipped, over the ${SKILL_SYNC_LIMIT_BYTES}-byte engineering bound for one upload by ${zipBytes - SKILL_SYNC_LIMIT_BYTES}. Sync is refused and the local Skill keeps working; shrink it to sync.`);
  }
  return {
    packaged,
    contentHash: contentHashOfFiles(packaged.files),
    zipBytes,
    manifest: packaged.configSchema === undefined ? null : { config: packaged.configSchema },
  };
}

/** The content hash of an installed folder, for echo suppression; null when it cannot be packaged. */
export async function skillFolderHash(folder: string): Promise<string | null> {
  try {
    const packaged = await packageSkillFolder(folder, SYNC_PACKAGE_LIMITS);
    return contentHashOfFiles(packaged.files);
  } catch { return null; }
}

// --- enable / disable -----------------------------------------------------------

/** Finds the installed folder for a sync target: a folder name under ~/.agents/skills, or a ref. */
export async function resolveSkillSyncFolder(target: string, home = homedir()): Promise<{ folder: string; path: string }> {
  const root = join(home, ".agents", "skills");
  const direct = join(root, basename(target));
  const directInfo = await lstat(direct).catch(() => null);
  if (!target.includes("/") && directInfo?.isDirectory()) return { folder: basename(target), path: direct };
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names.sort()) {
    const markdown = await readFile(join(root, name, "SKILL.md"), "utf8").catch(() => null);
    if (markdown === null) continue;
    let identity: ReturnType<typeof parseFrelySkillIdentity> = null;
    try { identity = parseFrelySkillIdentity(markdown); } catch { continue; }
    if (identity && (identity.ref.toLowerCase() === target.toLowerCase() || identity.slug === target)) {
      return { folder: name, path: join(root, name) };
    }
  }
  throw new Error(`${target} is not an installed Skill folder under ~/.agents/skills and no installed Skill declares it as metadata.frely.ref. Install or convert it first.`);
}

export interface EnableSkillSyncResult {
  readonly state: SkillSyncState;
  readonly notices: readonly string[];
}

/**
 * Turns sync on for one Skill on this device. Pull subscribes the account's devices to the channel
 * (the existing subscriptions mechanism) and defaults on; push is explicit and its first enable is
 * the one approval: it is recorded locally with the manifest it approved, and asked of the relay as a
 * device authorization (`skills.sync.authorize`, scope `skill-sync:publish`) so the daemon can publish
 * unattended. A relay that does not know that tool yet leaves a local-only approval, said out loud.
 */
export async function enableSkillSync(input: {
  readonly target: string;
  readonly push?: boolean;
  readonly pull?: boolean;
  readonly call: CloudToolCaller;
  readonly home?: string;
  readonly device?: SkillSyncDevice;
}): Promise<EnableSkillSyncResult> {
  const home = input.home ?? homedir();
  const { folder, path } = await resolveSkillSyncFolder(input.target, home);
  const precheck = await precheckSkillSyncFolder(path);
  const identity = precheck.packaged.identity!;
  const notices: string[] = [];
  const existing = await readSkillSyncState(identity.slug, home);
  const state: SkillSyncState = existing ?? {
    version: 1, name: identity.slug, ref: identity.ref, channel: identity.channel, folder,
    push: false, pull: false, authorized: null, syncedVersion: null, syncedHash: null,
    lastSourceDevice: null, lastPublishAt: null, queue: null, blocked: null, conflict: null,
    quietUntil: null, updatedAt: "",
  };
  state.folder = folder;
  state.ref = identity.ref;
  state.channel = identity.channel;
  if (input.pull !== false) {
    await input.call("skills.subscriptions.set", { skill: identity.ref, channel: identity.channel });
    state.pull = true;
  }
  if (input.push === true) {
    const device = input.device ?? { id: null, name: hostname() };
    let server: "granted" | "local-only" = "local-only";
    try {
      await input.call("skills.sync.authorize", {
        skill: identity.ref, channel: identity.channel, scope: "skill-sync:publish",
        ...(device.id ? { deviceId: device.id } : {}), deviceName: device.name,
        limitBytes: SKILL_SYNC_LIMIT_BYTES,
      });
      server = "granted";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // An approval the owner still has to give is not a missing tool: surface it, enable nothing.
      if (/permission_required|confirmation_required|approval/iu.test(message)) throw error;
      notices.push("The relay does not offer a device authorization for skill sync yet, so the push approval is recorded on this device only; auto-publish still goes through the publish gate and the account storage pool.");
    }
    const first = state.authorized === null;
    state.authorized = { at: new Date().toISOString(), manifest: precheck.manifest, server };
    state.push = true;
    if (state.blocked && /manifest|asks for more/iu.test(state.blocked.reason)) state.blocked = null;
    notices.push(first
      ? `Push approved once for ${identity.ref} on this device: local edits auto-publish after ${SKILL_SYNC_DEBOUNCE_MS / 1000}s of quiet, under the publish gate and the engineering bound. A wider capability manifest pauses auto-publish for a new approval.`
      : `Push re-approved for ${identity.ref} on this device with the current capability manifest.`);
  }
  await writeSkillSyncState(state, home);
  return { state, notices };
}

export async function disableSkillSync(input: {
  readonly target: string;
  readonly push?: boolean;
  readonly pull?: boolean;
  readonly home?: string;
}): Promise<SkillSyncState> {
  const home = input.home ?? homedir();
  const states = await readSkillSyncStates(home);
  const state = states.find(s => s.name === input.target || s.ref.toLowerCase() === input.target.toLowerCase() || s.folder === input.target);
  if (!state) throw new Error(`${input.target} has no skill sync state on this device. Run frely item sync status.`);
  // Pull off is per-device: the account subscription stays, so other devices keep following.
  if (input.push === undefined && input.pull === undefined) { state.push = false; state.pull = false; }
  if (input.push !== undefined) state.push = input.push;
  if (input.pull !== undefined) state.pull = input.pull;
  if (!state.push) state.queue = null;
  await writeSkillSyncState(state, home);
  return state;
}

// --- push pass ------------------------------------------------------------------

let pushing = false;

/**
 * One push pass over the push-enabled Skills (or one named Skill). Silent about Skills that are
 * already in sync; every other outcome is reported and kept in the state file for `frely item sync
 * status`. Never throws for one Skill's failure.
 */
export async function pushSkillSync(input: {
  readonly call: CloudToolCaller;
  readonly home?: string;
  readonly device?: SkillSyncDevice;
  readonly only?: string;
  readonly now?: () => number;
}): Promise<SkillSyncPassResult> {
  if (pushing) return { published: [], blocked: [], queued: [], skipped: [], paused: false };
  pushing = true;
  try {
    const home = input.home ?? homedir();
    const device = input.device ?? { id: null, name: hostname() };
    const now = input.now ?? Date.now;
    const global = await readSkillSyncGlobal(home);
    if (global.paused) return { published: [], blocked: [], queued: [], skipped: [], paused: true };
    const published: Array<{ name: string; version: number; conflict: boolean }> = [];
    const blocked: Array<{ name: string; reason: string }> = [];
    const queued: Array<{ name: string; reason: string }> = [];
    const skipped: string[] = [];
    for (const state of await readSkillSyncStates(home)) {
      if (input.only && state.name !== input.only && state.ref.toLowerCase() !== input.only.toLowerCase()) continue;
      if (!state.push) { skipped.push(state.name); continue; }
      const folder = skillFolderPath(state.folder, home);
      const info = await lstat(folder).catch(() => null);
      if (!info?.isDirectory()) {
        // A deleted folder stops sync on this device only; the Frely version is not unpublished.
        state.push = false;
        state.pull = false;
        state.queue = null;
        state.blocked = { reason: `The folder ~/.agents/skills/${state.folder} is gone, so sync stopped on this device. The Frely version was not unpublished; reinstall and re-enable to sync again.`, at: new Date(now()).toISOString() };
        await writeSkillSyncState(state, home);
        blocked.push({ name: state.name, reason: state.blocked.reason });
        continue;
      }
      let precheck: SkillSyncPrecheck;
      try {
        precheck = await precheckSkillSyncFolder(folder);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        state.blocked = { reason, at: new Date(now()).toISOString() };
        state.queue = null;
        await writeSkillSyncState(state, home);
        blocked.push({ name: state.name, reason });
        continue;
      }
      if (precheck.packaged.identity!.ref.toLowerCase() !== state.ref.toLowerCase()) {
        const reason = `SKILL.md now declares metadata.frely.ref ${precheck.packaged.identity!.ref}, not ${state.ref}; sync is paused rather than publishing under another name. Re-enable sync for the new ref.`;
        state.blocked = { reason, at: new Date(now()).toISOString() };
        await writeSkillSyncState(state, home);
        blocked.push({ name: state.name, reason });
        continue;
      }
      if (precheck.contentHash === state.syncedHash) {
        // Echo: our own publish, or the version a pull just installed. Nothing to send.
        if (state.queue || state.blocked) {
          state.queue = null;
          state.blocked = null;
          await writeSkillSyncState(state, home);
        }
        skipped.push(state.name);
        continue;
      }
      if (state.quietUntil && now() < Date.parse(state.quietUntil)) {
        // A pull install is still settling; the next pass decides on the settled folder.
        skipped.push(state.name);
        continue;
      }
      if (state.authorized === null) {
        const reason = `Push is on but was never approved on this device. Approve once with: frely item sync enable ${state.name} --push`;
        state.blocked = { reason, at: new Date(now()).toISOString() };
        await writeSkillSyncState(state, home);
        blocked.push({ name: state.name, reason });
        continue;
      }
      const widened = skillManifestExpansion(state.authorized.manifest, precheck.manifest);
      if (widened.length > 0) {
        const reason = `The capability manifest asks for more than the approved one (${widened.join("; ")}), so auto-publish is paused. Approve the wider manifest with: frely item sync enable ${state.name} --push`;
        state.blocked = { reason, at: new Date(now()).toISOString() };
        await writeSkillSyncState(state, home);
        blocked.push({ name: state.name, reason });
        continue;
      }
      try {
        const result = await publishSkillFolder({
          folder,
          packaged: precheck.packaged,
          limits: SYNC_PACKAGE_LIMITS,
          sync: {
            baseVersion: state.syncedVersion,
            sourceDevice: device,
            contentHash: precheck.contentHash,
            channel: state.channel,
          },
          call: input.call,
        });
        state.syncedVersion = Number.isFinite(result.version) ? result.version : state.syncedVersion;
        state.syncedHash = precheck.contentHash;
        state.lastSourceDevice = device.name;
        state.lastPublishAt = new Date(now()).toISOString();
        state.queue = null;
        state.blocked = null;
        state.quietUntil = new Date(now() + QUIET_MS).toISOString();
        state.conflict = result.conflict
          ? { ...result.conflict, at: new Date(now()).toISOString() }
          : null;
        await writeSkillSyncState(state, home);
        published.push({ name: state.name, version: state.syncedVersion ?? result.version, conflict: result.conflict !== null });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const needsApproval = /permission_required|confirmation_required/iu.test(reason);
        state.queue = {
          pendingHash: precheck.contentHash,
          queuedAt: state.queue?.queuedAt || new Date(now()).toISOString(),
          attempts: (state.queue?.attempts ?? 0) + 1,
          lastError: reason.slice(0, 300),
        };
        state.blocked = needsApproval
          ? { reason: `Auto-publish needs the owner's approval on this device. Approve once with: frely item sync enable ${state.name} --push`, at: new Date(now()).toISOString() }
          : null;
        await writeSkillSyncState(state, home);
        if (needsApproval) blocked.push({ name: state.name, reason: state.blocked!.reason });
        else queued.push({ name: state.name, reason });
      }
    }
    return { published, blocked, queued, skipped, paused: false };
  } finally { pushing = false; }
}

/** Records a version a pull just installed, so the watcher treats it as echo, not a local edit. */
export async function noteSkillSyncPulled(input: {
  readonly installName: string;
  readonly version: number;
  readonly folderPath?: string;
  readonly home?: string;
}): Promise<void> {
  const home = input.home ?? homedir();
  const state = skillSyncStateFor(await readSkillSyncStates(home), input.installName);
  if (!state) return;
  const folder = input.folderPath ?? skillFolderPath(state.folder, home);
  const hash = await skillFolderHash(folder);
  state.syncedVersion = input.version;
  if (hash !== null) state.syncedHash = hash;
  if (state.queue && hash !== null && state.queue.pendingHash === hash) state.queue = null;
  state.quietUntil = new Date(Date.now() + QUIET_MS).toISOString();
  await writeSkillSyncState(state, home).catch(() => undefined);
}

/** Watches the Skills folder (and the state folder, for a fresh enable) and pushes after quiet. */
export function watchSkillSync(input: {
  readonly call: CloudToolCaller;
  readonly home?: string;
  readonly device?: SkillSyncDevice;
  readonly log?: (message: string) => void;
  readonly debounceMs?: number;
}): () => void {
  const home = input.home ?? homedir();
  const debounceMs = input.debounceMs ?? SKILL_SYNC_DEBOUNCE_MS;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const schedule = (delay: number) => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void pushSkillSync({ call: input.call, home, ...(input.device ? { device: input.device } : {}) }).then(result => {
        for (const entry of result.published) {
          input.log?.(`skill_sync.published name=${entry.name} version=${entry.version}${entry.conflict ? " conflict=preserved" : ""}`);
        }
        for (const entry of result.blocked) input.log?.(`skill_sync.blocked name=${entry.name}`);
        for (const entry of result.queued) input.log?.(`skill_sync.queued name=${entry.name}`);
      }).catch(() => undefined);
    }, delay);
    timer.unref?.();
  };
  const watchers: Array<{ close(): void }> = [];
  const watched = new Set<string>();
  const tryWatch = async () => {
    if (closed) return;
    const { watch } = await import("node:fs");
    for (const [dir, delay] of [[join(home, ".agents", "skills"), debounceMs], [skillSyncDir(home), 2_000]] as const) {
      if (watched.has(dir)) continue;
      try {
        watchers.push(watch(dir, { recursive: true }, () => schedule(delay)));
        watched.add(dir);
      } catch { /* folder absent; the periodic daemon pass still pushes */ }
    }
  };
  void tryWatch();
  const retry = setInterval(() => void tryWatch(), 60_000);
  retry.unref?.();
  // Flush an offline queue left by a previous run without waiting for an edit.
  schedule(5_000);
  return () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(retry);
    for (const watcher of watchers) watcher.close();
  };
}

// --- new device: install everything ----------------------------------------------

export interface SkillSyncInstallAllResult {
  readonly skills: ReadonlyArray<{ readonly ref: string; readonly channel: "stable" | "beta"; readonly version: number | null }>;
  readonly source: "skills.sync.list" | "skills.subscriptions.list";
}

/**
 * A new device's one step: list every Skill this account syncs, subscribe this account's devices to
 * each (idempotent), and record pull-on / push-off state here. The caller then runs one subscriptions
 * pass to install them and one config-sync pull for the global Skill configs.
 */
export async function installAllSkillSync(input: {
  readonly call: CloudToolCaller;
  readonly home?: string;
}): Promise<SkillSyncInstallAllResult> {
  const home = input.home ?? homedir();
  let source: SkillSyncInstallAllResult["source"] = "skills.sync.list";
  let items: Array<{ ref: string; channel: "stable" | "beta"; version: number | null }> = [];
  const listed = await input.call("skills.sync.list", {}).catch(() => null);
  const rows = listed && Array.isArray(listed.items) ? listed.items : null;
  if (rows !== null) {
    for (const raw of rows) {
      if (raw === null || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const ref = typeof item.ref === "string" ? item.ref : typeof item.installName === "string" ? item.installName : null;
      if (!ref || !ref.includes("/")) continue;
      items.push({
        ref,
        channel: item.channel === "beta" ? "beta" : "stable",
        version: typeof item.version === "number" ? item.version : null,
      });
    }
  } else {
    source = "skills.subscriptions.list";
    const subscribed = await input.call("skills.subscriptions.list", {});
    const subscribedRows = Array.isArray(subscribed.items) ? subscribed.items : [];
    for (const raw of subscribedRows) {
      if (raw === null || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.installName !== "string" || !item.installName.includes("/")) continue;
      items.push({
        ref: item.installName,
        channel: item.channel === "beta" ? "beta" : "stable",
        version: typeof item.version === "number" ? item.version : null,
      });
    }
  }
  for (const item of items) {
    await input.call("skills.subscriptions.set", { skill: item.ref, channel: item.channel });
    const name = item.ref.split("/").pop()!;
    if (!NAME.test(name)) continue;
    const existing = await readSkillSyncState(name, home);
    if (existing) {
      if (!existing.pull) { existing.pull = true; await writeSkillSyncState(existing, home); }
      continue;
    }
    await writeSkillSyncState({
      version: 1, name, ref: item.ref, channel: item.channel, folder: name,
      push: false, pull: true, authorized: null, syncedVersion: null, syncedHash: null,
      lastSourceDevice: null, lastPublishAt: null, queue: null, blocked: null, conflict: null,
      quietUntil: null, updatedAt: "",
    }, home);
  }
  return { skills: items, source };
}

/** One line per outcome worth telling a person at a terminal; empty when nothing happened. */
export function skillSyncNotice(result: SkillSyncPassResult): string {
  const lines: string[] = [];
  if (result.paused) lines.push("Skill sync is paused on this device (frely item sync resume).");
  for (const entry of result.published) {
    lines.push(entry.conflict
      ? `Published ${entry.name} v${entry.version}, but another device had published since your base version: the overwritten version is kept on Frely for rollback. See frely item sync status.`
      : `Published ${entry.name} v${entry.version} to Frely; your other devices follow it.`);
  }
  for (const entry of result.blocked) lines.push(`${entry.name}: ${entry.reason}`);
  for (const entry of result.queued) lines.push(`${entry.name}: publish did not go through (${entry.reason}); the final state is queued and will publish when Frely is reachable.`);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

export function skillSyncStatusLines(states: readonly SkillSyncState[], global: SkillSyncGlobal): string[] {
  const lines: string[] = [`Skill sync on this device: ${global.paused ? "PAUSED (frely item sync resume)" : "on"}.`];
  if (states.length === 0) {
    lines.push("No Skills sync from this device yet. Convert one with metadata.frely in SKILL.md, then: frely item sync enable <name> --push --pull");
    return lines;
  }
  for (const state of states) {
    const bits = [
      `${state.ref} (${state.channel})`,
      `push ${state.push ? "on" : "off"}`,
      `pull ${state.pull ? "on" : "off"}`,
      state.syncedVersion === null ? "never synced" : `v${state.syncedVersion}`,
    ];
    if (state.lastSourceDevice) bits.push(`last from ${state.lastSourceDevice}`);
    lines.push(bits.join("  "));
    if (state.blocked) lines.push(`  blocked: ${state.blocked.reason}`);
    if (state.queue) lines.push(`  queued: ${state.queue.attempts} attempt(s), last error: ${state.queue.lastError || "unknown"}`);
    if (state.conflict) {
      lines.push(`  conflict: v${state.syncedVersion ?? "?"} overwrote ${state.conflict.preservedVersion === undefined ? "a newer version" : `v${state.conflict.preservedVersion}`}${state.conflict.sourceDevice ? ` from ${state.conflict.sourceDevice}` : ""}; the overwritten version is kept on Frely for rollback.`);
    }
  }
  return lines;
}

/** Stable digest helper for callers that only have file contents (tests, status). */
export function skillSyncHashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
