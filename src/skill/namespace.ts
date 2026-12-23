import { parseGithubRef, type GithubFetch, type GithubRef } from "./github-item.js";
import { ItemNotFoundError, type ResolvedItem } from "./resolve.js";

/**
 * Which namespace an install reference names. A full URL names its source outright (`github.com/...` is GitHub,
 * `frely.cloud/@owner/name` is Frely, with or without `https://`). A plain `owner/name` is resolved Frely first:
 * a Frely user/item wins, GitHub is only the fallback when Frely has no such item.
 */
export type InstallSource =
  | { readonly source: "github"; readonly ref: GithubRef }
  | { readonly source: "frely"; readonly name: string }
  | { readonly source: "plain"; readonly owner: string; readonly name: string; readonly version?: number };

const PLAIN = /^([A-Za-z0-9][A-Za-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?:@([1-9][0-9]{0,8}))?$/u;
const FRELY_URL = /^(?:https?:\/\/)?(?:[A-Za-z0-9-]+\.)?frely\.cloud\/@([A-Za-z0-9][A-Za-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9-]{0,63})(?:[/?#].*)?$/iu;

/** Parses an install reference's source, or null when it is neither a URL nor a plain `owner/name` (ids keep their own path). */
export function parseInstallSource(text: string): InstallSource | null {
  const github = parseGithubRef(text);
  if (github !== null) return { source: "github", ref: github };
  const frely = FRELY_URL.exec(text);
  if (frely) return { source: "frely", name: `${frely[1]}/${frely[2]}` };
  const plain = PLAIN.exec(text);
  if (plain) return { source: "plain", owner: plain[1]!, name: plain[2]!, ...(plain[3] ? { version: Number(plain[3]) } : {}) };
  return null;
}

export interface GithubUser { readonly id: string; readonly login: string }

const defaultFetch: GithubFetch = (url, accept) => fetch(url, { headers: { accept, "user-agent": "frely-cli" }, signal: AbortSignal.timeout(20_000), redirect: "error" });

/** The GitHub account with this login, or null when there is none or GitHub cannot be asked (rate limit, offline): unknown never warns. */
export async function probeGithubUser(owner: string, fetchFn: GithubFetch = defaultFetch): Promise<GithubUser | null> {
  const response = await fetchFn(`https://api.github.com/users/${encodeURIComponent(owner)}`, "application/vnd.github+json").catch(() => null);
  if (response === null || !response.ok) return null;
  const body = (await response.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
  if (body === null || typeof body.login !== "string" || (typeof body.id !== "number" && typeof body.id !== "string")) return null;
  return { id: String(body.id), login: body.login };
}

/** Whether a public Frely page exists for `owner/name`: true, false (404), or null when it cannot be told. */
export async function probeFrelyPublic(owner: string, name: string, fetchFn: GithubFetch = defaultFetch): Promise<boolean | null> {
  const response = await fetchFn(`https://frely.cloud/@${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, "text/html").catch(() => null);
  if (response === null) return null;
  if (response.ok) return true;
  return response.status === 404 ? false : null;
}

export type NamespaceDecision =
  | { readonly source: "frely"; readonly resolved: ResolvedItem; readonly warning?: string; readonly note?: string }
  | { readonly source: "github"; readonly ref: GithubRef; readonly commitSha: string; readonly note: string }
  | { readonly source: "unknown" };

export interface NamespaceDeps {
  /** Frely first: what the signed-in account sees, told the same-name GitHub account id when there is one. Null = server too old to say. */
  readonly resolveFrely: (name: string, githubOwnerId?: string) => Promise<ResolvedItem | null>;
  readonly probeUser: (owner: string) => Promise<GithubUser | null>;
  /** The repository's HEAD commit, or null when GitHub has no such public repository. */
  readonly probeRepo: (ref: GithubRef) => Promise<string | null>;
}

export class NamespaceNotFoundError extends Error {
  constructor(owner: string, name: string, detail?: string) {
    super(`No Skill named ${owner}/${name} on Frely, and no public GitHub repository ${owner}/${name} either (checked both).${detail ? ` ${detail}` : ""} Check the name, sign in if it is a private Frely item, or name the source outright: frely item install github:${owner}/${name} or frely item install https://frely.cloud/@${owner}/${name}.`);
    this.name = "NamespaceNotFoundError";
  }
}

/**
 * Resolves a plain `owner/name`: Frely first, GitHub only when Frely has no such item. When both namespaces have the
 * name, Frely wins and the result says how to force GitHub; when a same-name GitHub user exists and the Frely owner
 * has not bound that GitHub account, the result carries the same-name warning (bound owners do not warn).
 */
export async function resolveInstallNamespace(owner: string, name: string, version: number | undefined, deps: NamespaceDeps): Promise<NamespaceDecision> {
  const ref: GithubRef = { login: owner, repo: name };
  const githubUser = await deps.probeUser(owner);
  let resolved: ResolvedItem | null;
  try {
    resolved = await deps.resolveFrely(version === undefined ? `${owner}/${name}` : `${owner}/${name}@${version}`, githubUser?.id);
  } catch (error) {
    if (!(error instanceof ItemNotFoundError)) throw error;
    if (version !== undefined) throw new NamespaceNotFoundError(owner, name, `The @${version} version pin is Frely-only; for a GitHub ref use github:${owner}/${name}@<ref>.`);
    const commitSha = await deps.probeRepo(ref);
    if (commitSha === null) throw new NamespaceNotFoundError(owner, name);
    return { source: "github", ref, commitSha, note: `No Frely item named ${owner}/${name}; installing the GitHub repository ${owner}/${name} instead.` };
  }
  if (resolved === null) return { source: "unknown" };
  if (githubUser === null) return { source: "frely", resolved };
  const repoSha = version === undefined ? await deps.probeRepo(ref) : null;
  if (resolved.ownerGithubBound !== true) {
    return { source: "frely", resolved, warning: `Warning: 存在同名用户，请注意甄别，当前使用的是 Frely 用户的 (${owner}). A GitHub user named ${githubUser.login} also exists and this Frely user has not bound that GitHub account.${repoSha === null ? "" : ` To install the GitHub repository instead: frely item install github:${owner}/${name}.`}` };
  }
  return { source: "frely", resolved, ...(repoSha === null ? {} : { note: `Note: ${owner}/${name} also exists on GitHub; Frely takes priority. To install the GitHub one: frely item install github:${owner}/${name}.` }) };
}
