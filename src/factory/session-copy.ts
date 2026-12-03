import { execFile } from "node:child_process";
import { cp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { instancesDir } from "../runtime/work-root.js";
import { ALWAYS_EXCLUDED } from "./scaffold.js";

/** One buyer session = one private copy of the factory folder under the work area (D3, D12). Deleted when the session ends or goes idle. */
const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 80);
export const sessionDir = (contextId: string, root = instancesDir()): string => join(root, safeId(contextId));

/** Names and `*` globs from `.frelyignore` (blank lines and `#` comments skipped). */
export async function ignorePatterns(templateDir: string): Promise<string[]> {
  const text = await readFile(join(templateDir, ".frelyignore"), "utf8").catch(() => "");
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

const globToRegExp = (glob: string): RegExp => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, "[^/]*")}$`, "u");

/** Whether a path relative to the template is left out of a copy. */
export function isExcluded(relative: string, patterns: readonly string[]): boolean {
  const parts = relative.split(/[\\/]/u);
  if (ALWAYS_EXCLUDED.includes(parts[0] as (typeof ALWAYS_EXCLUDED)[number])) return true;
  return patterns.some((pattern) => { const re = globToRegExp(pattern.replace(/\/$/u, "")); return parts.some((part) => re.test(part)); });
}

function run(file: string, args: string[]): Promise<boolean> {
  return new Promise((done) => execFile(file, args, { windowsHide: true, timeout: 120_000 }, (error) => done(error === null)));
}

export interface CopyResult { readonly dir: string; readonly cloned: boolean }

/**
 * Copies the template into the session folder: top-level entries one by one so excluded folders are never touched, using a clone where the
 * disk supports it (macOS `cp -c`, Linux `cp --reflink=auto`) and a plain copy otherwise. Then makes empty in/ out/ .cache/.
 */
export async function createSessionCopy(templateDir: string, contextId: string, options: { root?: string; platform?: NodeJS.Platform } = {}): Promise<CopyResult> {
  const dir = sessionDir(contextId, options.root);
  const patterns = await ignorePatterns(templateDir);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const platform = options.platform ?? process.platform;
  let cloned = platform === "darwin" || platform === "linux";
  const copy = async (source: string, target: string, relative: string): Promise<void> => {
    if (isExcluded(relative, patterns)) return;
    const info = await stat(source);
    if (info.isDirectory()) {
      await mkdir(target, { recursive: true });
      for (const name of await readdir(source)) await copy(join(source, name), join(target, name), join(relative, name));
      return;
    }
    if (cloned) {
      const args = platform === "darwin" ? ["-c", source, target] : ["--reflink=auto", source, target];
      if (await run("cp", args)) return;
      cloned = false;
    }
    await cp(source, target);
  };
  for (const name of await readdir(templateDir)) await copy(join(templateDir, name), join(dir, name), name);
  for (const sub of ["in", "out", ".cache"]) await mkdir(join(dir, sub), { recursive: true });
  return { dir, cloned };
}

/** Deletes a session copy. A failure is returned, not thrown, so the caller can retry it at the next start (`cleanupStaleCopies`). */
export async function removeSessionCopy(contextId: string, root = instancesDir()): Promise<boolean> {
  return rm(sessionDir(contextId, root), { recursive: true, force: true }).then(() => true, () => false);
}

/** Start-up cleanup: removes every copy whose session is not in `keep`. Returns the removed folder names. */
export async function cleanupStaleCopies(keep: ReadonlySet<string>, root = instancesDir()): Promise<string[]> {
  const kept = new Set([...keep].map(safeId));
  const removed: string[] = [];
  for (const name of await readdir(root).catch(() => [])) {
    if (kept.has(name)) continue;
    if (await rm(join(root, name), { recursive: true, force: true }).then(() => true, () => false)) removed.push(name);
  }
  return removed;
}
