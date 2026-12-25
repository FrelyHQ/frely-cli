import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LinkRecord } from "./agent-links.js";
import { parseDismissed, parseLinks } from "./managed.js";
import type { SkillCapabilityManifest } from "./manifest-expansion.js";

/**
 * What Frely knows about a Skill or Prompt folder it wrote. It lives under the
 * Frely config directory, never inside the folder, so an installed Skill is
 * byte-for-byte what a person would have copied there by hand.
 */
/** Where an installed folder came from, when it is not a Frely marketplace item (a direct GitHub install). */
export interface InstallSource {
  readonly type: "github";
  readonly login: string;
  readonly repo: string;
  /** Subdirectory of the repository holding SKILL.md; absent for the repository root. */
  readonly path?: string;
  /** The ref the person asked for (branch, tag or commit); absent means the default branch. */
  readonly ref?: string;
  /** The exact commit installed. */
  readonly commit: string;
}

export interface InstallRecord {
  readonly version: 1;
  readonly kind: "skill" | "prompt" | "entry" | "mcp";
  readonly itemId: string;
  /** The version of the item that was installed, when known (folders installed by older versions of the CLI lack it). */
  readonly itemVersion?: number;
  /** The public semver installed, when the item uses version lines (e.g. "1.0.3"); the line is its major.minor. */
  readonly itemSemver?: string;
  readonly path: string;
  /** Relative path to SHA-256 of every file Frely wrote. */
  readonly files: Readonly<Record<string, string>>;
  /** Digest of `files` the user (or their agent) reviewed, if any. */
  readonly trustedDigest?: string;
  /** Links (or copies) of this folder in other agents' Skill folders. */
  readonly links?: readonly LinkRecord[];
  /** Link paths the person deleted; automatic link sync does not put them back (an install, update or `frely agent setup <id>` does). */
  readonly dismissedLinks?: readonly string[];
  /** The capability manifest of the installed version, as accepted at install; `frely item recheck` and `frely item run` preflight against it. Absent for folders installed before manifests were recorded. */
  readonly capabilityManifest?: SkillCapabilityManifest;
  /** Direct-install origin (GitHub), so `frely item update` can re-resolve the same ref. */
  readonly source?: InstallSource;
}

export function installsDir(home = homedir()): string { return join(home, ".config", "frely", "installs"); }
function recordFile(path: string, home: string): string { return join(installsDir(home), `${createHash("sha256").update(resolve(path)).digest("hex").slice(0, 32)}.json`); }

export function filesDigest(files: Readonly<Record<string, string>>): string {
  const lines = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, sha256]) => `${path}:${sha256}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export async function readInstall(path: string, home = homedir()): Promise<InstallRecord | null> {
  const text = await readFile(recordFile(path, home), "utf8").catch((error: unknown) => { if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null; throw error; });
  return text === null ? null : parse(text, resolve(path));
}

export async function writeInstall(record: InstallRecord, home = homedir()): Promise<void> {
  const target = recordFile(record.path, home);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(`${JSON.stringify({ ...record, path: resolve(record.path) }, null, 2)}\n`); await file.sync(); }
  finally { await file.close(); }
  let renamed = false;
  try { await rename(temporary, target); renamed = true; }
  finally { if (!renamed) await unlink(temporary).catch(() => undefined); }
}

export async function deleteInstall(path: string, home = homedir()): Promise<void> {
  await unlink(recordFile(path, home)).catch((error: unknown) => { if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error; });
}

export async function listInstalls(home = homedir()): Promise<InstallRecord[]> {
  const names = await readdir(installsDir(home)).catch(() => [] as string[]);
  const records: InstallRecord[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const text = await readFile(join(installsDir(home), name), "utf8").catch(() => null);
    const record = text === null ? null : parse(text, null);
    if (record) records.push(record);
  }
  return records;
}

/** True when every file Frely wrote is still there, unchanged. */
export async function untouched(record: InstallRecord): Promise<boolean> {
  for (const [path, sha256] of Object.entries(record.files)) {
    const content = await readFile(join(record.path, path)).catch(() => null);
    if (content === null || createHash("sha256").update(content).digest("hex") !== sha256) return false;
  }
  return true;
}

function parse(text: string, expectedPath: string | null): InstallRecord | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  const item = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const files = item?.files !== null && typeof item?.files === "object" && !Array.isArray(item?.files) ? item.files as Record<string, unknown> : null;
  if (!item || !files || item.version !== 1 || !["skill", "prompt", "entry", "mcp"].includes(String(item.kind)) || typeof item.itemId !== "string" || typeof item.path !== "string") return null;
  if (expectedPath !== null && item.path !== expectedPath) return null;
  if (!Object.values(files).every((entry) => typeof entry === "string")) return null;
  return Object.freeze({ version: 1, kind: item.kind as InstallRecord["kind"], itemId: item.itemId, path: item.path, files: files as Record<string, string>, ...(Number.isSafeInteger(item.itemVersion) ? { itemVersion: item.itemVersion as number } : {}), ...(typeof item.itemSemver === "string" && item.itemSemver ? { itemSemver: item.itemSemver } : {}), ...(typeof item.trustedDigest === "string" ? { trustedDigest: item.trustedDigest } : {}), ...(parseLinks(item.links).length > 0 ? { links: parseLinks(item.links) } : {}), ...(parseDismissed(item.dismissedLinks).length > 0 ? { dismissedLinks: parseDismissed(item.dismissedLinks) } : {}), ...(item.capabilityManifest === null || (typeof item.capabilityManifest === "object" && !Array.isArray(item.capabilityManifest)) ? { capabilityManifest: item.capabilityManifest as SkillCapabilityManifest } : {}), ...(parseSource(item.source) ? { source: parseSource(item.source)! } : {}) });
}

function parseSource(value: unknown): InstallSource | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.type !== "github" || typeof item.login !== "string" || typeof item.repo !== "string" || typeof item.commit !== "string") return null;
  return Object.freeze({ type: "github" as const, login: item.login, repo: item.repo, ...(typeof item.path === "string" && item.path ? { path: item.path } : {}), ...(typeof item.ref === "string" && item.ref ? { ref: item.ref } : {}), commit: item.commit });
}
