import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

/**
 * The run work area: `~/Frely/.work` (`instances/` for per-session copies, `worktrees/` for task worktrees). Frely creates and deletes
 * what is inside; FrelyMCP commands and file tools cannot read or write it (sandbox.ts, protected-paths.ts), so a remote client cannot
 * reach a buyer's files or a task's checkout. The owner can move it with `FRELY_WORK_DIR` or a one-line `work-root` file in the Frely
 * config folder.
 */
const configRoot = (): string => process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const settingPath = (): string => join(configRoot(), "frely", "work-root");

export function defaultWorkRoot(home = homedir()): string { return join(home, "Frely", ".work"); }

/** The work root: `FRELY_WORK_DIR`, else the saved setting, else the default. Relative values and `~/` are resolved against the home folder. */
export function workRoot(): string {
  const value = (process.env.FRELY_WORK_DIR?.trim() || (() => { try { return readFileSync(settingPath(), "utf8").trim(); } catch { return ""; } })());
  if (value === "") return defaultWorkRoot();
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? resolve(value) : resolve(homedir(), value);
}

export const instancesDir = (): string => join(workRoot(), "instances");
export const worktreesDir = (): string => join(workRoot(), "worktrees");

/** Whether `path` is the work root or inside it. */
export function insideWorkRoot(path: string, root = workRoot()): boolean {
  const norm = (value: string): string => (process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value));
  const [p, r] = [norm(path), norm(root)];
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Best effort and never waited on for long: a missing or slow helper must not hold up a run. */
function run(file: string, args: string[]): Promise<void> {
  return new Promise((done) => execFile(file, args, { windowsHide: true, timeout: 3000 }, () => done()));
}

const excluded = new Set<string>();

/**
 * Creates the work root (owner-only) and keeps it out of search and backups: Spotlight skips a folder holding `.metadata_never_index`,
 * Time Machine gets an exclusion (best effort: it needs no privilege for a path the user owns).
 */
export async function ensureWorkRoot(): Promise<string> {
  const root = workRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700).catch(() => undefined);
  if (process.platform === "darwin") {
    await writeFile(join(root, ".metadata_never_index"), "", { flag: "a" }).catch(() => undefined);
    if (!excluded.has(root)) { excluded.add(root); void run("tmutil", ["addexclusion", root]); }
  }
  return root;
}
