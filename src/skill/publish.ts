import { createHash } from "node:crypto";
import { crc32, deflateRawSync } from "node:zlib";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { CloudItemError, type CloudToolCaller } from "./cloud-item.js";
import { parseFrelySkillIdentity, type FrelySkillIdentity } from "./frely-identity.js";

/**
 * Engineering bounds for one package upload (relay `CLOUD_SKILL_PRIVATE_LIMITS`); checked here so a package fails before it is uploaded.
 * There is no per-Skill size limit: the stored bytes count into the account's unified storage pool (storage.bytes:
 * Free 10 MiB, Pro 200 MiB, Team 4000 MiB) and the server refuses a version that would grow the pool past its limit.
 * A Skill that is opened to the profile, a Team or everyone must fit 64 files, 64 KiB per file, 128 KiB in total and
 * 256 KiB zipped: the server decides, and its message is shown as it is.
 */
export const PUBLISH_LIMITS = Object.freeze({
  maxFiles: 2048, maxFileBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024, maxZipBytes: 64 * 1024 * 1024,
});

export interface PublishLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxZipBytes: number;
}

/** Deterministic content hash of a package: sha256 over each sorted path and its bytes. Sync echo suppression and the relay's contentHash share it. */
export function contentHashOfFiles(files: readonly { readonly path: string; readonly content: Buffer }[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(file.path); hash.update("\0"); hash.update(file.content); hash.update("\0");
  }
  return hash.digest("hex");
}
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;
/** Never part of a published Skill: project configuration, caches and dependency trees stay on the author's computer. */
const EXCLUDED_NAMES = new Set(["skills-config", "node_modules", "__MACOSX"]);

export interface PackagedSkill {
  readonly files: readonly { readonly path: string; readonly content: Buffer }[];
  readonly name: string;
  readonly description: string | undefined;
  readonly totalBytes: number;
  /** The `metadata.frely` identity SKILL.md declares, or null when it declares none. */
  readonly identity: FrelySkillIdentity | null;
  /** Parsed `config.schema.json` at the Skill root (the manifest.config source), or undefined when absent. */
  readonly configSchema: Record<string, unknown> | undefined;
}

/**
 * The publish denylist, mirroring the relay gate (`assertCloudSkillPackagePublishable` in friday-relay) so a package
 * carrying real user configuration fails here, before any request: any file under `_raw/`, any `*.local.yaml` /
 * `*.local.yml` (the private/secret config layers), and any text file containing an identity-number-shaped string.
 * The error names the offending path, never the number. `skills-config/` is excluded from the package above instead
 * of refused, as before; sync-skill-repo's `publish --frely` refuses its presence outright.
 */
const IDENTITY_NUMBER = /(?<![0-9A-Za-z])([0-9]{6})((?:19|20)[0-9]{2})(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])[0-9]{3}[0-9Xx](?![0-9A-Za-z])/gu;
const IDENTITY_REGION_PREFIXES = new Set([
  "11", "12", "13", "14", "15", "21", "22", "23", "31", "32", "33", "34", "35", "36", "37",
  "41", "42", "43", "44", "45", "46", "50", "51", "52", "53", "54", "61", "62", "63", "64", "65", "71", "81", "82",
]);

function containsIdentityNumber(text: string): boolean {
  for (const match of text.matchAll(IDENTITY_NUMBER)) {
    const [, region, year, month, day] = match;
    if (!IDENTITY_REGION_PREFIXES.has(region!.slice(0, 2))) continue;
    const birth = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (birth.getUTCFullYear() !== Number(year) || birth.getUTCMonth() !== Number(month) - 1 || birth.getUTCDate() !== Number(day)) continue;
    if (birth.getTime() > Date.now()) continue;
    return true;
  }
  return false;
}

export function assertPackagePublishable(files: readonly { readonly path: string; readonly content: Buffer }[]): void {
  for (const file of files) {
    const segments = file.path.toLowerCase().split("/");
    if (segments.includes("_raw")) {
      throw new CloudItemError("input_invalid", `The package contains ${file.path}: raw working data (_raw/) must not be published.`);
    }
    const name = segments[segments.length - 1]!;
    if (name.endsWith(".local.yaml") || name.endsWith(".local.yml")) {
      throw new CloudItemError("input_invalid", `The package contains ${file.path}: local config files (*.local.yaml) hold private data and must not be published.`);
    }
  }
  for (const file of files) {
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(file.content); } catch { continue; }
    if (text.includes("\0")) continue;
    if (containsIdentityNumber(text)) {
      throw new CloudItemError("input_invalid", `The file ${file.path} contains a string shaped like a Chinese resident identity number; remove personal data from the package before publishing.`);
    }
  }
}

/** `config.schema.json` at the Skill root, embedded verbatim as manifest.config; the relay validates it strictly. */
function readConfigSchema(files: readonly { readonly path: string; readonly content: Buffer }[]): Record<string, unknown> | undefined {
  const file = files.find((entry) => entry.path === "config.schema.json");
  if (file === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(file.content.toString("utf8")); } catch {
    throw new CloudItemError("input_invalid", "config.schema.json is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as Record<string, unknown>).fields)) {
    throw new CloudItemError("input_invalid", "config.schema.json must be an object with a 'fields' list (the manifest.config declaration).");
  }
  return parsed as Record<string, unknown>;
}

export interface PublishedItem {
  readonly installName: string;
  readonly version: number;
  readonly created: boolean;
  readonly unchanged: boolean;
  readonly hasScripts: boolean;
  readonly fileCount: number;
  readonly notices: readonly string[];
  /** Sync publish only: the base was stale, so the relay kept the overwritten version for rollback. */
  readonly conflict: { readonly preservedVersion?: number; readonly baseVersion?: number; readonly sourceDevice?: string } | null;
}

/** Sync metadata a device auto-publish carries, so the relay orders by its version sequence and can mark conflicts. */
export interface PublishSyncMetadata {
  readonly baseVersion: number | null;
  readonly sourceDevice: { readonly id: string | null; readonly name: string };
  readonly contentHash: string;
  readonly channel: "stable" | "beta";
}

/** Reads a Skill folder into the files that get published: dotfiles, `skills-config`, `node_modules` and symlinks are never included. */
export async function packageSkillFolder(folder: string, limits: PublishLimits = PUBLISH_LIMITS): Promise<PackagedSkill> {
  const root = resolve(folder);
  const info = await lstat(root).catch(() => null);
  if (info === null || !info.isDirectory()) throw new CloudItemError("input_invalid", `${folder} is not a folder.`);
  const files: { path: string; content: Buffer }[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (entry.name.startsWith(".") || EXCLUDED_NAMES.has(entry.name)) continue;
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new CloudItemError("input_invalid", `${path} is a symbolic link; replace it with the real file before publishing.`);
      if (entry.isDirectory()) await walk(join(directory, entry.name), path);
      else if (entry.isFile()) files.push({ path, content: await readFile(join(directory, entry.name)) });
    }
  };
  await walk(root, "");
  const entry = files.find((file) => file.path === "SKILL.md");
  if (entry === undefined) throw new CloudItemError("input_invalid", "The folder has no SKILL.md at its top level.");
  const totalBytes = files.reduce((sum, file) => sum + file.content.length, 0);
  if (files.length > limits.maxFiles) throw new CloudItemError("input_invalid", `The Skill has ${files.length} files; the limit is ${limits.maxFiles}.`);
  const big = files.find((file) => file.content.length > limits.maxFileBytes);
  if (big !== undefined) throw new CloudItemError("input_invalid", `${big.path} is ${big.content.length} bytes; a file may be at most ${limits.maxFileBytes}.`);
  if (totalBytes > limits.maxTotalBytes) throw new CloudItemError("input_invalid", `The Skill is ${totalBytes} bytes in total; the limit is ${limits.maxTotalBytes}.`);
  assertPackagePublishable(files);
  const skillMarkdown = entry.content.toString("utf8");
  const { name, description } = readFrontmatter(skillMarkdown);
  return { files, name, description, totalBytes, identity: parseFrelySkillIdentity(skillMarkdown), configSchema: readConfigSchema(files) };
}

function readFrontmatter(text: string): { name: string; description: string | undefined } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  let data: unknown;
  try { data = match === null ? null : parse(match[1]!); } catch { data = null; }
  const record = data !== null && typeof data === "object" ? data as Record<string, unknown> : null;
  if (record === null || typeof record.name !== "string" || record.name.trim() === "") throw new CloudItemError("input_invalid", "SKILL.md needs frontmatter with a name.");
  return { name: record.name.trim(), description: typeof record.description === "string" && record.description.trim() !== "" ? record.description.trim() : undefined };
}

/** A zip archive of the files (deflate, fixed timestamp), readable by any unzip tool. */
export function buildZip(files: readonly { readonly path: string; readonly content: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const dosTime = 0, dosDate = (1 << 5) | 1; // 1980-01-01 00:00: the archive is reproducible
  for (const file of files) {
    const name = Buffer.from(file.path, "utf8");
    const data = deflateRawSync(file.content);
    const crc = crc32(file.content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(file.content.length, 22); local.writeUInt16LE(name.length, 26);
    parts.push(local, name, data);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(8, 10);
    head.writeUInt16LE(dosTime, 12); head.writeUInt16LE(dosDate, 14); head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20); head.writeUInt32LE(file.content.length, 24); head.writeUInt16LE(name.length, 28); head.writeUInt32LE(offset, 42);
    central.push(head, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** A `--premium` entry is an exact file or a folder prefix ending in `/`; it must match something in the package. */
function checkPremiumPaths(premium: readonly string[], files: readonly { readonly path: string }[]): void {
  for (const entry of premium) {
    if (entry === "SKILL.md") throw new CloudItemError("input_invalid", "SKILL.md is always free: it tells the agent how to fetch the paid part.");
    const matches = entry.endsWith("/") ? files.some((file) => file.path.startsWith(entry)) : files.some((file) => file.path === entry);
    if (!matches) throw new CloudItemError("input_invalid", `--premium ${entry} matches no file of the package.`);
  }
}

/**
 * Publishes a Skill folder as a new version of `slug` (default: the `metadata.frely` ref slug, else the SKILL.md
 * name; an explicit slug that disagrees with the declared ref is refused). The same slug again is a new version.
 * The capability manifest sent is `input.manifest` (requires/permissions, from `--manifest`) with `config` taken
 * verbatim from the Skill root `config.schema.json` when present; with neither, no manifest is sent and the
 * previous version's declaration is kept by the relay.
 */
export async function publishSkillFolder(input: { readonly folder: string; readonly slug?: string; readonly premium?: readonly string[]; readonly manifest?: Record<string, unknown>; readonly packaged?: PackagedSkill; readonly limits?: PublishLimits; readonly sync?: PublishSyncMetadata; readonly call: CloudToolCaller }): Promise<PublishedItem & { readonly slug: string }> {
  const limits = input.limits ?? PUBLISH_LIMITS;
  const packaged = input.packaged ?? await packageSkillFolder(input.folder, limits);
  if (packaged.identity !== null && input.slug !== undefined && input.slug !== packaged.identity.slug) {
    throw new CloudItemError("input_invalid", `SKILL.md declares metadata.frely.ref ${packaged.identity.ref}, so this Skill publishes as slug "${packaged.identity.slug}", not "${input.slug}".`);
  }
  const slug = input.slug ?? packaged.identity?.slug ?? packaged.name;
  if (!SLUG.test(slug)) throw new CloudItemError("input_invalid", `The slug "${slug}" must be 1-40 lowercase letters, digits or hyphens; pass --slug <slug>.`);
  const premium = input.premium ?? [];
  checkPremiumPaths(premium, packaged.files);
  const zip = buildZip(packaged.files);
  if (zip.length > limits.maxZipBytes) throw new CloudItemError("input_invalid", `The package is ${zip.length} bytes zipped; the limit is ${limits.maxZipBytes}.`);
  const manifest = packaged.configSchema === undefined && input.manifest === undefined
    ? undefined
    : { ...(input.manifest ?? {}), ...(packaged.configSchema === undefined ? {} : { config: packaged.configSchema }) };
  const result = await input.call("skills.publish", {
    kind: "skill", slug, displayName: packaged.name.slice(0, 120),
    ...(packaged.description === undefined ? {} : { description: packaged.description.slice(0, 1000) }),
    packageBase64: zip.toString("base64"), ...(premium.length === 0 ? {} : { premiumPaths: premium }),
    ...(manifest === undefined ? {} : { manifest }),
    ...(input.sync === undefined ? {} : {
      baseVersion: input.sync.baseVersion,
      sourceDevice: input.sync.sourceDevice,
      contentHash: input.sync.contentHash,
      channel: input.sync.channel,
    }),
  });
  const installName = typeof result.installName === "string" ? result.installName : slug;
  const rawConflict = result.conflict !== null && typeof result.conflict === "object" && !Array.isArray(result.conflict)
    ? result.conflict as Record<string, unknown> : null;
  const conflict = rawConflict !== null || result.conflicted === true
    ? {
        ...(typeof rawConflict?.preservedVersion === "number" ? { preservedVersion: rawConflict.preservedVersion } : {}),
        ...(typeof rawConflict?.baseVersion === "number" ? { baseVersion: rawConflict.baseVersion }
          : input.sync?.baseVersion != null ? { baseVersion: input.sync.baseVersion } : {}),
        ...(typeof rawConflict?.sourceDevice === "string" ? { sourceDevice: rawConflict.sourceDevice } : {}),
      }
    : null;
  return {
    slug, installName, version: Number(result.version), created: result.created === true, unchanged: result.unchanged === true,
    hasScripts: result.hasScripts === true, fileCount: Number(result.fileCount ?? packaged.files.length),
    notices: Array.isArray(result.notices) ? result.notices.filter((value): value is string => typeof value === "string") : [],
    conflict,
  };
}

