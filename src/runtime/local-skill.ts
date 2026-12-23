import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { pathProtection } from "./protected-paths.js";

/**
 * Device-local Agent Skills (local skill mechanism, P0).
 *
 * Skills already on this computer — the owner's global `~/.agents/skills/*`
 * and each registered workspace's `.agents/skills/*` (plus, for a `cwd`
 * inside a workspace, every `.agents/skills` on the way up to the workspace
 * root) — are listed and read through the `local_skill` tool so a remote
 * agent follows the same instructions a local agent would. Skill content is
 * guidance data only: reading one never widens what the connection may do,
 * and `scripts/` files are listed by name, never executed here.
 *
 * Who may see what is decided per request by the relay envelope
 * (`localSkillAccess`) plus the workspace registry:
 * - project skills follow the connection's read access to that workspace,
 *   i.e. the workspace must be registered on this device (the same set the
 *   `read` tool serves); anything else fails closed.
 * - global skills need `localSkillAccess.global === "owner-default"`. The
 *   field is absent on older relays and then means "off", exactly like
 *   `localMcps` (a new exposure must not switch itself on), so revoking
 *   takes effect on the next request.
 * - a skill directory may be a symlink (ego-browser links into
 *   `~/.local/share/ego/...`). The resolved target must contain `SKILL.md`
 *   and must not land on a protected path (`protected-paths.ts`). The owner
 *   may resolve a project skill outside its workspace; a shared/team
 *   (non-owner) connection may not. Owner-ness comes from
 *   `localSkillAccess.owner` when the relay sends it and otherwise defaults
 *   to `global === "owner-default"` (the relay only offers the owner's
 *   global skills to the owner), which fails closed for shared connections.
 *
 * For the workspace-skills merge on the relay (four sources: device-global,
 * device-project, frely-global, frely-workspace) this side only reports
 * facts: the capability report carries `localSkillMeta` (name, one-line
 * description capped at LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT, scope
 * `device-global`|`device-project`, and the workspace root for project
 * skills) next to the legacy name lists, and list/read entries carry the
 * same `deviceScope`. The legacy `global`|`project` scope values keep
 * working everywhere; `device-global`|`device-project` are accepted as
 * read selectors. Priority/shadowing between the four sources is decided
 * by the relay; here project still shadows global and same-rank duplicates
 * stay ambiguous (see `read`).
 *
 * The owner can hide skills locally in
 * `~/.config/frely/mcp-v1/local-skills.json` as `{ "disabled": [...] }`,
 * where an entry is a bare name (everywhere), `global|<name>`, or
 * `project|<workspace>|<project>|<name>`. A skill whose frontmatter sets
 * `disable-model-invocation: true` is likewise never listed or read.
 */

export const LOCAL_SKILL_LIST_LIMIT = 64;
export const LOCAL_SKILL_FILE_LIMIT = 256 * 1024;
export const LOCAL_SKILL_DESCRIPTION_LIMIT = 512;
/** Hard cap (code points) for a description in the capability report; the frame is 4 KB, so this is tighter than the list cap. */
export const LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT = 256;
/** Description caps the capability fit steps through before it drops meta entries (see fitLocalSkillCapabilities). */
const CAPABILITY_DESCRIPTION_FIT_STEPS = [128, 64];
const FRONTMATTER_LIMIT = 64 * 1024;
const FILES_LIMIT = 128;
const FILES_DEPTH_LIMIT = 4;
const SCAN_ENTRIES_LIMIT = 512;

export type LocalSkillScope = "global" | "project";

/** The relay's four-source scope names for the two device sources; reported as `deviceScope`, accepted as a read selector. */
export type LocalSkillDeviceScope = "device-global" | "device-project";

/** A read scope as callers may spell it: legacy `global`|`project`, or the four-source `device-global`|`device-project`. */
export type LocalSkillScopeInput = LocalSkillScope | LocalSkillDeviceScope;

export function deviceScopeOf(scope: LocalSkillScope): LocalSkillDeviceScope {
  return scope === "global" ? "device-global" : "device-project";
}

/** Map a caller-spelled scope to the legacy value; undefined stays undefined, anything else is refused. */
export function normalizeLocalSkillScope(scope: string | undefined): LocalSkillScope | undefined {
  if (scope === undefined || scope === "global" || scope === "project") return scope;
  if (scope === "device-global") return "global";
  if (scope === "device-project") return "project";
  throw new LocalSkillError("skill_forbidden", `scope must be one of global, project, device-global, device-project; got ${JSON.stringify(scope)}.`);
}

/** Relay envelope field (`device/protocol.ts`); absent means global skills are off. */
export interface LocalSkillAccess {
  global: "owner-default" | "off";
  /** True only for the owner's own connection. Absent: derived from `global` (see module note). */
  owner?: boolean;
}

export type LocalSkillErrorCode =
  | "skill_not_found"
  | "skill_ambiguous"
  | "skill_disabled"
  | "skill_forbidden"
  | "skill_path_escape"
  | "skill_too_large";

export class LocalSkillError extends Error {
  constructor(readonly code: LocalSkillErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "LocalSkillError";
  }
}

export interface LocalSkillEntry {
  name: string;
  description: string;
  version?: string;
  bootstrap?: true;
  scope: LocalSkillScope;
  /** `scope` in the relay's four-source vocabulary (`device-global`|`device-project`); additive, `scope` keeps its legacy values. */
  deviceScope: LocalSkillDeviceScope;
  /** Absolute workspace root (project skills only). */
  workspace?: string;
  /** Absolute directory holding `.agents/skills` (project skills only; the workspace root itself for root skills). */
  project?: string;
  /** A nearer / project skill of the same name wins by default; this one is still readable when named exactly. */
  shadowed?: true;
  /** Sub-files by relative name (`references/*.md`, `scripts/*`, ...), readable via `path`. Names only; nothing runs. */
  files: string[];
}

export interface LocalSkillListResult {
  skills: LocalSkillEntry[];
  truncated?: true;
}

export interface LocalSkillReadResult {
  name: string;
  scope: LocalSkillScope;
  deviceScope: LocalSkillDeviceScope;
  workspace?: string;
  project?: string;
  path: string;
  content: string;
}

/** What one request may see: the registered workspaces (registration order) and the envelope access. */
export interface LocalSkillContext {
  workspaces: readonly string[];
  access?: LocalSkillAccess | undefined;
}

/** One device skill as reported to the relay in the capability frame: identity and index text only, never the body. */
export interface LocalSkillCapabilityMeta {
  name: string;
  /** One line (whitespace collapsed), at most LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT code points; may be shorter after frame fitting. */
  description: string;
  scope: LocalSkillDeviceScope;
  /** Absolute workspace root (device-project only). */
  workspace?: string;
}

/** Presence report for the capability frame: legacy name lists plus the meta index over the same skills, in the same order. */
export interface LocalSkillCapabilityNames {
  localSkills: string[];
  localProjectSkills: Record<string, string[]>;
  localSkillMeta: LocalSkillCapabilityMeta[];
}

export interface LocalSkillListArgs {
  cwd?: string | undefined;
}

export interface LocalSkillReadArgs {
  name: string;
  cwd?: string | undefined;
  scope?: LocalSkillScopeInput | undefined;
  workspace?: string | undefined;
  project?: string | undefined;
  path?: string | undefined;
}

export interface LocalSkillHubOptions {
  /** Defaults to `~/.agents/skills`. */
  globalSkillsDir?: string;
  /** Defaults to `~/.config/frely/mcp-v1/local-skills.json` (XDG-aware, like the other mcp-v1 state). */
  denylistPath?: string;
  /** Test seam for the protected-path check; defaults to `pathProtection().readBlocked`. */
  isProtected?: (path: string) => boolean;
  log?: (message: string) => void;
}

export function localSkillDenylistPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely", "mcp-v1", "local-skills.json");
}

export function globalSkillsDir(): string {
  return join(homedir(), ".agents", "skills");
}

/** The qualified identity used by the denylist and in ambiguity errors. */
export function qualifiedSkillId(entry: Pick<LocalSkillEntry, "scope" | "workspace" | "project" | "name">): string {
  return entry.scope === "global" ? `global|${entry.name}` : `project|${entry.workspace}|${entry.project}|${entry.name}`;
}

interface Candidate {
  entry: LocalSkillEntry;
  /** Resolved skill directory (symlinks followed). */
  dir: string;
  /** Lower wins: cwd-chain depth, then workspace root, then global. */
  rank: number;
  /** Set when the skill exists but must not be listed or read; the value is the error a read answers. */
  blocked?: LocalSkillErrorCode;
  blockedReason?: string;
}

interface ScanSource {
  scope: LocalSkillScope;
  skillsDir: string;
  workspace?: string;
  project?: string;
  rank: number;
}

export class LocalSkillHub {
  constructor(private readonly options: LocalSkillHubOptions = {}) {}

  /** `local_skill` action=list. With `cwd`, only that project's chain plus global skills; without, every workspace root plus global. */
  async list(args: LocalSkillListArgs, context: LocalSkillContext): Promise<LocalSkillListResult> {
    const candidates = await this.collect(args.cwd, context);
    const visible = candidates.filter((candidate) => !candidate.blocked);
    markShadowed(visible);
    visible.sort(compareCandidates);
    const skills = visible.slice(0, LOCAL_SKILL_LIST_LIMIT).map((candidate) => candidate.entry);
    return { skills, ...(visible.length > skills.length ? { truncated: true as const } : {}) };
  }

  /** `local_skill` action=read: `SKILL.md` by default, or one sub-file via `path`, strictly inside the skill directory. */
  async read(args: LocalSkillReadArgs, context: LocalSkillContext): Promise<LocalSkillReadResult> {
    if (!args.name || typeof args.name !== "string") throw new LocalSkillError("skill_not_found", "name is required.");
    const selectorScope = normalizeLocalSkillScope(args.scope);
    if (selectorScope === "global" && (args.workspace !== undefined || args.project !== undefined)) {
      throw new LocalSkillError("skill_forbidden", "scope=global (device-global) cannot be combined with workspace or project; drop one of them.");
    }
    const candidates = await this.collect(args.cwd, context, { ...args, scope: selectorScope });
    const named = candidates.filter((candidate) => candidate.entry.name === args.name);
    const visible = named.filter((candidate) => !candidate.blocked);
    if (visible.length === 0) {
      const blocked = named[0];
      if (blocked?.blocked) throw new LocalSkillError(blocked.blocked, blocked.blockedReason ?? `Skill ${JSON.stringify(args.name)} is not available on this connection.`);
      throw new LocalSkillError("skill_not_found", `No local skill named ${JSON.stringify(args.name)} is visible on this connection. Call local_skill with action=list${args.cwd ? " and the same cwd" : ""} to see what is available.`);
    }
    const best = Math.min(...visible.map((candidate) => candidate.rank));
    const winners = visible.filter((candidate) => candidate.rank === best);
    if (winners.length > 1) {
      const ids = winners.map((candidate) => qualifiedSkillId(candidate.entry)).sort();
      throw new LocalSkillError("skill_ambiguous", `Skill ${JSON.stringify(args.name)} exists in more than one place at the same priority: ${ids.join(", ")}. Read it again with scope, workspace and/or project naming exactly one, or pass the cwd of the project you are working in.`);
    }
    const winner = winners[0]!;
    const path = args.path ?? "SKILL.md";
    const content = await this.readSkillFile(winner, path);
    const { name, scope, deviceScope, workspace, project } = winner.entry;
    return { name, scope, deviceScope, ...(workspace ? { workspace } : {}), ...(project ? { project } : {}), path, content };
  }

  /**
   * Presence names plus the meta index for the capability report: global
   * skills and, per workspace root (registration order), project skills.
   * Nested projects are not enumerated. Owner view: symlink targets outside
   * the workspace count, but disabled, denylisted and protected skills never
   * advertise. Meta order mirrors the name lists (global by name, then each
   * workspace in registration order by name) so frame fitting truncates a
   * deterministic suffix; meta names match the name lists exactly.
   */
  async capabilityNames(workspaces: readonly string[]): Promise<LocalSkillCapabilityNames> {
    const context: LocalSkillContext = { workspaces, access: { global: "owner-default", owner: true } };
    const candidates = await this.collect(undefined, context);
    const visible = candidates.filter((c) => !c.blocked);
    const localSkills = sortedNames(visible.filter((c) => c.entry.scope === "global"));
    const localProjectSkills: Record<string, string[]> = {};
    const localSkillMeta: LocalSkillCapabilityMeta[] = capabilityMeta(visible.filter((c) => c.entry.scope === "global"));
    for (const workspace of await canonicalWorkspaces(workspaces)) {
      const project = visible.filter((c) => c.entry.scope === "project" && c.entry.workspace === workspace);
      localProjectSkills[workspace] = sortedNames(project);
      localSkillMeta.push(...capabilityMeta(project));
    }
    return { localSkills, localProjectSkills, localSkillMeta };
  }

  // ------------------------------------------------------------------ scan

  private async collect(cwd: string | undefined, context: LocalSkillContext, read?: Omit<LocalSkillReadArgs, "scope"> & { scope?: LocalSkillScope | undefined }): Promise<Candidate[]> {
    const workspaces = await canonicalWorkspaces(context.workspaces);
    const access = context.access;
    const globalAllowed = access?.global === "owner-default";
    const owner = access?.owner ?? globalAllowed;
    const sources: ScanSource[] = [];

    // An exact workspace/project selector narrows the scan to that one place;
    // an unregistered workspace is refused rather than scanned (fail closed).
    const selectorWorkspace = read?.workspace === undefined ? undefined : await canonical(read.workspace);
    if (selectorWorkspace !== undefined && !workspaces.includes(selectorWorkspace)) {
      throw new LocalSkillError("skill_forbidden", `Workspace ${JSON.stringify(read!.workspace)} is not registered on this device, so its skills are not readable on this connection.`);
    }
    const selectorProject = read?.project === undefined ? undefined
      : await canonical(isAbsolute(read.project) ? read.project : join(selectorWorkspace ?? workspaces[0] ?? "", read.project));

    if (read?.scope !== "global") {
      if (selectorProject !== undefined) {
        const workspace = selectorWorkspace ?? workspaces.find((root) => within(root, selectorProject));
        if (workspace === undefined) {
          throw new LocalSkillError("skill_forbidden", `Project ${JSON.stringify(read!.project)} is not inside a workspace registered on this device.`);
        }
        sources.push({ scope: "project", skillsDir: join(selectorProject, ".agents", "skills"), workspace, project: selectorProject, rank: 0 });
      } else if (selectorWorkspace !== undefined) {
        sources.push({ scope: "project", skillsDir: join(selectorWorkspace, ".agents", "skills"), workspace: selectorWorkspace, project: selectorWorkspace, rank: 0 });
      } else if (cwd !== undefined) {
        sources.push(...await cwdChain(cwd, workspaces));
      } else {
        for (const workspace of workspaces) {
          sources.push({ scope: "project", skillsDir: join(workspace, ".agents", "skills"), workspace, project: workspace, rank: 0 });
        }
      }
    }
    if (read?.scope !== "project" && selectorWorkspace === undefined && selectorProject === undefined) {
      // Global skills sit below every project layer. When the envelope keeps
      // them off they are not scanned at all, so a read cannot even confirm
      // that a global skill of that name exists.
      if (globalAllowed) {
        sources.push({ scope: "global", skillsDir: this.options.globalSkillsDir ?? globalSkillsDir(), rank: sources.length === 0 ? 0 : Math.max(...sources.map((s) => s.rank)) + 1 });
      } else if (read?.scope === "global") {
        throw new LocalSkillError("skill_forbidden", "Global skills are not available on this connection.");
      }
    }

    const denylist = await this.loadDenylist();
    const isProtected = this.options.isProtected ?? pathProtection().readBlocked;
    const candidates: Candidate[] = [];
    for (const source of sources) {
      candidates.push(...await this.scanSource(source, { owner, denylist, isProtected }));
    }
    return candidates;
  }

  private async scanSource(
    source: ScanSource,
    policy: { owner: boolean; denylist: ReadonlySet<string> | null; isProtected: (path: string) => boolean },
  ): Promise<Candidate[]> {
    let names: string[];
    try {
      names = (await readdir(source.skillsDir)).sort();
    } catch {
      return [];
    }
    const candidates: Candidate[] = [];
    for (const dirName of names.slice(0, SCAN_ENTRIES_LIMIT)) {
      if (dirName.startsWith(".")) continue;
      const candidate = await this.scanSkill(source, dirName, policy).catch(() => null);
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  private async scanSkill(
    source: ScanSource,
    dirName: string,
    policy: { owner: boolean; denylist: ReadonlySet<string> | null; isProtected: (path: string) => boolean },
  ): Promise<Candidate | null> {
    const entryPath = join(source.skillsDir, dirName);
    // Symlink entries are welcome; the resolved target decides. A target on
    // a protected path, or (for a shared connection) outside the workspace,
    // is refused before anything inside it is read.
    const dir = await realpath(entryPath).catch(() => null);
    if (dir === null) return null;
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) return null;
    const base: LocalSkillEntry = {
      name: dirName,
      description: "",
      scope: source.scope,
      deviceScope: deviceScopeOf(source.scope),
      ...(source.workspace ? { workspace: source.workspace } : {}),
      ...(source.project ? { project: source.project } : {}),
      files: [],
    };
    const blocked = (code: LocalSkillErrorCode, reason: string): Candidate => ({ entry: base, dir, rank: source.rank, blocked: code, blockedReason: reason });
    if (policy.isProtected(dir)) return blocked("skill_forbidden", `Skill ${JSON.stringify(dirName)} resolves to a protected path and is not readable.`);
    if (source.scope === "project" && !policy.owner && source.workspace && !within(source.workspace, dir)) {
      return blocked("skill_forbidden", `Skill ${JSON.stringify(dirName)} resolves outside its workspace; shared connections may only read project skills that stay inside the workspace.`);
    }
    const skillFile = join(dir, "SKILL.md");
    const skillReal = await realpath(skillFile).catch(() => null);
    if (skillReal === null || !within(dir, skillReal)) return null; // No SKILL.md, or it links out of the skill directory: not a skill here.
    if (policy.isProtected(skillReal)) return blocked("skill_forbidden", `Skill ${JSON.stringify(dirName)} resolves to a protected path and is not readable.`);
    const head = await readHead(skillReal, FRONTMATTER_LIMIT);
    if (head === null) return null;
    const front = parseFrontmatter(head);
    const name = validSkillName(front.name) ?? validSkillName(dirName);
    if (name === undefined) return null;
    const entry: LocalSkillEntry = {
      ...base,
      name,
      description: [...(front.description ?? "")].slice(0, LOCAL_SKILL_DESCRIPTION_LIMIT).join(""),
      ...(front.version ? { version: front.version } : {}),
      ...(front.bootstrap ? { bootstrap: true as const } : {}),
      files: await listSkillFiles(dir),
    };
    const candidate: Candidate = { entry, dir, rank: source.rank };
    if (front.disableModelInvocation) {
      return { ...candidate, blocked: "skill_disabled", blockedReason: `Skill ${JSON.stringify(name)} sets disable-model-invocation and must not be invoked by a model.` };
    }
    if (policy.denylist === null) {
      return { ...candidate, blocked: "skill_disabled", blockedReason: "The owner's local skill configuration is unreadable, so local skills are disabled until it is fixed." };
    }
    if (policy.denylist.has(name) || policy.denylist.has(dirName) || policy.denylist.has(qualifiedSkillId(entry))) {
      return { ...candidate, blocked: "skill_disabled", blockedReason: `Skill ${JSON.stringify(name)} is disabled by the owner on this device.` };
    }
    return candidate;
  }

  /** Owner denylist; `null` when the file exists but cannot be understood (fail closed). */
  private async loadDenylist(): Promise<ReadonlySet<string> | null> {
    const path = this.options.denylistPath ?? localSkillDenylistPath();
    // Not a credential file (no secrets in it), so a plain read: the owner may
    // create it with any editor. Unreadable or oversized still fails closed.
    let raw: string;
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > 64 * 1024) throw new Error("denylist is not a small file");
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return new Set();
      this.options.log?.(`local skill denylist unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    try {
      const value = JSON.parse(raw) as { disabled?: unknown };
      if (!Array.isArray(value.disabled) || !value.disabled.every((item) => typeof item === "string")) throw new Error("disabled must be a string array");
      return new Set(value.disabled);
    } catch (error) {
      this.options.log?.(`local skill denylist unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  // ------------------------------------------------------------------ read

  private async readSkillFile(candidate: Candidate, path: string): Promise<string> {
    if (!path || path.includes("\0") || isAbsolute(path)) {
      throw new LocalSkillError("skill_path_escape", `path must be a relative file inside the skill, such as "SKILL.md" or "references/guide.md".`);
    }
    const target = resolve(candidate.dir, path);
    if (!within(candidate.dir, target)) {
      throw new LocalSkillError("skill_path_escape", `path ${JSON.stringify(path)} leaves the skill directory.`);
    }
    const real = await realpath(target).catch(() => null);
    if (real === null) throw new LocalSkillError("skill_not_found", `Skill ${JSON.stringify(candidate.entry.name)} has no file ${JSON.stringify(path)}. Its files are: ${candidate.entry.files.join(", ") || "SKILL.md"}.`);
    if (!within(candidate.dir, real)) {
      throw new LocalSkillError("skill_path_escape", `path ${JSON.stringify(path)} links outside the skill directory.`);
    }
    const isProtected = this.options.isProtected ?? pathProtection().readBlocked;
    if (isProtected(real)) throw new LocalSkillError("skill_forbidden", `path ${JSON.stringify(path)} resolves to a protected path and is not readable.`);
    const info = await stat(real).catch(() => null);
    if (!info?.isFile()) throw new LocalSkillError("skill_not_found", `path ${JSON.stringify(path)} is not a file in skill ${JSON.stringify(candidate.entry.name)}.`);
    if (info.size > LOCAL_SKILL_FILE_LIMIT) {
      throw new LocalSkillError("skill_too_large", `path ${JSON.stringify(path)} is ${info.size} bytes; a skill file may be at most ${LOCAL_SKILL_FILE_LIMIT} bytes.`);
    }
    return readFile(real, "utf8");
  }
}

/**
 * Fit the presence names and meta index into the capability frame: the relay
 * drops a report over 4 KB whole, so fields are kept in a deterministic order
 * (global in dictionary order, then workspaces in registration order) until
 * `budgetBytes` — the room left in the frame for these fields — runs out.
 * `localSkill: 1` always rides along, and the legacy name lists keep their
 * exact pre-meta fitting: meta is enrichment, so it yields first (descriptions
 * shorten through CAPABILITY_DESCRIPTION_FIT_STEPS, then entries drop from the
 * end of the order) and names only drop once no meta is left. Either kind of
 * loss is flagged (`localSkillMetaTruncated` / `localSkillsTruncated`); a
 * relay that sees the meta flag must treat the index as partial and fetch the
 * full one with `local_skill` action=list. Callers without meta (older code
 * paths, tests) get the name-only report unchanged.
 */
export function fitLocalSkillCapabilities(
  names: { localSkills: string[]; localProjectSkills: Record<string, string[]>; localSkillMeta?: LocalSkillCapabilityMeta[] },
  budgetBytes: number,
): Record<string, unknown> {
  const keptGlobal = [...names.localSkills];
  const keptProject: Record<string, string[]> = {};
  for (const [workspace, projectNames] of Object.entries(names.localProjectSkills)) keptProject[workspace] = [...projectNames];
  const keptMeta = names.localSkillMeta?.map((meta) => ({ ...meta }));
  let namesTruncated = false;
  let metaTruncated = false;
  const report = (): Record<string, unknown> => ({
    localSkill: 1,
    localSkills: keptGlobal,
    localProjectSkills: keptProject,
    ...(keptMeta ? { localSkillMeta: keptMeta } : {}),
    ...(metaTruncated ? { localSkillMetaTruncated: true } : {}),
    ...(namesTruncated ? { localSkillsTruncated: true } : {}),
  });
  const size = () => Buffer.byteLength(JSON.stringify(report()));
  // Shorten every description before dropping any entry: an index that still
  // names every skill with a shorter description beats a partial index.
  for (const cap of CAPABILITY_DESCRIPTION_FIT_STEPS) {
    if (size() <= budgetBytes || !keptMeta?.some((meta) => [...meta.description].length > cap)) continue;
    for (const meta of keptMeta) meta.description = [...meta.description].slice(0, cap).join("");
    metaTruncated = true;
  }
  while (size() > budgetBytes) {
    if (keptMeta && keptMeta.length > 0) {
      keptMeta.pop();
      metaTruncated = true;
      continue;
    }
    // Drop names from the end of the deterministic order (last workspace's
    // last name first, global names last) until the fields fit the budget.
    namesTruncated = true;
    const workspaces = Object.keys(keptProject);
    const lastWorkspace = workspaces[workspaces.length - 1];
    if (lastWorkspace !== undefined && keptProject[lastWorkspace]!.length > 0) keptProject[lastWorkspace]!.pop();
    else if (lastWorkspace !== undefined && workspaces.length > 1) delete keptProject[lastWorkspace];
    else if (keptGlobal.length > 0) keptGlobal.pop();
    else if (lastWorkspace !== undefined) delete keptProject[lastWorkspace];
    else break;
  }
  return report();
}

/** Meta entries for one source group: deduped by name (first in name, then description order), capped like the name lists. */
function capabilityMeta(candidates: Candidate[]): LocalSkillCapabilityMeta[] {
  const byName = new Map<string, LocalSkillCapabilityMeta>();
  const sorted = [...candidates].sort((a, b) =>
    compareText(a.entry.name, b.entry.name) || compareText(a.entry.description, b.entry.description));
  for (const candidate of sorted) {
    const { name, description, deviceScope, workspace } = candidate.entry;
    if (byName.has(name)) continue;
    const oneLine = description.replace(/\s+/gu, " ").trim();
    byName.set(name, {
      name,
      description: [...oneLine].slice(0, LOCAL_SKILL_CAPABILITY_DESCRIPTION_LIMIT).join(""),
      scope: deviceScope,
      ...(workspace ? { workspace } : {}),
    });
  }
  return [...byName.values()].slice(0, LOCAL_SKILL_LIST_LIMIT);
}

// -------------------------------------------------------------------- helpers

function sortedNames(candidates: Candidate[]): string[] {
  return [...new Set(candidates.map((candidate) => candidate.entry.name))].sort().slice(0, LOCAL_SKILL_LIST_LIMIT);
}

function markShadowed(candidates: Candidate[]): void {
  for (const candidate of candidates) {
    if (candidates.some((other) => other !== candidate && other.entry.name === candidate.entry.name && other.rank < candidate.rank)) {
      candidate.entry.shadowed = true;
    }
  }
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return a.rank - b.rank
    || compareText(a.entry.workspace ?? "", b.entry.workspace ?? "")
    || compareText(a.entry.project ?? "", b.entry.project ?? "")
    || compareText(a.entry.name, b.entry.name);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when `path` is `base` itself or inside it (both already canonical). */
function within(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function canonical(path: string): Promise<string> {
  const absolute = resolve(path);
  return realpath(absolute).catch(() => absolute);
}

async function canonicalWorkspaces(workspaces: readonly string[]): Promise<string[]> {
  const roots: string[] = [];
  for (const workspace of workspaces) {
    const root = await canonical(workspace);
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

/** `.agents/skills` at `cwd` and each ancestor up to the containing workspace root, nearest first. */
async function cwdChain(cwd: string, workspaces: string[]): Promise<ScanSource[]> {
  const absolute = isAbsolute(cwd) ? cwd : join(workspaces[0] ?? homedir(), cwd);
  const start = await canonical(absolute);
  // The deepest registered root containing cwd owns the chain (nested workspaces win, as in workspace-router).
  const root = workspaces.filter((workspace) => within(workspace, start)).sort((a, b) => b.length - a.length)[0];
  if (root === undefined) {
    throw new LocalSkillError("skill_forbidden", `cwd ${JSON.stringify(cwd)} is not inside a workspace registered on this device, so no project skills are readable for it.`);
  }
  const sources: ScanSource[] = [];
  let dir = start;
  for (let rank = 0; ; rank++) {
    sources.push({ scope: "project", skillsDir: join(dir, ".agents", "skills"), workspace: root, project: dir, rank });
    if (dir === root) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return sources;
}

function validSkillName(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  if (!name || name.length > 128 || /[\s/\\\0-\x1f\x7f]/u.test(name)) return undefined;
  return name;
}

interface Frontmatter {
  name?: string | undefined;
  description?: string | undefined;
  version?: string | undefined;
  bootstrap: boolean;
  disableModelInvocation: boolean;
}

/** Only the frontmatter fields the mechanism uses; `version`/`bootstrap` may sit under `metadata:` (ego-browser does). */
function parseFrontmatter(head: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(head);
  let data: unknown = null;
  try { data = match === null ? null : parse(match[1]!); } catch { data = null; }
  const record = data !== null && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const metadata = record.metadata !== null && typeof record.metadata === "object" && !Array.isArray(record.metadata)
    ? record.metadata as Record<string, unknown> : {};
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() !== "" ? value.trim()
      : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
  const flag = (value: unknown): boolean => value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
  return {
    name: text(record.name),
    description: text(record.description),
    version: text(record.version) ?? text(metadata.version),
    bootstrap: flag(record.bootstrap) || flag(metadata.bootstrap),
    disableModelInvocation: flag(record["disable-model-invocation"]),
  };
}

async function readHead(path: string, limit: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Sub-file relative names, sorted and capped. Symlinked directories are not descended into. */
async function listSkillFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    if (files.length >= FILES_LIMIT || depth > FILES_DEPTH_LIMIT) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => compareText(a.name, b.name))) {
      if (files.length >= FILES_LIMIT) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(current, entry.name), rel, depth + 1);
      else if (rel !== "SKILL.md") files.push(rel);
    }
  };
  await walk(dir, "", 0);
  return files.sort();
}

