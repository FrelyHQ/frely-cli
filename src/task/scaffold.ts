import { lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_IDS } from "../agents/registry.js";
import type { AgentId } from "../agents/types.js";
import { placeNewLink } from "../skill/agent-links.js";
import { TASK_NAME } from "./definition.js";

/** The folder `frely task local add <name> --agent <id>` creates when no --cwd is given. Names here are what the pre-share check and the copy step rely on. */
export const TASK_FILES = { readme: "README.md", agents: "AGENTS.md", claude: "CLAUDE.md", ignore: ".frelyignore" } as const;
/** Never copied into a session copy: buyers' inputs and results, shared dependencies, caches. */
export const ALWAYS_EXCLUDED = ["in", "out", "deps", ".cache"] as const;

/** Where `frely task local add --agent` creates a task folder: `~/Frely/tasks` (move it with `FRELY_TASKS_DIR`). */
export const defaultTasksRoot = (home = homedir()): string => process.env.FRELY_TASKS_DIR?.trim() || join(home, "Frely", "tasks");

export interface ScaffoldInput { readonly name: string; readonly agent: AgentId | "agent"; readonly dir?: string; readonly home?: string; readonly platform?: NodeJS.Platform }
export interface ScaffoldResult { readonly dir: string; readonly created: string[]; readonly links: string[]; readonly next: string[] }

const readmeText = (name: string): string => `# ${name}

<!-- Written for people: the shop page and the approval page quote this file. Replace each line below. -->

## What it does
Describe in one or two sentences what this agent makes.

## What you provide
List what a buyer must send (a request in words, files). Say what is optional.

## What you get
Say what comes back (files, a link, a short summary) and in which formats.

## How long it takes
A typical time for one round, for example "about 5 minutes".

## Example
Point to a file in \`examples/\`.
`;

const agentsText = (name: string): string => `# ${name}: instructions for the agent

People order work from you through Frely. Each of them has their own copy of this folder; nothing you do here reaches anyone else.

## How a round works
- The buyer's request arrives as your prompt. Files they sent are in \`in/\`.
- Put everything you deliver in \`out/\`. Anything outside \`out/\` is not delivered.
- When you are done, optionally write \`out/result.json\`: \`{ "status": "done" | "needs_input", "summary": "<one or two sentences>", "question": "<only when status is needs_input>" }\`.
- When the request is unclear, ask one short question instead of guessing: write \`result.json\` with status \`needs_input\`.

## Rules
- Do not read or write outside this folder. Shared dependencies are in \`deps/\` (read only).
- Do not start a server on a fixed port; ask for a free port.
- Do not run a command that asks for a login or a password.
- Work method: describe here, step by step, how you make the result.
`;

const ignoreText = `# Extra files left out of each buyer's copy (one pattern per line). in/, out/, deps/ and .cache/ are always left out.\n.git\n*.log\n`;

async function exists(path: string): Promise<boolean> { return lstat(path).then(() => true, () => false); }

export function validateTaskName(name: string): void {
  if (!TASK_NAME.test(name)) throw new Error("A task name uses lowercase letters, digits and hyphens, and starts with a letter or digit (at most 63 characters).");
}

/** Creates the folder. Files and folders only: nothing is registered or started. */
export async function scaffoldTask(input: ScaffoldInput): Promise<ScaffoldResult> {
  validateTaskName(input.name);
  if (input.agent !== "agent" && !AGENT_IDS.includes(input.agent)) throw new Error(`The agent must be ${AGENT_IDS.join(", ")}.`);
  const home = input.home ?? homedir();
  const dir = input.dir === undefined ? join(defaultTasksRoot(home), input.name) : resolve(input.dir);
  if (await exists(dir) && (await readdir(dir)).length > 0) throw new Error(`${dir} already exists and is not empty. Pick another name or folder.`);
  const created: string[] = [];
  const put = async (relative: string, text: string): Promise<void> => { await mkdir(join(dir, relative, ".."), { recursive: true }); await writeFile(join(dir, relative), text); created.push(relative); };
  const folder = async (relative: string): Promise<void> => { await mkdir(join(dir, relative), { recursive: true }); created.push(`${relative}/`); };
  await mkdir(dir, { recursive: true });
  await put(TASK_FILES.readme, readmeText(input.name));
  await put(TASK_FILES.agents, agentsText(input.name));
  await put(TASK_FILES.claude, "@AGENTS.md\n");
  await put(TASK_FILES.ignore, ignoreText);
  for (const sub of [".agents/skills", "examples", "deps", "in", "out"]) await folder(sub);
  await put("examples/request.md", "A sample request a buyer might send. `frely task local start <name> --workspace session` uses it.\n");
  const links: string[] = [];
  // Agents that do not read .agents/skills get a link to the one copy (claude-code: .claude/skills, pi: .pi/skills).
  const linkAgents: Array<["claude-code" | "pi", string]> = [["claude-code", join(".claude", "skills")], ["pi", join(".pi", "skills")]];
  for (const [agent, relative] of linkAgents) {
    if (agent !== input.agent) continue;
    await mkdir(join(dir, relative, ".."), { recursive: true });
    const outcome = await placeNewLink(join(dir, relative), join(dir, ".agents", "skills"), agent, input.platform === undefined ? {} : { platform: input.platform });
    if (outcome.mode !== "skipped") links.push(relative);
  }
  return { dir, created, links, next: [
    `Write ${TASK_FILES.readme}: what this agent does, what a buyer provides, what they get, how long it takes.`,
    `Write ${TASK_FILES.agents}: the work method, step by step.`,
    "Put the Skills the agent needs in .agents/skills and shared dependencies in deps/.",
    `Add a sample request in examples/, then share it: frely service share --type task ${input.name} --workspace session.`,
  ] };
}

export interface CheckIssue { readonly level: "error" | "warn"; readonly code: string; readonly message: string }

const LARGE_DIRS = ["node_modules", ".venv", "venv", "env", "__pycache__", "target", "dist", "build", ".gradle"];
const SIZE_LIMIT_BYTES = 200 * 1024 * 1024;

async function dirSize(path: string, limit: number): Promise<number> {
  let total = 0;
  const walk = async (current: string): Promise<void> => {
    if (total > limit) return;
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full); else total += (await stat(full).catch(() => ({ size: 0 }))).size;
      if (total > limit) return;
    }
  };
  await walk(path);
  return total;
}

const sectionPresent = (text: string, heading: RegExp): boolean => text.split("\n").some((line) => /^#{1,3}\s/u.test(line) && heading.test(line));

/** Everything the check before sharing looks at. Pure file inspection, no network: the resale check (D23) needs the account and is done by `submit`. */
export async function checkTaskFolder(dir: string, options: { platform?: NodeJS.Platform } = {}): Promise<CheckIssue[]> {
  const issues: CheckIssue[] = [];
  const add = (level: CheckIssue["level"], code: string, message: string): void => { issues.push({ level, code, message }); };
  const read = (file: string): Promise<string | undefined> => readFile(join(dir, file), "utf8").catch(() => undefined);
  const readme = await read(TASK_FILES.readme);
  const agents = await read(TASK_FILES.agents);
  if (readme === undefined) add("error", "no_readme", `${TASK_FILES.readme} is missing.`);
  else {
    for (const [heading, label] of [[/what it does/iu, "What it does"], [/what you provide/iu, "What you provide"], [/what you get/iu, "What you get"], [/how long/iu, "How long it takes"]] as const) if (!sectionPresent(readme, heading)) add("error", "readme_section", `${TASK_FILES.readme} needs a "${label}" section.`);
    if (/describe in one or two sentences|a typical time for one round/iu.test(readme)) add("error", "readme_placeholder", `${TASK_FILES.readme} still holds the placeholder text from init.`);
  }
  if (agents === undefined) add("error", "no_agents", `${TASK_FILES.agents} is missing.`);
  else {
    if (!/\bout\//u.test(agents)) add("error", "agents_out", `${TASK_FILES.agents} must say that results go in out/.`);
    if (!/result\.json/u.test(agents)) add("warn", "agents_result", `${TASK_FILES.agents} does not mention out/result.json (the optional done / needs_input answer).`);
    if (/Work method: describe here/u.test(agents)) add("error", "agents_placeholder", `${TASK_FILES.agents} still holds the placeholder work method.`);
  }
  if (!(await exists(join(dir, TASK_FILES.ignore)))) add("warn", "no_ignore", `${TASK_FILES.ignore} is missing (it lists extra files to leave out of each buyer's copy).`);
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !LARGE_DIRS.includes(entry.name)) continue;
    const size = await dirSize(join(dir, entry.name), SIZE_LIMIT_BYTES);
    if (size > SIZE_LIMIT_BYTES) add("warn", "large_dir", `${entry.name}/ is over ${SIZE_LIMIT_BYTES / 1024 / 1024} MB and would be copied for every buyer. Move it to deps/.`);
    if (/^(\.venv|venv|env)$/u.test(entry.name)) {
      const cfg = await readFile(join(dir, entry.name, "pyvenv.cfg"), "utf8").catch(() => undefined);
      if (cfg !== undefined && /^(home|executable|command)\s*=\s*(\/|[A-Za-z]:\\)/mu.test(cfg)) add("warn", "absolute_venv", `${entry.name}/ points at absolute paths and breaks in a copy. Create it inside deps/ and call it from there.`);
    }
  }
  const portPattern = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}|--port[= ]\d{2,5}|\bPORT=\d{2,5}/u;
  for (const file of [TASK_FILES.agents, TASK_FILES.readme]) { const text = file === TASK_FILES.agents ? agents : readme; if (text !== undefined && portPattern.test(text)) add("warn", "fixed_port", `${file} names a fixed port. Several buyers run at once: use a free port.`); }
  if ((options.platform ?? process.platform) === "win32") add("warn", "windows_login", "On Windows an agent shared with others cannot use your own login: it runs with its own config folder and an API key or the Frely gateway.");
  return issues;
}

