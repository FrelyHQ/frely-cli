import { runtimeInfo } from "../runtime-info.js";
import type { Installation } from "./installation.js";

/** Where one standalone release can be downloaded; tried in order, each verified on its own. */
export type ReleaseSource =
  | { kind: "github"; baseUrl: string }
  /** The same executable as an npm package tarball holding `package/frely[.exe]` and its `.sha256`. */
  | { kind: "npm"; registry: string; tarballUrl: string };
export interface Release { version: string; sources?: ReleaseSource[] }

const GITHUB_RELEASES = "https://github.com/FrelyHQ/frely-cli/releases/download";
/** npmmirror is the China CDN of npmjs; both carry @frelyhq/cli-<target>. */
const REGISTRY_GRACE_MS = 1500;
export const NPM_REGISTRIES = ["https://registry.npmmirror.com", "https://registry.npmjs.org"];
export function platformPackage(asset = standaloneAsset()): string {
  return `@frelyhq/cli-${asset.replace(/^frely-/u, "").replace(/\.exe$/u, "")}`;
}
/** The application bundle as an npm package: the same file for every platform. */
export const APP_PACKAGE = "@frelyhq/cli-app";
export function appSources(version: string): ReleaseSource[] {
  return NPM_REGISTRIES.map((registry) => ({ kind: "npm" as const, registry, tarballUrl: `${registry}/${APP_PACKAGE}/-/${APP_PACKAGE.split("/")[1]}-${version}.tgz` }));
}
export function releaseSources(version: string, asset = standaloneAsset()): ReleaseSource[] {
  const name = platformPackage(asset);
  return [
    { kind: "github", baseUrl: `${GITHUB_RELEASES}/v${version}` },
    ...NPM_REGISTRIES.map((registry) => ({ kind: "npm" as const, registry, tarballUrl: `${registry}/${name}/-/${name.split("/")[1]}-${version}.tgz` })),
  ];
}

/** GitHub answered, but not with a stable published release: a real error, never a reason to try another source. */
class ReleaseRejected extends Error {}

/** Why a lookup failed, short enough for one line: timeouts and the network error code (ECONNRESET, ENOTFOUND...) are what tell the networks apart. */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${error.message} (${code})` : error.message;
}

async function githubLatest(request: typeof fetch): Promise<string> {
  const response = await request("https://api.github.com/repos/FrelyHQ/frely-cli/releases/latest", {
    headers: { accept: "application/json", "user-agent": "frely-cli" },
    signal: AbortSignal.timeout(4000), redirect: "error",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 1024 * 1024) throw new Error("metadata too large");
  const data = JSON.parse(text) as Record<string, unknown>;
  if (data.draft !== false || data.prerelease !== false) throw new ReleaseRejected("GitHub release is not a stable published release.");
  try { return stableVersion(String(data.tag_name).replace(/^v/u, "")); } catch (error) { throw new ReleaseRejected((error as Error).message); }
}

/** Fetches registry metadata, following a few https redirects (some China edges redirect) but never leaving https. */
async function registryJson(request: typeof fetch, url: string): Promise<unknown> {
  const signal = AbortSignal.timeout(10000);
  for (let hops = 0; hops < 3; hops++) {
    if (new URL(url).protocol !== "https:") throw new Error("registry redirected away from https");
    const response = await request(url, { headers: { accept: "application/json", "user-agent": "frely-cli" }, signal, redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("registry redirect without location");
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new Error("metadata too large");
    return JSON.parse(text);
  }
  throw new Error("too many redirects");
}

/** The npm registries carry the platform package of every release: ask one of them for its latest version. */
async function npmRegistryLatest(request: typeof fetch, registry: string, asset: string): Promise<string> {
  return stableVersion(((await registryJson(request, `${registry}/${platformPackage(asset)}/latest`)) as { version?: unknown }).version);
}

export function stableVersion(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value)) throw new Error("Release source did not return a stable version.");
  return value;
}
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const core = v.split("-")[0]!.split("+")[0]!;
    return stableVersion(core).split(".").map(BigInt);
  };
  const aa = parse(a), bb = parse(b);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i]! > bb[i]! ? 1 : -1;
  return a.includes("-") === b.includes("-") ? 0 : a.includes("-") ? -1 : 1;
}

/**
 * Standalone installations query GitHub first, then both npm registries at once as fallbacks.
 * If every source fails, the error includes the reason from each source.
 */
export async function latestRelease(installation: Installation, request: typeof fetch = fetch): Promise<Release> {
  if (installation.method !== "standalone") {
    // npm/bun resolve from the abbreviated packument, which can lag /latest after a publish; check what they will install.
    const response = await request("https://registry.npmjs.org/frely-cli", {
      headers: { accept: "application/vnd.npm.install-v1+json", "user-agent": "frely-cli" },
      signal: AbortSignal.timeout(4000), redirect: "error",
    });
    if (!response.ok) throw new Error(`Release lookup failed (HTTP ${response.status}).`);
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new Error("Release metadata is too large.");
    const data = JSON.parse(text) as Record<string, unknown>;
    if (data.name !== "frely-cli") throw new Error("Release package name does not match frely-cli.");
    const version = stableVersion((data["dist-tags"] as Record<string, unknown> | undefined)?.latest);
    if (!(data.versions as Record<string, unknown> | undefined)?.[version]) throw new Error("Registry metadata does not list its latest version.");
    return { version };
  }
  const asset = standaloneAsset();
  const failures: string[] = [];
  try {
    const version = await githubLatest(request);
    return { version, sources: releaseSources(version, asset) };
  } catch (error) {
    if (error instanceof ReleaseRejected) throw error;
    failures.push(`GitHub: ${reason(error)}`);
  }
  // Ask both registries at once. A slow or blocked one must not delay the other, but a mirror can lag a release by hours,
  // so after the first answer give the other a short moment and take the higher version.
  const failed: string[] = [];
  const answers = NPM_REGISTRIES.map((registry) => npmRegistryLatest(request, registry, asset)
    .catch((error: unknown) => { failed.push(`${new URL(registry).hostname}: ${reason(error)}`); throw error; }));
  try {
    const first = await Promise.any(answers);
    const grace = new Promise<string[]>((resolve) => setTimeout(() => resolve([]), REGISTRY_GRACE_MS));
    const rest = await Promise.race([Promise.allSettled(answers).then((all) => all.flatMap((r) => r.status === "fulfilled" ? [r.value] : [])), grace]);
    const version = [first, ...rest].reduce((best, v) => compareVersions(v, best) > 0 ? v : best);
    return { version, sources: releaseSources(version, asset) };
  } catch { failures.push(...failed); }
  throw new Error(`Release lookup failed on GitHub, npmmirror and npmjs. (${failures.join("; ")})`);
}

export function standaloneAsset(platform = process.platform, arch = process.arch, target = runtimeInfo()?.target): string {
  // Compiled target includes libc, so an Alpine executable never changes distribution during an update.
  const value = target ?? `${platform === "win32" ? "windows" : platform}-${arch}`;
  if (!/^(?:darwin-(?:arm64|x64)|linux-(?:arm64|x64)(?:-musl)?|windows-(?:arm64|x64))$/u.test(value)) throw new Error("This platform has no standalone release.");
  return `frely-${value}${value.startsWith("windows") ? ".exe" : ""}`;
}
