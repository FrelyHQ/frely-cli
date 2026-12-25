import { undismissRequiredItem } from "./required-state.js";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { assertManagedSkillPath, installDirName, managedSkillRoot, type SkillHost, type SkillScope } from "./managed.js";
import { loadOrCreateDeviceSealKey, parseLease, stubFor, type SealedLease } from "./sealed.js";
import { filesDigest, deleteInstall, readInstall, untouched, writeInstall, type InstallRecord } from "./registry.js";
import { canonicalFolder, copyIntoCopies, linkSkill, type LinkOutcome } from "./agent-links.js";
import type { SkillCapabilityManifest } from "./manifest-expansion.js";
import { formatPreflight, preflightAllowsInstall, runSkillPreflight, type PreflightDeps, type PreflightResult } from "./preflight.js";

/** New ids are `skill_<24 hex>`; `cloud_skill_…` ids from before the prefix was shortened still work. */
export const CLOUD_SKILL_ID = /^(?:cloud_)?skill_[0-9a-f]{24}$/u;
const ITEM_NAME = /^([A-Za-z0-9][A-Za-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9-]{0,63})(?:@([1-9][0-9]{0,8}))?$/u;

/** What the user typed after `frely item install`: `username/skill-name[@version]`, or an item id (older scripts) with an optional `@version`. */
export type ItemRef = { readonly name: string; readonly version?: number } | { readonly skillId: string; readonly version?: number };

export function parseItemRef(value: string): ItemRef {
  const at = value.lastIndexOf("@");
  const id = at > 0 && !value.includes("/") ? value.slice(0, at) : value;
  if (CLOUD_SKILL_ID.test(id)) {
    const version = id === value ? undefined : parseVersion(value.slice(at + 1));
    return { skillId: id, ...(version === undefined ? {} : { version }) };
  }
  const match = ITEM_NAME.exec(value);
  if (match === null) throw new CloudItemError("input_invalid", "Use the name shown in the marketplace, for example username/skill-name, or username/skill-name@3 for an earlier version.");
  return { name: `${match[1]}/${match[2]}`, ...(match[3] === undefined ? {} : { version: Number(match[3]) }) };
}

function parseVersion(text: string): number {
  if (!/^[1-9][0-9]{0,8}$/u.test(text)) throw new CloudItemError("input_invalid", "The version after @ must be a positive number.");
  return Number(text);
}
const MAX_FILES = 512;
/**
 * Hard cap on one Skill sync/download (free + paid parts together), checked on this computer before anything is
 * written: an over-limit item is refused and the local copy, if any, is left exactly as it was. The server enforces
 * its own (smaller) publish limits; this cap also bounds what a compromised or buggy server can push to a device.
 */
/** Engineering bound for one Skill package's unpacked bytes; storage is governed by the account pool. */
export const SKILL_SYNC_MAX_BYTES = 256 * 1024 * 1024;

/** Calls one Frely Cloud tool and returns its JSON result; a tool failure throws CloudToolError. */
export type CloudToolCaller = (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

export class CloudToolError extends Error {
  /**
   * `detail` is the server's own explanation when it gave one (a refusal that says when to ask again).
   * `fields` is the server's whole error object, so a refusal that carries more than a code — a
   * version_not_owned upgrade offer, an install-intent account mismatch — can be shown in full
   * instead of collapsing to the code (DESIGN §12).
   */
  constructor(readonly code: string, readonly detail?: string, readonly fields?: Readonly<Record<string, unknown>>) {
    super(`Frely Cloud call failed: ${code}${detail ? `. ${detail}` : ""}`);
    this.name = "CloudToolError";
  }
}

/** What the owner must approve, as separate fields (the server's `approval` object): a host reads the link and the code from here, never from a sentence. */
export interface Approval {
  readonly code: string;
  readonly url: string;
  readonly expiresAt?: string;
  readonly summary?: string;
  /** `repeat`: run the same command again unchanged. `repeat_with_approval_code`: once, with the approval code. */
  readonly then: "repeat" | "repeat_with_approval_code";
}

/** A Cloud call that needs the owner's approval first and was not approved while this command waited. Exit code 3. */
export class ApprovalRequiredError extends CloudToolError {
  constructor(code: string, readonly approval: Approval) {
    super(code);
    this.name = "ApprovalRequiredError";
  }
}

export class CloudItemError extends Error {
  constructor(readonly code: "input_invalid" | "item_invalid" | "unmanaged_item_exists" | "managed_item_modified" | "remote_mcp_owner_changed" | "preflight_not_ready", message: string) {
    super(message);
    this.name = "CloudItemError";
  }
}

/** The install preflight did not pass (missing or blocked requirements); nothing was installed. */
export class PreflightNotReadyError extends CloudItemError {
  constructor(readonly preflight: PreflightResult, installRef?: string) {
    super("preflight_not_ready", formatPreflight(preflight, { installing: true, ...(installRef ? { installRef } : {}) }));
    this.name = "PreflightNotReadyError";
  }
}

export interface ItemFile { readonly path: string; readonly contentBase64: string; readonly isScript: boolean; readonly sealed?: true }
interface ItemManifest { readonly id: string; readonly kind: "prompt" | "skill"; readonly slug: string; readonly displayName: string; readonly version: number; readonly semver?: string; readonly hasScripts: boolean; readonly premiumFileCount: number; readonly scanned: boolean; readonly capabilityManifest: SkillCapabilityManifest }

export interface CloudItemInstallResult {
  readonly id: string;
  readonly kind: "prompt" | "skill";
  readonly name: string;
  readonly version: number;
  /** The public semver of this version, when the item uses version lines (e.g. "1.0.3"). */
  readonly semver?: string;
  /** When the paid part needs a version line the account does not own: what is owned, what is needed, the upgrade price and where to buy. */
  readonly versionNotOwned?: { readonly ownedLines: readonly string[]; readonly requiredLine?: string; readonly upgradePriceUsd?: number; readonly buyUrl?: string };
  readonly path: string;
  readonly files: number;
  readonly premium: "installed" | "pass_required" | "none";
  readonly hasScripts: boolean;
  /** Paid scripts saved encrypted; they run through `frely item run` inside the command sandbox. */
  readonly sealedScripts: number;
  /** True for a Skill without a passing Frely scan: its files must be read before it is used. */
  readonly needsReview: boolean;
  /** True when Frely's automated scan passed for exactly this version, so the item is already marked reviewed. */
  readonly scanned: boolean;
  /** Where the Skill was also linked (or copied) for other agents, and what was skipped. */
  readonly links: readonly LinkOutcome[];
  /** The install preflight for this version's declared requirements, as it ran on this computer. */
  readonly preflight: PreflightResult;
  /** The item's slug: its folder name under skills-config, where the config wizard reads and writes. */
  readonly slug: string;
  /** The capability manifest this version declares, including its saved-data (config) fields. */
  readonly capabilityManifest: SkillCapabilityManifest;
}

/**
 * Install a download-install Prompt or Skill: the free part always, the paid
 * part when the account holds a pass. A Skill goes into the host's Skill
 * folder; a Prompt into `dir` (default: the current directory). Files are
 * written without execute permission, and a folder this command did not
 * create, or one edited since install, is never overwritten.
 *
 * Before the paid part is fetched or anything is written, the version's capability manifest is preflighted on this
 * computer (preflight.ts): a blocked or missing requirement refuses the install, so no pass is spent and the local
 * copy is untouched. Requirements only the user can confirm (an account, an unprobed id) need
 * `confirmRequirements`, unless this folder already accepted exactly this manifest.
 */
export async function installCloudItem(input: {
  /** An item id (older scripts) or, instead, `name` as `username/skill-name`; `version` pins an earlier version. */
  readonly skillId?: string;
  readonly name?: string;
  readonly version?: number;
  readonly call: CloudToolCaller;
  readonly host?: SkillHost;
  readonly scope?: SkillScope;
  readonly dir?: string;
  /** Install into exactly this folder (an update of a folder Frely already wrote), instead of the one `host`, `scope` and `dir` give. */
  readonly target?: string;
  readonly cwd?: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The user confirmed the requirements Frely cannot check automatically (accounts, unprobed ids). */
  readonly confirmRequirements?: boolean;
  readonly preflightDeps?: PreflightDeps;
}): Promise<CloudItemInstallResult> {
  if ((input.skillId === undefined) === (input.name === undefined)) throw new CloudItemError("input_invalid", "Give the item as username/skill-name.");
  if (input.skillId !== undefined && !CLOUD_SKILL_ID.test(input.skillId)) throw new CloudItemError("input_invalid", "Use the name shown in the marketplace, for example username/skill-name.");
  const pin = input.version === undefined ? {} : { version: input.version };
  const free = parseContent(await input.call("skills.install", { ...(input.skillId !== undefined ? { skillId: input.skillId } : { name: input.name }), ...pin, part: "free" }), input.skillId ?? null);
  // Everything after the first call names the item by the id Frely resolved, so a rename cannot make the parts disagree.
  const skillId = free.manifest.id;
  const { manifest } = free;
  const cwd = input.cwd ?? process.cwd();
  const home = input.home ?? homedir();
  // An item keeps the name its creator gave it, exactly like a Skill copied there by hand.
  // The folder carries the owner too (`username-name`), so two items with the same name from different owners can both be installed. An id-only install has no owner to name.
  const folder = input.name !== undefined ? installDirName(input.name) : manifest.slug;
  // A Skill installed straight into an agent's folder by an older version is updated in `.agents/skills`; the old folder becomes a link.
  const target = input.target !== undefined ? (manifest.kind === "skill" ? canonicalFolder(input.target, home) : resolve(input.target)) : manifest.kind === "skill"
    ? join(managedSkillRoot(input.host ?? "generic", input.scope ?? "global", resolve(cwd, input.scope === "project" ? input.dir ?? "." : "."), home), folder)
    : join(resolve(cwd, input.dir ?? "."), folder);
  const preflight = await runSkillPreflight(manifest.capabilityManifest, { home, ...(input.env ? { env: input.env } : {}), ...input.preflightDeps });
  const alreadyAccepted = await readInstall(target, home).catch(() => null)
    .then((record) => record !== null && record.itemId === skillId
      && JSON.stringify(record.capabilityManifest ?? null) === JSON.stringify(manifest.capabilityManifest));
  if (!preflightAllowsInstall(preflight, input.confirmRequirements === true || alreadyAccepted)) {
    throw new PreflightNotReadyError(preflight, input.name);
  }
  let files = free.files;
  let lease: SealedLease | null = null;
  let premium: CloudItemInstallResult["premium"] = "none";
  let versionNotOwned: CloudItemInstallResult["versionNotOwned"];
  if (free.manifest.premiumFileCount > 0) {
    try {
      const device = await loadOrCreateDeviceSealKey(input.env, input.home);
      const paid = parseContent(await input.call("skills.install", { skillId, ...pin, part: "premium", sealTo: device.publicKey }), skillId);
      files = [...files, ...paid.files];
      lease = paid.lease;
      premium = "installed";
    } catch (error) {
      if (!(error instanceof CloudToolError) || error.code !== "creator_pass_required") throw error;
      premium = "pass_required";
      // A version-buyout refusal says which line is missing and what the upgrade costs; keep it for the report.
      const fields = error.fields ?? {};
      if (fields.reason === "version_not_owned" || fields.requiredLine !== undefined || fields.ownedLines !== undefined) {
        versionNotOwned = {
          ownedLines: Array.isArray(fields.ownedLines) ? fields.ownedLines.filter((line): line is string => typeof line === "string") : [],
          ...(typeof fields.requiredLine === "string" ? { requiredLine: fields.requiredLine } : {}),
          ...(typeof fields.upgradePriceUsd === "number" ? { upgradePriceUsd: fields.upgradePriceUsd } : {}),
          ...(typeof fields.buyUrl === "string" ? { buyUrl: fields.buyUrl } : {}),
        };
      }
    }
  }
  const totalBytes = files.reduce((sum, file) => sum + Math.floor(file.contentBase64.length * 3 / 4), 0);
  if (totalBytes > SKILL_SYNC_MAX_BYTES) {
    throw new CloudItemError("item_invalid", `The item is ${totalBytes} bytes; one Skill package is bounded at ${SKILL_SYNC_MAX_BYTES} bytes unpacked. Nothing was written; the local copy is unchanged.`);
  }
  const placed = placeSealedScripts(files);
  const { linkOutcomes, ...written } = await writeItemFolder(target, manifest.id, manifest.kind, placed.files, home, manifest.version,
    { ...(input.host ? { host: input.host } : {}), capabilityManifest: manifest.capabilityManifest, ...(manifest.semver ? { itemSemver: manifest.semver } : {}) });
  if (lease !== null && placed.sealed > 0) {
    await writeLease(target, { skillId: manifest.id, version: manifest.version, lease });
    await copyIntoCopies(written.links ?? [], target, SEALED_LEASE_FILE);
  }
  // A passing scan is bound to this version's files on the server, so the local review is already done.
  const scanned = manifest.kind === "skill" && manifest.scanned;
  if (scanned) await writeInstall({ ...written, trustedDigest: filesDigest(written.files) }, home);
  // Installing a Skill the person had removed from the Teams' required list brings it back under the sync.
  await undismissRequiredItem(manifest.id, home).catch(() => undefined);
  return Object.freeze({
    id: manifest.id, kind: manifest.kind, name: manifest.displayName, version: manifest.version,
    ...(manifest.semver ? { semver: manifest.semver } : {}), ...(versionNotOwned ? { versionNotOwned } : {}),
    path: target, files: files.length, premium, hasScripts: manifest.hasScripts, sealedScripts: placed.sealed, needsReview: manifest.kind === "skill" && !scanned, scanned, links: linkOutcomes, preflight,
    slug: manifest.slug, capabilityManifest: manifest.capabilityManifest,
  });
}

export const SEALED_DIR = ".frely-sealed";
export const SEALED_LEASE_FILE = `${SEALED_DIR}/lease.json`;
export const sealedFilePath = (path: string): string => `${SEALED_DIR}/files/${path}.sealed`;

/** Each sealed script becomes its ciphertext under `.frely-sealed/files/` plus a plain placeholder at its own path. */
function placeSealedScripts(files: readonly ItemFile[]): { files: ItemFile[]; sealed: number } {
  const placed: ItemFile[] = [];
  let sealed = 0;
  for (const file of files) {
    if (file.sealed !== true) { placed.push(file); continue; }
    sealed += 1;
    placed.push({ path: sealedFilePath(file.path), contentBase64: file.contentBase64, isScript: false });
    const stub = stubFor(file.path);
    if (stub !== undefined) placed.push({ path: file.path, contentBase64: Buffer.from(stub).toString("base64"), isScript: true });
  }
  return { files: placed, sealed };
}

export interface SealedLeaseRecord { readonly skillId: string; readonly version: number; readonly lease: SealedLease }

/** Replaces the folder's lease; the lease is not part of the recorded file list, so a renewal never counts as an edit. */
export async function writeLease(folder: string, record: SealedLeaseRecord): Promise<void> {
  await atomicWrite(join(folder, SEALED_LEASE_FILE), Buffer.from(JSON.stringify({ format: 1, ...record })));
}

/** Remembers that the installed files of this version were reviewed, or reports whether they were. */
export async function trustCloudItem(folder: string, options: { readonly check?: boolean; readonly home?: string } = {}): Promise<{ readonly trusted: boolean }> {
  const home = options.home ?? homedir();
  const record = await readInstall(folder, home);
  if (!record) throw new CloudItemError("item_invalid", "This folder was not installed by frely item install.");
  const digest = filesDigest(record.files);
  if (options.check) return { trusted: record.trustedDigest === digest && await untouched(record) };
  await writeInstall({ ...record, trustedDigest: digest }, home);
  return { trusted: true };
}

function parseContent(value: Record<string, unknown>, skillId: string | null): { manifest: ItemManifest; files: ItemFile[]; lease: SealedLease | null } {
  const manifest = record(value.manifest);
  const premium = record(manifest?.premium);
  if (!manifest || typeof manifest.id !== "string" || !CLOUD_SKILL_ID.test(manifest.id) || (skillId !== null && manifest.id !== skillId) || (manifest.kind !== "prompt" && manifest.kind !== "skill")
    || typeof manifest.slug !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(manifest.slug)
    || typeof manifest.displayName !== "string" || !Number.isSafeInteger(manifest.version) || !Array.isArray(value.files) || value.files.length > MAX_FILES) {
    throw new CloudItemError("item_invalid", "Frely returned an invalid item.");
  }
  const scan = record(manifest.scan);
  const scanned = scan?.verdict === "pass" && typeof manifest.manifestDigest === "string" && scan.manifestDigest === manifest.manifestDigest;
  let total = 0;
  const files = value.files.map((raw) => {
    const file = record(raw);
    const sealed = file?.sealed === true;
    const content = sealed ? file?.sealedBase64 : file?.contentBase64;
    if (!file || typeof file.path !== "string" || typeof content !== "string") throw new CloudItemError("item_invalid", "Frely returned an invalid item file.");
    total += Math.floor(content.length * 3 / 4);
    const path = safeRelativePath(file.path);
    if (path === SEALED_DIR || path.startsWith(`${SEALED_DIR}/`)) throw new CloudItemError("item_invalid", "Frely returned an unsafe file path.");
    return { path, contentBase64: content, isScript: file.isScript === true, ...(sealed ? { sealed: true as const } : {}) };
  });
  if (total > SKILL_SYNC_MAX_BYTES) throw new CloudItemError("item_invalid", `The item is over the ${SKILL_SYNC_MAX_BYTES}-byte unpacked bound for one Skill package. Nothing was written; the local copy is unchanged.`);
  return {
    manifest: {
      id: manifest.id, kind: manifest.kind, slug: manifest.slug, displayName: manifest.displayName, version: manifest.version as number,
      ...(typeof manifest.semver === "string" && /^\d+\.\d+\.\d+/u.test(manifest.semver) ? { semver: manifest.semver } : {}),
      hasScripts: manifest.hasScripts === true, premiumFileCount: typeof premium?.fileCount === "number" ? premium.fileCount : 0, scanned,
      capabilityManifest: record(manifest.capabilityManifest),
    },
    files,
    lease: parseLease(manifest.lease),
  };
}

/** Item paths are canonical forward-slash relative paths on every platform; `join` maps them to the OS. */
export function safeRelativePath(path: string): string {
  const normalized = posix.normalize(path);
  if (!path || path.includes("\0") || path.includes("\\") || posix.isAbsolute(path) || win32.isAbsolute(path) || normalized.split("/").some((part) => part === ".." || part === "" || part === "." || part.includes(":"))) {
    throw new CloudItemError("item_invalid", "Frely returned an unsafe file path.");
  }
  return normalized;
}

/**
 * Writes the files of one item folder and records them. A folder that already
 * exists is replaced only when Frely wrote it for this same item and nothing in
 * it was edited since.
 */
export async function writeItemFolder(target: string, itemId: string, kind: InstallRecord["kind"], files: readonly ItemFile[], home: string, itemVersion?: number, options: { readonly host?: SkillHost; readonly capabilityManifest?: SkillCapabilityManifest; readonly source?: InstallRecord["source"]; readonly itemSemver?: string } = {}): Promise<InstallRecord & { readonly linkOutcomes: readonly LinkOutcome[] }> {
  await assertManagedSkillPath(join(target, "SKILL.md"));
  const exists = await lstat(target).then(() => true, (error: unknown) => { if (isAbsent(error)) return false; throw error; });
  const previous = exists ? await readInstall(target, home) : null;
  if (exists) {
    if (!previous || previous.itemId !== itemId) {
      throw new CloudItemError("unmanaged_item_exists", `A folder Frely did not install for this item already exists at ${target}. Move it away or install somewhere else.`);
    }
    for (const path of Object.keys(previous.files)) {
      const current = await readFile(join(target, safeRelativePath(path))).catch((error: unknown) => { if (isAbsent(error)) return null; throw error; });
      if (current !== null && hash(current) !== previous.files[path]) throw new CloudItemError("managed_item_modified", `${join(target, path)} was edited; refusing to overwrite it.`);
    }
  }
  const written: Record<string, string> = {};
  for (const file of files) {
    const content = Buffer.from(file.contentBase64, "base64");
    await atomicWrite(join(target, file.path), content);
    written[file.path] = hash(content);
  }
  // A Skill's one copy stays here; agents that do not read this folder get a link to it. Prompts are not Skills and are never linked.
  const linked = kind === "prompt" ? { links: [], outcomes: [] } : await linkSkill({
    canonical: target, home, ...(options.host ? { host: options.host } : {}),
    ...(previous?.links ? { previous: previous.links } : {}),
    ...(previous ? { previousFiles: previous.files } : {}),
    // The same Skill installed the way older versions did (straight into an agent's folder), untouched, gives way to the link.
    adopt: async (path) => {
      const old = await readInstall(path, home).catch(() => null);
      if (!old || old.itemId !== itemId || !await untouched(old)) return false;
      await deleteInstall(path, home);
      return true;
    },
  });
  const record: InstallRecord = { version: 1, kind, itemId, ...(itemVersion === undefined ? {} : { itemVersion }), ...(options.itemSemver ? { itemSemver: options.itemSemver } : {}), path: resolve(target), files: written, ...(linked.links.length > 0 ? { links: linked.links } : {}), ...(options.capabilityManifest === undefined ? {} : { capabilityManifest: options.capabilityManifest }), ...(options.source === undefined ? {} : { source: options.source }) };
  await writeInstall(record, home);
  return Object.freeze({ ...record, linkOutcomes: linked.outcomes });
}

async function atomicWrite(path: string, value: Buffer): Promise<void> {
  await assertManagedSkillPath(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await assertManagedSkillPath(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(value); await file.sync(); }
  finally { await file.close(); }
  let renamed = false;
  try { await assertManagedSkillPath(path); await rename(temporary, path); renamed = true; }
  finally { if (!renamed) await unlink(temporary).catch(() => undefined); }
}

function hash(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown): Record<string, unknown> | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function isAbsent(error: unknown): boolean { return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"; }

/** The version of an item Frely serves now, as the account sees it. */
export async function latestItemVersion(call: CloudToolCaller, skillId: string): Promise<number> {
  return (await latestItemVersionInfo(call, skillId)).version;
}

/** The current version and its public semver (when the item uses version lines). */
export async function latestItemVersionInfo(call: CloudToolCaller, skillId: string): Promise<{ readonly version: number; readonly semver?: string }> {
  const { manifest } = parseContent(await call("skills.install", { skillId, part: "free" }), skillId);
  return { version: manifest.version, ...(manifest.semver ? { semver: manifest.semver } : {}) };
}
