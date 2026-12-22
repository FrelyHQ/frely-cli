import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SkillCapabilityManifest } from "./manifest-expansion.js";

/**
 * Install preflight: what a Skill's capability manifest declares it needs (`requires`), checked on this computer
 * before anything is installed, updated or run. Three outcomes:
 *  - `ready`: every declared requirement is present;
 *  - `missing`: something is absent or too old but can be fixed here (install the app/CLI/runtime from its official
 *    entry, or confirm an account Frely cannot check) — nothing is installed until a recheck passes;
 *  - `blocked`: a hard condition this computer cannot meet (the Skill does not support this platform) — the install
 *    is refused before the paid part is fetched, so no pass is spent on a computer that cannot run the Skill.
 *
 * Probes are defined by the platform, never by the Skill author: a manifest only names ids, and this file maps the
 * ids it knows (ego-lite, ego-browser, python3, node) to fixed checks. An author's `probe` string is never run, and
 * an id with no platform probe is reported as needing the user's own confirmation instead of being executed.
 * Frely and the Skill never download or install third-party software; a missing item points at its official entry.
 */
export type PreflightState = "ready" | "missing" | "blocked";
export type PreflightCheckStatus = "ok" | "missing" | "blocked" | "needs_confirmation";

export interface PreflightCheck {
  readonly kind: "platform" | "app" | "cli" | "runtime" | "account";
  readonly id: string;
  readonly name: string;
  readonly status: PreflightCheckStatus;
  /** Why the Skill says it needs this, from the manifest. */
  readonly reason?: string;
  /** What was found, or what to do about it. */
  readonly detail?: string;
  /** The version found on this computer, when a probe read one. */
  readonly version?: string;
  readonly minVersion?: string;
  /** The official place to get it, as the manifest declares (https only). */
  readonly installUrl?: string;
}

export interface PreflightResult {
  readonly state: PreflightState;
  /** This computer's platform in manifest terms: macos, linux, windows, or the raw platform name. */
  readonly platform: string;
  readonly checks: readonly PreflightCheck[];
  /** Present when the manifest declares it needs unsandboxed access; `reason` is the author's own words. */
  readonly unsandboxed?: { readonly reason?: string; readonly scope?: string };
}

export interface PreflightDeps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Runs one fixed platform probe command (never a shell, never manifest text). */
  readonly run?: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;
  readonly exists?: (path: string) => Promise<boolean>;
  readonly nodeVersion?: string;
}

const PROBE_TIMEOUT_MS = 5_000;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.slice(0, 16).flatMap((item) => { const found = record(item); return found ? [found] : []; }) : [];
}
/** Manifest text is author-written; keep it one short printable line before it reaches a terminal or a log. */
function text(value: unknown, max = 300): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, max);
  return cleaned === "" ? undefined : cleaned;
}
function httpsUrl(value: unknown): string | undefined {
  const raw = text(value, 500);
  if (raw === undefined) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
  } catch { return undefined; }
}
function idOf(value: unknown): string | undefined {
  const id = text(value, 63)?.toLowerCase();
  return id !== undefined && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(id) ? id : undefined;
}

export function manifestPlatform(platform: NodeJS.Platform): string {
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform;
}

/** The first dotted version in probe output (`ego-browser 0.6.5.39`, `Python 3.15.2`, `v24.14.1`). */
export function parseProbeVersion(output: string): string | undefined {
  return /\d+(?:\.\d+){1,3}/u.exec(output)?.[0];
}

/** Numeric dotted comparison; a version that does not parse never satisfies a minimum. */
export function versionAtLeast(version: string | undefined, minVersion: string | undefined): boolean {
  if (minVersion === undefined) return true;
  const parse = (value: string | undefined): number[] | null => {
    if (value === undefined || !/^\d+(?:\.\d+){0,3}$/u.test(value.trim())) return null;
    return value.trim().split(".").map(Number);
  };
  const found = parse(version), wanted = parse(minVersion);
  if (found === null || wanted === null) return false;
  for (let i = 0; i < Math.max(found.length, wanted.length); i++) {
    if ((found[i] ?? 0) !== (wanted[i] ?? 0)) return (found[i] ?? 0) > (wanted[i] ?? 0);
  }
  return true;
}

function defaultRun(env: NodeJS.ProcessEnv): NonNullable<PreflightDeps["run"]> {
  return (file, args) => new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, env }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

interface ProbeContext {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly run: NonNullable<PreflightDeps["run"]>;
  readonly exists: NonNullable<PreflightDeps["exists"]>;
  readonly nodeVersion: string;
}

/** Where a platform CLI may live when it is not on PATH (a background service often has a shorter PATH). */
function cliCandidates(id: string, home: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") return [id, `${id}.exe`];
  return [id, join(home, ".local", "bin", id), join("/opt/homebrew/bin", id), join("/usr/local/bin", id), join("/usr/bin", id)];
}

async function probeCliVersion(id: string, ctx: ProbeContext): Promise<string | undefined> {
  for (const candidate of cliCandidates(id, ctx.home, ctx.platform)) {
    if (candidate.includes("/") && !await ctx.exists(candidate)) continue;
    try {
      const { stdout, stderr } = await ctx.run(candidate, ["--version"]);
      return parseProbeVersion(`${stdout}\n${stderr}`) ?? "unknown";
    } catch { /* not this candidate; try the next fixed location */ }
  }
  return undefined;
}

/** The ego lite app bundle, in the places macOS installs apps. */
function egoLitePaths(home: string): string[] {
  return ["/Applications/ego lite.app", "/Applications/Ego Lite.app", join(home, "Applications", "ego lite.app"), join(home, "Applications", "Ego Lite.app")];
}

async function probeEgoLite(minVersion: string | undefined, ctx: ProbeContext): Promise<{ found: boolean; version?: string }> {
  if (ctx.platform !== "darwin") return { found: false };
  for (const path of egoLitePaths(ctx.home)) {
    if (!await ctx.exists(path)) continue;
    if (minVersion === undefined) return { found: true };
    try {
      const { stdout } = await ctx.run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(path, "Contents", "Info.plist")]);
      const version = parseProbeVersion(stdout);
      return version === undefined ? { found: true } : { found: true, version };
    } catch { return { found: true }; }
  }
  return { found: false };
}

const NO_PROBE = "Frely has no platform probe for this yet, so it cannot check it automatically; confirm it is in place yourself. A Skill author's own probe command is never run.";

/** Runs every platform probe the manifest's `requires` names. A manifest that declares nothing is `ready`. */
export async function runSkillPreflight(manifest: SkillCapabilityManifest, deps: PreflightDeps = {}): Promise<PreflightResult> {
  const platform = deps.platform ?? process.platform;
  const ctx: ProbeContext = {
    platform,
    home: deps.home ?? homedir(),
    run: deps.run ?? defaultRun(deps.env ?? process.env),
    exists: deps.exists ?? ((path) => access(path).then(() => true, () => false)),
    nodeVersion: deps.nodeVersion ?? process.versions.node,
  };
  const here = manifestPlatform(platform);
  const requires = record(manifest?.requires);
  const checks: PreflightCheck[] = [];

  const platforms = Array.isArray(requires?.platforms)
    ? requires.platforms.flatMap((item) => { const name = text(item, 20)?.toLowerCase(); return name ? [name] : []; })
    : [];
  if (platforms.length > 0) {
    const supported = platforms.includes(here);
    checks.push({
      kind: "platform", id: here, name: here, status: supported ? "ok" : "blocked",
      detail: supported ? `supported (${platforms.join(", ")})` : `this Skill supports ${platforms.join(", ")} only, and this computer is ${here}`,
    });
  }

  for (const app of entries(requires?.apps)) {
    const id = idOf(app.id);
    if (id === undefined) continue;
    const appReason = text(app.reason), appInstallUrl = httpsUrl(app.installUrl);
    const base = { kind: "app" as const, id, name: text(app.name, 120) ?? id, ...(appReason ? { reason: appReason } : {}), ...(appInstallUrl ? { installUrl: appInstallUrl } : {}) };
    const minVersion = text(app.minVersion, 40);
    if (id !== "ego-lite") {
      checks.push({ ...base, status: "needs_confirmation", ...(minVersion ? { minVersion } : {}), detail: NO_PROBE });
      continue;
    }
    const found = await probeEgoLite(minVersion, ctx);
    if (!found.found) {
      checks.push({ ...base, status: "missing", ...(minVersion ? { minVersion } : {}), detail: ctx.platform === "darwin" ? "not installed on this computer" : "ego lite runs on macOS; it is not on this computer" });
    } else if (!versionAtLeast(found.version, minVersion)) {
      checks.push({ ...base, status: "missing", ...(found.version ? { version: found.version } : {}), ...(minVersion ? { minVersion } : {}), detail: `version ${found.version ?? "unknown"} is older than the required ${minVersion}` });
    } else {
      checks.push({ ...base, status: "ok", ...(found.version ? { version: found.version } : {}), ...(minVersion ? { minVersion } : {}), detail: "installed" });
    }
  }

  for (const cli of entries(requires?.clis)) {
    const id = idOf(cli.id);
    if (id === undefined) continue;
    const cliReason = text(cli.reason);
    const base = { kind: "cli" as const, id, name: id, ...(cliReason ? { reason: cliReason } : {}) };
    if (id !== "ego-browser") {
      checks.push({ ...base, status: "needs_confirmation", detail: NO_PROBE });
      continue;
    }
    const version = await probeCliVersion(id, ctx);
    checks.push(version === undefined
      ? { ...base, status: "missing", detail: "not reachable on this computer (not on PATH or in the usual install locations)" }
      : { ...base, status: "ok", version, detail: "reachable" });
  }

  for (const runtime of entries(requires?.runtimes)) {
    const id = idOf(runtime.id);
    if (id === undefined) continue;
    const minVersion = text(runtime.minVersion, 40);
    const base = { kind: "runtime" as const, id, name: id, ...(minVersion ? { minVersion } : {}) };
    if (id !== "python3" && id !== "node") {
      checks.push({ ...base, status: "needs_confirmation", detail: NO_PROBE });
      continue;
    }
    const version = id === "node" ? ctx.nodeVersion : await probeCliVersion(id, ctx);
    if (version === undefined) checks.push({ ...base, status: "missing", detail: "not reachable on this computer" });
    else if (!versionAtLeast(version, minVersion)) checks.push({ ...base, status: "missing", version, detail: `version ${version} is older than the required ${minVersion}` });
    else checks.push({ ...base, status: "ok", version, detail: "reachable" });
  }

  for (const account of entries(requires?.accounts)) {
    const id = idOf(account.id);
    if (id === undefined) continue;
    checks.push({
      kind: "account", id, name: text(account.name, 120) ?? id, status: "needs_confirmation",
      detail: "Frely cannot check this account automatically; confirm you have it and can sign in",
    });
  }

  const unsandboxed = record(record(manifest?.permissions)?.unsandboxed);
  const unsandboxedReason = text(unsandboxed?.reason, 500), unsandboxedScope = text(unsandboxed?.scope, 500);
  const state: PreflightState = checks.some((check) => check.status === "blocked") ? "blocked"
    : checks.some((check) => check.status !== "ok") ? "missing" : "ready";
  return Object.freeze({
    state, platform: here, checks,
    ...(unsandboxed?.needed === true ? { unsandboxed: { ...(unsandboxedReason ? { reason: unsandboxedReason } : {}), ...(unsandboxedScope ? { scope: unsandboxedScope } : {}) } } : {}),
  });
}

/**
 * Whether an install may proceed: `blocked` and plainly missing items never do; items only the user can confirm
 * (an account, an id with no platform probe) do once the user has confirmed them (`--confirm-requirements`, or the
 * same manifest was already accepted by an earlier install of this item).
 */
export function preflightAllowsInstall(result: PreflightResult, confirmed: boolean): boolean {
  return result.checks.every((check) => check.status === "ok" || (confirmed && check.status === "needs_confirmation"));
}

const STATUS_LABEL: Readonly<Record<PreflightCheckStatus, string>> = Object.freeze({
  ok: "ok", missing: "missing", blocked: "blocked", needs_confirmation: "confirm",
});

/**
 * The preflight as a person (or their agent) reads it: what is missing, why the Skill needs it, the official entry
 * to get it, and how to recheck. `installRef` names the item for the recheck command when the caller knows it.
 */
export function formatPreflight(result: PreflightResult, options: { readonly installRef?: string; readonly installing?: boolean } = {}): string {
  const headline = result.state === "ready" ? "Preflight: ready"
    : result.state === "blocked" ? "Preflight: blocked on this computer"
    : "Preflight: missing requirements";
  const lines = [`${headline} (${result.platform}).`];
  for (const check of result.checks) {
    const version = check.version ? ` ${check.version}` : "";
    const wanted = check.minVersion && check.status !== "ok" ? ` (needs ${check.minVersion} or newer)` : "";
    lines.push(`- ${STATUS_LABEL[check.status]} ${check.name}${check.name === check.id ? "" : ` (${check.id})`}${version}${wanted}${check.detail ? `: ${check.detail}` : ""}${check.reason ? `. Why: ${check.reason}` : ""}`);
    if (check.status === "missing" && check.installUrl) lines.push(`  Get it from the official entry: ${check.installUrl}`);
    else if (check.status === "missing" && check.kind !== "platform") lines.push("  The Skill declares no official install entry; ask its author where to get it.");
  }
  if (result.unsandboxed) {
    lines.push(`This Skill declares it needs unsandboxed access${result.unsandboxed.reason ? `: ${result.unsandboxed.reason}` : ""}${result.unsandboxed.scope ? ` Scope: ${result.unsandboxed.scope}` : ""} That access is still approved separately, per command, when it runs.`);
  }
  if (result.state !== "ready") {
    if (options.installing) {
      lines.push(result.state === "blocked"
        ? "Nothing was installed, and the paid part was not fetched, so no pass was used on this computer."
        : "Nothing was installed yet. Frely and the Skill never download or install third-party software for you; install what is missing from its official entry yourself.");
    }
    if (result.checks.some((check) => check.status === "needs_confirmation")) {
      lines.push("For the items marked confirm, check them yourself, then install with --confirm-requirements to say they are in place.");
    }
    if (options.installRef) lines.push(`After fixing the above, recheck with: frely item recheck ${options.installRef}`);
  }
  return lines.join("\n");
}
