import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * ego-browser (the ego lite browser CLI) inside the command sandbox.
 *
 * The CLI is a thin launcher: it reaches the running ego lite browser over a
 * Mach bootstrap service (`com.citrolabs.ego.lite.ego-browser`, named
 * instances add a suffix) and submits the agent's JavaScript to it. The
 * generic sandbox profile does not open that Mach service, so every
 * ego-browser call used to need an `unsandboxed` approval -- a far wider
 * grant than the one channel the CLI needs.
 *
 * When the device owner opts in (see `egoSandboxEnabled`), a command that is
 * exactly an allowlisted ego-browser invocation runs in the same sandbox as
 * every other command, with one addition: the seatbelt profile for that one
 * wrap also allows mach-lookup of the ego service names. The command text is
 * not run through a shell; the daemon rewrites it to a single quoted argv
 * invocation of the verified binary, so nothing else in the text can run.
 *
 * Owner opt-in is required, and it is deliberately a device-local switch
 * rather than a per-connection approval: the script an ego-browser call
 * submits runs in the browser's Node service, outside this sandbox, with
 * full Node access (measured 2026-12-24: `node:fs`, `node:child_process`
 * and `fetch` all work there). Enabling this therefore gives any client
 * that can run sandboxed commands on the device the ability to run code as
 * the owner through the browser, and to operate the owner's logged-in
 * browser session. That is the owner's call to make once per device, not
 * something a remote client should be able to switch on, and not something
 * that should turn on by itself on every device that has ego lite
 * installed. The switch lives in the Frely config folder, which sandboxed
 * commands can neither read nor write.
 */

/** Mach bootstrap service of the ego lite browser; named instances register `<name>.<instance>`. */
export const EGO_MACH_SERVICES: readonly string[] = [
  "com.citrolabs.ego.lite.ego-browser",
  // srt turns a trailing `*` into a seatbelt global-name-prefix rule.
  "com.citrolabs.ego.lite.ego-browser.*",
];

/** Code-signing identity of the genuine ego-browser launcher (verified on device; the binary auto-updates, so no hash is pinned). */
export const EGO_TEAM_ID = "JGQLC6YQYJ";
export const EGO_IDENTIFIER = "com.citrolabs.ego.ego-browser";

export type EgoSubcommand = "skill" | "version" | "help" | "nodejs";

export interface EgoCommand {
  subcommand: EgoSubcommand;
  /** Arguments after the binary, exactly as they will be passed (no shell). */
  argv: string[];
  serverName?: string;
  /** The submitted JavaScript, for the audit hash; undefined for stdin/REPL runs. */
  script?: string;
}

const SERVER_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
const HELP_TOPIC = /^[a-z][a-z-]*$/u;

/**
 * Splits one shell command line into words. Returns undefined when the text
 * uses anything beyond plain words and quoting (operators, substitutions,
 * redirects, comments): such a command is not a bare ego-browser invocation
 * and stays on the generic sandbox path.
 */
function tokenize(line: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      if (started) { tokens.push(current); current = ""; started = false; }
      continue;
    }
    if (ch === "$") {
      // Only the literal $HOME / ${HOME} program prefix; no other expansion.
      const rest = line.slice(i);
      const prefix = rest.startsWith("${HOME}/") ? "${HOME}" : rest.startsWith("$HOME/") ? "$HOME" : undefined;
      if (!prefix || started) return undefined;
      current += prefix;
      started = true;
      i += prefix.length - 1;
      continue;
    }
    if (";&|<>`()\\\n#*?[]{}!".includes(ch)) return undefined;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return undefined;
      current += line.slice(i + 1, end);
      started = true;
      i = end;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let value = "";
      while (j < line.length && line[j] !== '"') {
        // Inside double quotes a shell would expand $ and `; the argv form
        // would not, so the meaning would change. Refuse instead.
        if (line[j] === "$" || line[j] === "`" || line[j] === "\\") return undefined;
        value += line[j];
        j++;
      }
      if (j >= line.length) return undefined;
      current += value;
      started = true;
      i = j;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/** Whether the program word names the ego-browser CLI (the binary actually run is always the verified canonical one). */
function isEgoProgram(word: string, home: string): boolean {
  if (word === "ego-browser") return true;
  const candidates = [
    "~/.local/bin/ego-browser",
    "$HOME/.local/bin/ego-browser",
    "${HOME}/.local/bin/ego-browser",
    join(home, ".local/bin/ego-browser"),
  ];
  if (candidates.includes(word)) return true;
  // The app bundle's helper, spelled out in full.
  return /(?:^|\/)ego lite\.app\/.*\/Helpers\/ego-browser$/u.test(word)
    || word.includes("/.local/share/ego/") && word.endsWith("/Helpers/ego-browser");
}

/**
 * Parses a command that is exactly one allowlisted ego-browser invocation:
 * `skill`, `--version`, `--help`, `help [topic]`, or `nodejs` with `-e`,
 * a heredoc script, or stdin. `upgrade` and `import` are deliberately not
 * allowlisted (they download code / read other browsers' profiles and the
 * keychain); they stay on the generic path. Anything else returns
 * undefined and is sandboxed as an ordinary command.
 */
export function parseEgoCommand(command: string, home: string = homedir()): EgoCommand | undefined {
  let line = command.trim();
  let heredocScript: string | undefined;
  const heredoc = /^(.*?)\s*<<(-)?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3[ \t]*\n([\s\S]*)$/u.exec(line);
  if (heredoc) {
    const [, head, , , delimiter, body] = heredoc as unknown as [string, string, string | undefined, string, string, string];
    const lines = body.split("\n");
    const end = lines.findIndex((l) => l.trim() === delimiter);
    if (end < 0) return undefined;
    if (lines.slice(end + 1).join("\n").trim() !== "") return undefined;
    heredocScript = lines.slice(0, end).join("\n");
    line = head.trim();
  } else if (line.includes("\n")) {
    return undefined;
  }
  const tokens = tokenize(line);
  if (!tokens || tokens.length === 0 || !isEgoProgram(tokens[0]!, home)) return undefined;
  const args = tokens.slice(1);
  const argv: string[] = [];
  let serverName: string | undefined;
  let i = 0;
  if (args[i] === "--ego-server-name" || args[i]?.startsWith("--ego-server-name=")) {
    serverName = args[i] === "--ego-server-name" ? args[i + 1] : args[i]!.slice("--ego-server-name=".length);
    if (!serverName || !SERVER_NAME.test(serverName)) return undefined;
    argv.push(`--ego-server-name=${serverName}`);
    i += args[i] === "--ego-server-name" ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const done = (subcommand: EgoSubcommand, script?: string): EgoCommand => ({
    subcommand,
    argv,
    ...(serverName ? { serverName } : {}),
    ...(script !== undefined ? { script } : {}),
  });
  switch (sub) {
    case "skill":
      if (rest.length > 0 || heredocScript !== undefined) return undefined;
      argv.push("skill");
      return done("skill");
    case "--version":
    case "-v":
      if (rest.length > 0 || heredocScript !== undefined) return undefined;
      argv.push("--version");
      return done("version");
    case "--help":
    case "-h":
      if (rest.length > 0 || heredocScript !== undefined) return undefined;
      argv.push("--help");
      return done("help");
    case "help":
      if (rest.length > 1 || heredocScript !== undefined) return undefined;
      if (rest.length === 1 && !HELP_TOPIC.test(rest[0]!)) return undefined;
      argv.push("help", ...rest);
      return done("help");
    case "nodejs": {
      if (rest.length === 0) {
        // Heredoc script, or stdin/REPL fed by the caller.
        if (heredocScript !== undefined) {
          argv.push("nodejs", "-e", heredocScript);
          return done("nodejs", heredocScript);
        }
        argv.push("nodejs");
        return done("nodejs");
      }
      if ((rest[0] === "-e" || rest[0] === "--eval") && rest.length === 2 && heredocScript === undefined) {
        argv.push("nodejs", "-e", rest[1]!);
        return done("nodejs", rest[1]!);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

const configRoot = (): string => process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
/** The owner opt-in file; inside the Frely config folder, which sandboxed commands cannot read or write. */
export const egoOptInPath = (): string => join(configRoot(), "frely", "ego-browser-sandbox");

const truthy = (value: string | undefined): boolean => ["on", "1", "true", "yes"].includes((value ?? "").trim().toLowerCase());

/**
 * Whether the device owner enabled sandboxed ego-browser on this device:
 * `FRELY_EGO_BROWSER_SANDBOX=on` in the service environment, or `on` in
 * `~/.config/frely/ego-browser-sandbox`. Read on every call so flipping the
 * file takes effect without a restart.
 */
export function egoSandboxEnabled(env: NodeJS.ProcessEnv = process.env, readFile: (path: string) => string = (path) => readFileSync(path, "utf8")): boolean {
  if (truthy(env.FRELY_EGO_BROWSER_SANDBOX)) return true;
  try {
    return truthy(readFile(egoOptInPath()));
  } catch {
    return false;
  }
}

export type EgoBinaryCheck =
  | { ok: true; binary: string; teamId: string; identifier: string }
  | { ok: false; code: string; reason: string };

type Runner = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const runFile: Runner = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 10_000, windowsHide: true }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }));
    else resolve({ stdout, stderr });
  });
});

const verified = new Map<string, EgoBinaryCheck>();

/**
 * Verifies that `~/.local/bin/ego-browser` resolves into the ego lite app
 * and carries Citro Labs' code signature. `~/.local/bin` is owner-writable,
 * so the path alone proves nothing; the team and identifier are checked
 * instead of a hash because ego auto-updates. Results are cached per
 * binary version (real path + size + mtime), so an update re-verifies.
 */
export async function verifyEgoBinary(home: string = homedir(), run: Runner = runFile): Promise<EgoBinaryCheck> {
  const candidate = join(home, ".local/bin/ego-browser");
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return { ok: false, code: "EGO_NOT_INSTALLED", reason: `${candidate} does not exist` };
  }
  if (!/(?:^|\/)ego lite\.app\//u.test(real) && !real.includes("/.local/share/ego/")) {
    return { ok: false, code: "EGO_IDENTITY_FAILED", reason: `${candidate} resolves to ${real}, outside the ego lite app` };
  }
  let cacheKey = real;
  try {
    const stat = statSync(real);
    cacheKey = `${real}:${stat.size}:${stat.mtimeMs}`;
  } catch { /* the codesign check below reports the failure */ }
  const cached = verified.get(cacheKey);
  if (cached) return cached;
  let result: EgoBinaryCheck;
  try {
    const { stderr } = await run("/usr/bin/codesign", ["-dv", "--verbose=4", real]);
    const teamId = /^TeamIdentifier=(.+)$/mu.exec(stderr)?.[1]?.trim();
    const identifier = /^Identifier=(.+)$/mu.exec(stderr)?.[1]?.trim();
    if (teamId !== EGO_TEAM_ID || identifier !== EGO_IDENTIFIER) {
      result = { ok: false, code: "EGO_IDENTITY_FAILED", reason: `${real} is signed by team ${teamId ?? "none"} as ${identifier ?? "unknown"}, not ${EGO_TEAM_ID} / ${EGO_IDENTIFIER}` };
    } else {
      await run("/usr/bin/codesign", ["--verify", "--strict", real]);
      result = { ok: true, binary: real, teamId, identifier };
    }
  } catch (error) {
    result = { ok: false, code: "EGO_IDENTITY_FAILED", reason: `codesign verification of ${real} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  verified.set(cacheKey, result);
  return result;
}

/** Single-quotes a word for sh; the rewritten command is one argv invocation and nothing else. */
const shellQuote = (value: string): string => `'${value.replace(/'/gu, `'\\''`)}'`;

/** The command text to wrap: `exec` of the verified binary with the parsed argv, no shell interpretation of the original text. */
export function egoExecCommand(binary: string, ego: EgoCommand): string {
  return ["exec", shellQuote(binary), ...ego.argv.map(shellQuote)].join(" ");
}

/** One audit line per sandboxed ego-browser call (daemon log). Script content and page data are never logged, only the hash. */
export function egoAuditLine(ego: EgoCommand, binary: string): string {
  const script = ego.script === undefined ? "-" : createHash("sha256").update(ego.script).digest("hex").slice(0, 16);
  return `frely-cli: ego-browser.sandbox subcommand=${ego.subcommand} serverName=${ego.serverName ?? "-"} scriptSha256=${script} binary=${binary} team=${EGO_TEAM_ID}\n`;
}
