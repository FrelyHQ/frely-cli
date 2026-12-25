import { execFile, spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { terminateProcessTree } from "../runtime/process-tree.js";
import { TASK_NAME, type TaskDefinition } from "./definition.js";

/**
 * Tasks that run as root (`frely task local add --root`). The sandbox cannot give root, so a root task never goes through it. What makes it
 * safe is a pin made once by the owner at a terminal (`frely task local approve <name> --root`): root copies the exact command text into a
 * root-owned file whose name carries the full definition hash, and writes a sudoers rule that lets this user run exactly that file, with no
 * arguments and no password. At run time the worker only calls `sudo -n <that file>`: the owner's account (or a task, which cannot write
 * the root-owned folder or /etc/sudoers.d) cannot change what runs as root, and a changed definition has another hash, so it has no pin.
 * Files the script itself calls from places the user can write are NOT protected by the pin.
 */

/** What approval and revocation do as root: one shell text, run once with privileges. Tests stand in for it so they never need root. */
export type PrivilegedStep = (shell: string) => Promise<void>;
export type RootPlatform = "darwin" | "linux";

/** Root-owned folders for the pinned copies. Never read from the environment: nothing the user controls can redirect a root path. */
export const ROOT_SCRIPT_DIRS: Readonly<Record<RootPlatform, string>> = { darwin: "/Library/Application Support/Frely/root-tasks", linux: "/usr/local/lib/frely/root-tasks" };
export const SUDOERS_DIR = "/etc/sudoers.d";
const ROOT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const HASH = /^[0-9a-f]{64}$/u;

export function rootPlatform(platform: NodeJS.Platform = process.platform): RootPlatform {
  if (platform === "darwin" || platform === "linux") return platform;
  throw new Error("Tasks that run as root are not supported on this system (macOS and Linux only).");
}

/** Every path is built from a validated name and hash, so none of them can contain anything but [a-z0-9-], hex, dots and the fixed folders. */
function checked(name: string, hash?: string): void {
  if (!TASK_NAME.test(name)) throw new Error("Invalid task name.");
  if (hash !== undefined && !HASH.test(hash)) throw new Error("Invalid definition hash.");
}

export function rootScriptPath(name: string, hash: string, platform: RootPlatform, dir: string = ROOT_SCRIPT_DIRS[platform]): string {
  checked(name, hash);
  return join(dir, `${name}-${hash}.sh`);
}
export function sudoersPath(name: string): string { checked(name); return join(SUDOERS_DIR, `frely-task-${name}`); }

/** The pinned file: a `#!/bin/sh` line and the command text, nothing else. */
export function rootScriptText(command: string): string { return `#!/bin/sh\n${command}\n`; }

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
/** sudoers escapes the characters that end a word with a backslash. */
const sudoersEscape = (text: string): string => text.replace(/[\\ ,:=]/gu, (char) => `\\${char}`);

/** The sudoers line: exactly this user, exactly this file, no arguments (the trailing "" in sudoers means none), no password. */
export function sudoersLine(uid: number, scriptPath: string): string {
  if (!Number.isInteger(uid) || uid < 1) throw new Error("A root task is approved for a normal user account, not for root.");
  return `#${uid} ALL=(root) NOPASSWD: ${sudoersEscape(scriptPath)} ""`;
}

/** Shell glob matching exactly the pinned copies of one task: the hash part is 64 hex digits, so `a-<hash>.sh` never matches task `a-b`. */
const copies = (name: string, dir: string): string => { checked(name); return `${quote(`${dir}/${name}-`)}${"[0-9a-f]".repeat(64)}${quote(".sh")}`; };

/**
 * The text root runs to approve. The script and the sudoers line travel inside it (script as base64), so no file the user can write is
 * ever copied by root. The sudoers file is written to a root-only temp file beside /etc/sudoers.d (sudo reads every file inside it), checked
 * with visudo and then renamed into place, after the script exists.
 */
export function approveShell(input: { name: string; hash: string; command: string; uid: number }, platform: RootPlatform, dir: string = ROOT_SCRIPT_DIRS[platform]): string {
  const path = rootScriptPath(input.name, input.hash, platform, dir);
  const rule = `${sudoersLine(input.uid, path)}\n`;
  const body = Buffer.from(rootScriptText(input.command), "utf8").toString("base64");
  return [
    "set -eu", "umask 077", `PATH=${quote(ROOT_PATH)}; export PATH`,
    `DIR=${quote(dir)}`, `NEW=${quote(path)}`, `RULE=${quote(sudoersPath(input.name))}`,
    `mkdir -p "$DIR"`, `chown 0:0 "$DIR"`, `chmod 0755 "$DIR"`,
    `if printf eA== | base64 -d >/dev/null 2>&1; then DECODE='base64 -d'; else DECODE='base64 -D'; fi`,
    `T=$(mktemp "$DIR/.new.XXXXXX")`, `S=$(mktemp ${quote("/etc/.frely-sudoers.XXXXXX")})`, `trap 'rm -f "$T" "$S"' EXIT`,
    `printf %s ${quote(body)} | $DECODE > "$T"`, `chown 0:0 "$T"`, `chmod 0755 "$T"`, `mv -f "$T" "$NEW"`,
    `printf %s ${quote(rule)} > "$S"`, `chown 0:0 "$S"`, `chmod 0440 "$S"`, `visudo -cf "$S"`, `mv -f "$S" "$RULE"`,
    `for OLD in ${copies(input.name, dir)}; do [ "$OLD" = "$NEW" ] || rm -f "$OLD"; done`,
  ].join("\n");
}

/** The text root runs to revoke: the rule first, then every pinned copy of the task. */
export function revokeShell(name: string, platform: RootPlatform, dir: string = ROOT_SCRIPT_DIRS[platform]): string {
  return ["set -eu", `PATH=${quote(ROOT_PATH)}; export PATH`, `rm -f ${quote(sudoersPath(name))}`, `for OLD in ${copies(name, dir)}; do rm -f "$OLD"; done`].join("\n");
}

/** The real privileged step. macOS: the administrator dialog; the shell text is an argv item of the AppleScript, never escaped into it. Linux: sudo at the terminal. */
export function privilegedStep(platform: RootPlatform = rootPlatform()): PrivilegedStep {
  return (shell) => new Promise<void>((resolve, reject) => {
    if (platform === "darwin") {
      execFile("/usr/bin/osascript", ["-e", "on run argv", "-e", "do shell script (item 1 of argv) with administrator privileges", "-e", "end run", shell], { timeout: 5 * 60_000 }, (error, _out, stderr) => {
        if (error) reject(new Error(`The administrator step failed or was cancelled: ${String(stderr || error.message).trim().slice(0, 500)}`)); else resolve();
      });
      return;
    }
    if (!process.stdin.isTTY) { reject(new Error("Approving a root task needs a terminal: sudo asks for your password there. Run this command in your own terminal.")); return; }
    const child = spawn("sudo", ["sh", "-c", shell], { stdio: "inherit" });
    child.once("error", (error) => reject(new Error(`Could not run sudo: ${error.message}`)));
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`The privileged step failed (sudo sh exited with ${code ?? "a signal"}). Nothing was approved or it was left as it was.`))));
  });
}

export interface RootApprovalDeps { privileged?: PrivilegedStep; platform?: RootPlatform; uid?: number; ask?: (question: string) => Promise<string>; dir?: string }

/** Whether the pin for the definition as it is now exists (so it is the exact command that was approved). `dir` is for tests only. */
export async function isRootApproved(definition: Pick<TaskDefinition, "name" | "hash">, platform: RootPlatform = rootPlatform(), dir?: string): Promise<boolean> {
  return stat(rootScriptPath(definition.name, definition.hash, platform, dir)).then((info) => info.isFile(), () => false);
}

/** Whether any pinned copy of this task exists (any version), for revoking after the definition is gone. `dir` is for tests only. */
export async function hasRootPin(name: string, platform: RootPlatform = rootPlatform(), dir: string = ROOT_SCRIPT_DIRS[platform]): Promise<boolean> {
  checked(name);
  const pattern = new RegExp(`^${name}-[0-9a-f]{64}\\.sh$`, "u");
  return readdir(dir).then((entries) => entries.some((entry) => pattern.test(entry)), () => false);
}

export const approveCommand = (name: string): string => `frely task local approve ${name} --root`;
export const revokeCommand = (name: string): string => `${approveCommand(name)} --revoke`;
export const rootNotApprovedMessage = (name: string): string => `${name} runs as root and this version of it is not approved on this computer (never approved, or the task changed). Run in your own terminal: ${approveCommand(name)}`;

export interface RootRunOptions {
  readonly write: (text: string) => void;
  readonly note: (text: string) => void;
  readonly signal: AbortSignal;
  /** Tests only: another pinned folder and another `sudo`. Never read from the environment. */
  readonly dir?: string;
  readonly sudo?: string;
}
export interface RootRunResult { readonly code: number | null; readonly timedOut: boolean; readonly error?: { readonly code: string; readonly message: string } }

/** Output that means sudo itself refused (no rule), as opposed to the script failing. */
const SUDO_REFUSED = /a password is required|a terminal is required|is not allowed to (execute|run)|may not run sudo|not in the sudoers/iu;

/**
 * Runs the pinned copy of a root task: `sudo -n <path>` with no arguments, cwd `/`, a fixed environment (nothing of the caller's, no
 * task input, no task env). The signal first goes to sudo as SIGTERM, which it passes on to the root program; the user cannot kill that program itself.
 */
export async function runRootTask(snapshot: { name: string; hash: string; timeoutSec: number }, options: RootRunOptions): Promise<RootRunResult> {
  const platform = rootPlatform();
  const path = rootScriptPath(snapshot.name, snapshot.hash, platform, options.dir);
  if (!(await isRootApproved(snapshot, platform, options.dir))) return { code: null, timedOut: false, error: { code: "root_not_approved", message: rootNotApprovedMessage(snapshot.name) } };
  options.note(`${snapshot.name} started as root (pinned ${path}).`);
  const child = spawn(options.sudo ?? "sudo", ["-n", path], { cwd: "/", env: { PATH: ROOT_PATH, LANG: "C", HOME: "/", TERM: "dumb" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let seen = "";
  const collect = (data: Buffer): void => { const text = data.toString("utf8"); if (seen.length < 4096) seen += text; options.write(text); };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let timedOut = false;
  const stop = (): void => {
    try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already gone */ }
    setTimeout(() => { void terminateProcessTree(child); }, 10_000).unref();
  };
  options.signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => { timedOut = true; options.note(`Timed out after ${snapshot.timeoutSec} seconds; stopping.`); stop(); }, snapshot.timeoutSec * 1000);
  const code = await new Promise<number | null>((done) => { child.once("error", (error) => { options.note(`Could not start sudo: ${error.message}`); done(1); }); child.once("close", (exit) => done(exit)); });
  clearTimeout(timer);
  options.signal.removeEventListener("abort", stop);
  if (code !== 0 && !timedOut && !options.signal.aborted && SUDO_REFUSED.test(seen)) return { code, timedOut, error: { code: "root_not_approved", message: rootNotApprovedMessage(snapshot.name) } };
  return { code, timedOut };
}
