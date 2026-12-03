import { lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { AGENT_IDS } from "../agents/registry.js";
import type { AgentId } from "../agents/types.js";
import { placeNewLink } from "../skill/agent-links.js";
import { TASK_NAME } from "../task/definition.js";

/** The workspace skeleton `frely task local factory init` creates (方案 §12.3). Names here are what `check`, `try` and the copy step rely on. */
export const FACTORY_FILES = { readme: "README.md", agents: "AGENTS.md", claude: "CLAUDE.md", definition: "factory.json", ignore: ".frelyignore" } as const;
/** Never copied into a session copy: buyers' inputs and results, shared dependencies, caches. */
export const ALWAYS_EXCLUDED = ["in", "out", "deps", ".cache"] as const;

export const defaultFactoriesRoot = (home = homedir()): string => join(home, "Frely", "factories");

export interface FactoryDefinition {
  readonly version: 1;
  readonly name: string;
  readonly agent: AgentId;
  readonly description: string;
  /** Where the factory's own agent config folder goes (created when the factory is first run, outside the AI sandbox). */
  readonly agentConfigDir: string;
  /** Recommended limits, written by `factory probe`/`try`; the provider may only lower them. */
  readonly limits?: Readonly<Record<string, number>>;
}

export interface InitInput { readonly name: string; readonly agent: AgentId; readonly dir?: string; readonly home?: string; readonly dataDir?: string; readonly platform?: NodeJS.Platform }
export interface InitResult { readonly dir: string; readonly created: string[]; readonly links: string[]; readonly next: string[] }

const readmeText = (name: string): string => `# ${name}

<!-- Written for people: the shop page and the approval page quote this file. Replace each line below. -->

## What it does
Describe in one or two sentences what this factory makes.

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

You take orders from buyers through Frely. Each buyer has their own copy of this folder; nothing you do here reaches anyone else.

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

export function validateFactoryName(name: string): void {
  if (!TASK_NAME.test(name)) throw new Error("A factory name uses lowercase letters, digits and hyphens, and starts with a letter or digit (at most 63 characters).");
}

/** Creates the skeleton. Files and folders only: nothing is registered or started, so it can run inside the AI sandbox. */
export async function initFactory(input: InitInput): Promise<InitResult> {
  validateFactoryName(input.name);
  if (!AGENT_IDS.includes(input.agent)) throw new Error(`The agent must be ${AGENT_IDS.join(", ")}.`);
  const home = input.home ?? homedir();
  const dir = input.dir === undefined ? join(defaultFactoriesRoot(home), input.name) : resolve(input.dir);
  if (await exists(dir) && (await readdir(dir)).length > 0) throw new Error(`${dir} already exists and is not empty. Pick another name or folder.`);
  const created: string[] = [];
  const put = async (relative: string, text: string): Promise<void> => { await mkdir(join(dir, relative, ".."), { recursive: true }); await writeFile(join(dir, relative), text); created.push(relative); };
  const folder = async (relative: string): Promise<void> => { await mkdir(join(dir, relative), { recursive: true }); created.push(`${relative}/`); };
  await mkdir(dir, { recursive: true });
  await put(FACTORY_FILES.readme, readmeText(input.name));
  await put(FACTORY_FILES.agents, agentsText(input.name));
  await put(FACTORY_FILES.claude, "@AGENTS.md\n");
  await put(FACTORY_FILES.ignore, ignoreText);
  const dataDir = input.dataDir ?? join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "frely");
  const definition: FactoryDefinition = { version: 1, name: input.name, agent: input.agent, description: "", agentConfigDir: join(dataDir, "factories", input.name, "agent-config") };
  await put(FACTORY_FILES.definition, `${JSON.stringify(definition, null, 2)}\n`);
  for (const sub of [".agents/skills", "examples", "deps", "in", "out"]) await folder(sub);
  await put("examples/request.md", "A sample request a buyer might send. `factory try` uses it.\n");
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
    `Write ${FACTORY_FILES.readme}: what the factory does, what a buyer provides, what they get, how long it takes.`,
    `Write ${FACTORY_FILES.agents}: the work method, step by step.`,
    "Put the Skills the agent needs in .agents/skills and shared dependencies in deps/.",
    `Add a sample request in examples/, then run frely task local factory check ${input.name}.`,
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

/** Everything `factory check` looks at. Pure file inspection, no network: the resale check (D23) needs the account and is done by `submit`. */
export async function checkFactory(dir: string, options: { platform?: NodeJS.Platform } = {}): Promise<CheckIssue[]> {
  const issues: CheckIssue[] = [];
  const add = (level: CheckIssue["level"], code: string, message: string): void => { issues.push({ level, code, message }); };
  const read = (file: string): Promise<string | undefined> => readFile(join(dir, file), "utf8").catch(() => undefined);
  const readme = await read(FACTORY_FILES.readme);
  const agents = await read(FACTORY_FILES.agents);
  const definition = await read(FACTORY_FILES.definition);
  if (definition === undefined) add("error", "no_definition", `${FACTORY_FILES.definition} is missing: this folder was not created with frely task local factory init.`);
  else try { const parsed = JSON.parse(definition) as Partial<FactoryDefinition>; if (parsed.version !== 1 || typeof parsed.name !== "string" || !AGENT_IDS.includes(parsed.agent as AgentId)) add("error", "bad_definition", `${FACTORY_FILES.definition} is not a valid factory definition.`); } catch { add("error", "bad_definition", `${FACTORY_FILES.definition} is not valid JSON.`); }
  if (readme === undefined) add("error", "no_readme", `${FACTORY_FILES.readme} is missing.`);
  else {
    for (const [heading, label] of [[/what it does/iu, "What it does"], [/what you provide/iu, "What you provide"], [/what you get/iu, "What you get"], [/how long/iu, "How long it takes"]] as const) if (!sectionPresent(readme, heading)) add("error", "readme_section", `${FACTORY_FILES.readme} needs a "${label}" section.`);
    if (/describe in one or two sentences|a typical time for one round/iu.test(readme)) add("error", "readme_placeholder", `${FACTORY_FILES.readme} still holds the placeholder text from init.`);
  }
  if (agents === undefined) add("error", "no_agents", `${FACTORY_FILES.agents} is missing.`);
  else {
    if (!/\bout\//u.test(agents)) add("error", "agents_out", `${FACTORY_FILES.agents} must say that results go in out/.`);
    if (!/result\.json/u.test(agents)) add("warn", "agents_result", `${FACTORY_FILES.agents} does not mention out/result.json (the optional done / needs_input answer).`);
    if (/Work method: describe here/u.test(agents)) add("error", "agents_placeholder", `${FACTORY_FILES.agents} still holds the placeholder work method.`);
  }
  if (!(await exists(join(dir, FACTORY_FILES.ignore)))) add("warn", "no_ignore", `${FACTORY_FILES.ignore} is missing (it lists extra files to leave out of each buyer's copy).`);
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
  for (const file of [FACTORY_FILES.agents, FACTORY_FILES.readme]) { const text = file === FACTORY_FILES.agents ? agents : readme; if (text !== undefined && portPattern.test(text)) add("warn", "fixed_port", `${file} names a fixed port. Several buyers run at once: use a free port.`); }
  if ((options.platform ?? process.platform) === "win32") add("warn", "windows_login", "On Windows the factory agent cannot use your own login: it runs with its own config folder and an API key or the Frely gateway.");
  return issues;
}

export const factoryNameOf = (dir: string): string => basename(resolve(dir));
