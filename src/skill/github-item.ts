import { installDirName, managedSkillRoot, type SkillHost, type SkillScope } from "./managed.js";
import type { LinkOutcome } from "./agent-links.js";
import { CloudItemError, safeRelativePath, SKILL_SYNC_MAX_BYTES, writeItemFolder, type ItemFile } from "./cloud-item.js";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { join, resolve } from "node:path";

/** Same limits as every other item: the unpacked engineering bound on one Skill download, checked before anything is fetched or written. */
const MAX_FILES = 512;
const MAX_TOTAL_BYTES = SKILL_SYNC_MAX_BYTES;
const FETCH_TIMEOUT_MS = 20_000;
const SHA = /^[0-9a-f]{40}$/u;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;
const REPO = /^[A-Za-z0-9._-]{1,100}$/u;

export type GithubFetch = (url: string, accept: string) => Promise<Response>;

/** A direct GitHub Skill reference: `github:<owner>/<repo>[/<path>][@<ref>]` or a github.com URL. */
export interface GithubRef {
  readonly login: string;
  readonly repo: string;
  /** Subdirectory holding SKILL.md; absent for the repository root. */
  readonly path?: string;
  /** Branch, tag or commit; absent means the default branch. */
  readonly ref?: string;
}

const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;

function validPath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\\"));
}

/** Parses a direct GitHub reference, or returns null when the text is not one. A malformed github: reference is an error, never a marketplace name. */
export function parseGithubRef(text: string): GithubRef | null {
  let rest: string | null = null;
  let urlRef: string | undefined;
  let urlPath: string | undefined;
  if (/^github:/iu.test(text)) rest = text.slice("github:".length).replace(/^\/\//u, "");
  else {
    const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+))?)?\/?$/iu.exec(text);
    if (!url) return null;
    rest = `${url[1]}/${url[2]}`;
    urlRef = url[3] ? decodeURIComponent(url[3]) : undefined;
    urlPath = url[4] ? url[4].split("/").map(decodeURIComponent).join("/") : undefined;
  }
  const at = rest.lastIndexOf("@");
  const ref = urlRef ?? (at > 0 ? rest.slice(at + 1) : undefined);
  const body = at > 0 && urlRef === undefined ? rest.slice(0, at) : rest;
  const parts = body.split("/");
  const [login, repo, ...tail] = parts;
  const path = urlPath ?? (tail.length > 0 ? tail.join("/") : undefined);
  if (!login || !repo || !LOGIN.test(login) || !REPO.test(repo) || repo === "." || repo === ".."
    || (path !== undefined && !validPath(path))
    || (ref !== undefined && (!REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")))) {
    throw new CloudItemError("input_invalid", "Use github:<owner>/<repo>[/<path>][@<ref>] or https://github.com/<owner>/<repo>[/tree/<ref>/<path>].");
  }
  return Object.freeze({ login, repo, ...(path ? { path } : {}), ...(ref ? { ref } : {}) });
}

/** Resolves a branch, tag or commit to the exact commit SHA, straight from GitHub. `git ls-remote` first: the unauthenticated API allows only 60 requests an hour per address, which a shared proxy exhausts. */
export async function resolveGithubCommit(ref: GithubRef, fetchFn?: GithubFetch): Promise<string> {
  if (ref.ref && SHA.test(ref.ref)) return ref.ref;
  if (fetchFn === undefined) {
    const sha = await new Promise<string | null>((resolvePromise) => {
      execFile("git", ["ls-remote", `https://github.com/${ref.login}/${ref.repo}.git`, ref.ref ?? "HEAD"], { timeout: FETCH_TIMEOUT_MS }, (error, stdout) => {
        const first = error ? "" : stdout.trim().split(/\s+/u)[0] ?? "";
        resolvePromise(SHA.test(first) ? first : null);
      });
    });
    if (sha) return sha;
  }
  const get = fetchFn ?? defaultFetch;
  const url = `https://api.github.com/repos/${encodeURIComponent(ref.login)}/${encodeURIComponent(ref.repo)}/commits/${encodeURIComponent(ref.ref ?? "HEAD")}`;
  const response = await get(url, "application/vnd.github+json").catch(() => { throw new CloudItemError("item_invalid", "GitHub could not be reached."); });
  if (!response.ok) throw new CloudItemError("item_invalid", `GitHub did not resolve ${ref.login}/${ref.repo}${ref.ref ? `@${ref.ref}` : ""} (status ${response.status}). The repository may be private or the ref may not exist.`);
  const body = (await response.json()) as { sha?: unknown };
  if (typeof body.sha !== "string" || !SHA.test(body.sha)) throw new CloudItemError("item_invalid", "GitHub returned an invalid commit.");
  return body.sha;
}

const defaultFetch: GithubFetch = (url, accept) => fetch(url, { headers: { accept, "user-agent": "frely-cli" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "error" });

export interface GithubItemInstallResult {
  readonly id: string;
  readonly name: string;
  readonly commit: string;
  readonly license: string | null;
  readonly path: string;
  readonly files: number;
  readonly hasScripts: boolean;
  /** Always true: Frely does not scan files it does not hold. */
  readonly needsReview: true;
  readonly links: readonly LinkOutcome[];
  readonly source: { readonly type: "github"; readonly login: string; readonly repo: string; readonly path?: string; readonly ref?: string; readonly commit: string };
}

/**
 * Installs a listed public GitHub Skill at the exact commit Frely's page shows. Frely only says which repository and commit; the files come
 * straight from GitHub (two hosts, both fixed here), so Frely stores and forwards nothing. The commit is never replaced by a newer one.
 */
export async function installGithubItem(input: {
  readonly login: string; readonly repo: string; readonly commitSha: string; readonly license: string | null; readonly hasScripts?: boolean;
  readonly path?: string; readonly ref?: string; readonly target?: string;
  readonly host?: SkillHost; readonly scope?: SkillScope; readonly dir?: string; readonly cwd?: string; readonly home?: string; readonly fetch?: GithubFetch;
}): Promise<GithubItemInstallResult> {
  const { login, repo, commitSha } = input;
  if (!LOGIN.test(login) || !REPO.test(repo) || repo === "." || repo === ".." || !SHA.test(commitSha)) throw new CloudItemError("item_invalid", "Frely returned an invalid GitHub Skill.");
  const get = input.fetch ?? defaultFetch;
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(login)}/${encodeURIComponent(repo)}/git/trees/${commitSha}?recursive=1`;
  const treeResponse = await get(treeUrl, "application/vnd.github+json").catch(() => null);
  if (treeResponse === null || !treeResponse.ok) {
    // The API is rate-limited (60/hour unauthenticated) or unreachable: the same commit as a tarball from codeload needs no API quota.
    return installFromTarball(input, get);
  }
  const tree = (await treeResponse.json()) as { truncated?: unknown; tree?: Array<{ path?: unknown; type?: unknown; mode?: unknown; size?: unknown }> };
  if (tree.truncated === true || !Array.isArray(tree.tree)) throw new CloudItemError("item_invalid", "This repository is too large to install. Clone it yourself.");
  // Files only: no symlinks, no submodules, no repository metadata. Sizes come from the list, so limits hold before anything is downloaded.
  const prefix = input.path ? `${input.path}/` : "";
  const entries = (tree.tree.filter((entry) => entry.type === "blob" && entry.mode !== "120000" && typeof entry.path === "string"
    && !(entry.path as string).split("/").some((part) => part === ".git" || part === ".github")
    && (prefix === "" || (entry.path as string).startsWith(prefix))) as Array<{ path: string; size?: number }>)
    .map((entry) => ({ path: entry.path.slice(prefix.length), size: entry.size, fullPath: entry.path }));
  const total = entries.reduce((sum, entry) => sum + (typeof entry.size === "number" ? entry.size : 0), 0);
  if (entries.length > MAX_FILES || total > MAX_TOTAL_BYTES) throw new CloudItemError("item_invalid", `This repository is too large to install (limit ${MAX_FILES} files, ${MAX_TOTAL_BYTES} bytes). Nothing was downloaded or written. Clone it yourself.`);
  if (!entries.some((entry) => entry.path === "SKILL.md")) throw new CloudItemError("item_invalid", input.path ? `No SKILL.md in ${input.path} of ${login}/${repo}.` : "This repository has no SKILL.md at its root.");

  for (const entry of entries) safeRelativePath(entry.path);
  const files: ItemFile[] = [];
  let downloaded = 0;
  for (const entry of entries) {
    const path = entry.path;
    const url = `https://raw.githubusercontent.com/${encodeURIComponent(login)}/${encodeURIComponent(repo)}/${commitSha}/${entry.fullPath.split("/").map(encodeURIComponent).join("/")}`;
    const response = await get(url, "application/octet-stream").catch(() => { throw new CloudItemError("item_invalid", "GitHub could not be reached."); });
    if (!response.ok) throw new CloudItemError("item_invalid", `GitHub did not return ${path} (status ${response.status}).`);
    const content = Buffer.from(await response.arrayBuffer());
    downloaded += content.length;
    if (downloaded > MAX_TOTAL_BYTES) throw new CloudItemError("item_invalid", "This repository is over the ${MAX_TOTAL_BYTES}-byte bound for one Skill download. Nothing was written. Clone it yourself.");
    files.push({ path, contentBase64: content.toString("base64"), isScript: false });
  }

  const home = input.home ?? homedir();
  const cwd = input.cwd ?? process.cwd();
  const name = `github-${login.toLowerCase()}/${repo.toLowerCase()}${input.path ? `-${input.path.split("/").pop()!.toLowerCase()}` : ""}`;
  const target = input.target ?? join(managedSkillRoot(input.host ?? "generic", input.scope ?? "global", resolve(cwd, input.scope === "project" ? input.dir ?? "." : "."), home), installDirName(name));
  const itemId = `github:${login.toLowerCase()}/${repo.toLowerCase()}${input.path ? `/${input.path}` : ""}`;
  const hasScripts = input.hasScripts ?? files.some((file) => /(^|\/)scripts\//u.test(file.path) || /\.(?:sh|bash|zsh|py|js|mjs|ts|rb|pl|ps1|bat|cmd)$/iu.test(file.path));
  const written = await writeItemFolder(target, itemId, "skill", files, home, undefined, { ...(input.host ? { host: input.host } : {}),
    source: { type: "github", login, repo, ...(input.path ? { path: input.path } : {}), ...(input.ref ? { ref: input.ref } : {}), commit: commitSha } });
  return Object.freeze({ id: itemId, name, commit: commitSha, license: input.license, path: target, files: files.length, hasScripts, needsReview: true as const, links: written.linkOutcomes, source: { type: "github" as const, login, repo, ...(input.path ? { path: input.path } : {}), ...(input.ref ? { ref: input.ref } : {}), commit: commitSha } });
}

/** Downloads the commit tarball from codeload.github.com and installs the same folder the tree path would. */
async function installFromTarball(input: Parameters<typeof installGithubItem>[0], get: GithubFetch): Promise<GithubItemInstallResult> {
  const { login, repo, commitSha } = input;
  const url = `https://codeload.github.com/${encodeURIComponent(login)}/${encodeURIComponent(repo)}/tar.gz/${commitSha}`;
  const response = await get(url, "application/x-gzip").catch(() => { throw new CloudItemError("item_invalid", "GitHub could not be reached."); });
  if (!response.ok) throw new CloudItemError("item_invalid", `GitHub did not return commit ${commitSha.slice(0, 7)} of ${login}/${repo} (status ${response.status}). The repository may have been deleted or made private.`);
  const packed = Buffer.from(await response.arrayBuffer());
  if (packed.length > MAX_TOTAL_BYTES) throw new CloudItemError("item_invalid", "This repository is too large to install. Clone it yourself.");
  let tar: Buffer;
  try { tar = gunzipSync(packed, { maxOutputLength: MAX_TOTAL_BYTES + 1024 * 1024 }); }
  catch { throw new CloudItemError("item_invalid", "This repository is too large to install, or its archive is damaged. Clone it yourself."); }
  const prefix = input.path ? `${input.path}/` : "";
  const files: ItemFile[] = [];
  let total = 0;
  let longName: string | null = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (from: number, length: number) => header.subarray(from, from + length).toString("utf8").replace(/\0.*$/su, "");
    const size = Number.parseInt(text(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 48);
    const name = longName ?? (text(345, 155) ? `${text(345, 155)}/${text(0, 100)}` : text(0, 100));
    longName = null;
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = body.toString("utf8").replace(/\0.*$/su, ""); continue; }
    if (type === "x" || type === "g") {
      const pax = /(?:^|\n)\d+ path=([^\n]+)/u.exec(body.toString("utf8"));
      if (pax) longName = pax[1]!;
      continue;
    }
    if (type !== "0" && type !== "\0") continue; // files only: no symlinks, no submodules, no directories
    const slash = name.indexOf("/");
    const inRepo = slash >= 0 ? name.slice(slash + 1) : "";
    if (!inRepo || inRepo.split("/").some((part) => part === ".git" || part === ".github")) continue;
    if (prefix !== "" && !inRepo.startsWith(prefix)) continue;
    const path = safeRelativePath(inRepo.slice(prefix.length));
    total += size;
    if (files.length + 1 > MAX_FILES || total > MAX_TOTAL_BYTES) throw new CloudItemError("item_invalid", `This repository is too large to install (limit ${MAX_FILES} files, ${MAX_TOTAL_BYTES} bytes). Nothing was written. Clone it yourself.`);
    files.push({ path, contentBase64: Buffer.from(body).toString("base64"), isScript: false });
  }
  if (!files.some((file) => file.path === "SKILL.md")) throw new CloudItemError("item_invalid", input.path ? `No SKILL.md in ${input.path} of ${login}/${repo}.` : "This repository has no SKILL.md at its root.");
  const home = input.home ?? homedir();
  const cwd = input.cwd ?? process.cwd();
  const name = `github-${login.toLowerCase()}/${repo.toLowerCase()}${input.path ? `-${input.path.split("/").pop()!.toLowerCase()}` : ""}`;
  const target = input.target ?? join(managedSkillRoot(input.host ?? "generic", input.scope ?? "global", resolve(cwd, input.scope === "project" ? input.dir ?? "." : "."), home), installDirName(name));
  const itemId = `github:${login.toLowerCase()}/${repo.toLowerCase()}${input.path ? `/${input.path}` : ""}`;
  const hasScripts = input.hasScripts ?? files.some((file) => /(^|\/)scripts\//u.test(file.path) || /\.(?:sh|bash|zsh|py|js|mjs|ts|rb|pl|ps1|bat|cmd)$/iu.test(file.path));
  const written = await writeItemFolder(target, itemId, "skill", files, home, undefined, { ...(input.host ? { host: input.host } : {}),
    source: { type: "github", login, repo, ...(input.path ? { path: input.path } : {}), ...(input.ref ? { ref: input.ref } : {}), commit: commitSha } });
  return Object.freeze({ id: itemId, name, commit: commitSha, license: input.license, path: target, files: files.length, hasScripts, needsReview: true as const, links: written.linkOutcomes,
    source: { type: "github" as const, login, repo, ...(input.path ? { path: input.path } : {}), ...(input.ref ? { ref: input.ref } : {}), commit: commitSha } });
}
