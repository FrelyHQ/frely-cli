import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AGENT_IDS } from "../agents/registry.js";
import type { AgentId } from "../agents/types.js";
import { ensureWorkRoot } from "../runtime/work-root.js";
import { checkFactory, defaultFactoriesRoot, FACTORY_FILES, initFactory, validateFactoryName } from "./scaffold.js";
import { probeHardware, recommend } from "./probe.js";

export interface FactoryIo { out(text: string): void; err(text: string): void }

export const FACTORY_USAGE = `Usage:
  frely task local factory init <name> [--dir <folder>] [--agent pi|codex|claude-code] [--json]
  frely task local factory check <name|folder> [--json]
  frely task local factory probe [<name|folder>] [--json]
  frely task local factory try <name|folder> [--json]
  frely task local factory remove <name|folder> [--delete-files] [--json]
`;

const valueOf = (args: readonly string[], name: string): string | undefined => { const i = args.lastIndexOf(name); return i < 0 ? undefined : args[i + 1]; };
const positional = (args: readonly string[]): string[] => args.filter((arg, i) => !arg.startsWith("--") && !(i > 0 && ["--dir", "--agent"].includes(args[i - 1]!)));

/** A factory is named (default folder) or given as a folder path. */
export function factoryDir(nameOrPath: string, home?: string): string {
  return /[\\/]/u.test(nameOrPath) || nameOrPath.startsWith(".") ? resolve(nameOrPath) : join(defaultFactoriesRoot(home), nameOrPath);
}

const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** `frely task local factory ...`: returns the exit code. init, check and probe write nothing outside the factory folder and the work area. */
export async function runFactoryCommand(args: readonly string[], io: FactoryIo, options: { home?: string } = {}): Promise<number> {
  const [action, ...rest] = args;
  const json = rest.includes("--json");
  try {
    if (action === "init") {
      const [name] = positional(rest);
      if (name === undefined) { io.err(FACTORY_USAGE); return 2; }
      validateFactoryName(name);
      const agent = (valueOf(rest, "--agent") ?? "codex") as AgentId;
      if (!AGENT_IDS.includes(agent)) throw new Error(`--agent must be ${AGENT_IDS.join(", ")}.`);
      const dir = valueOf(rest, "--dir");
      const result = await initFactory({ name, agent, ...(dir === undefined ? {} : { dir }), ...(options.home === undefined ? {} : { home: options.home }) });
      io.out(json ? `${JSON.stringify(result, null, 2)}\n` : `Created factory ${name} in ${result.dir}\n${result.created.map((item) => `  ${item}`).join("\n")}\nNext:\n${result.next.map((item, i) => `  ${i + 1}. ${item}`).join("\n")}\n`);
      return 0;
    }
    if (action === "check") {
      const [target] = positional(rest);
      if (target === undefined) { io.err(FACTORY_USAGE); return 2; }
      const dir = factoryDir(target, options.home);
      const issues = await checkFactory(dir);
      const errors = issues.filter((issue) => issue.level === "error").length;
      io.out(json ? `${JSON.stringify({ dir, ok: errors === 0, issues }, null, 2)}\n` : issues.length === 0 ? `${dir}: no problems found.\n` : `${issues.map((issue) => `${issue.level === "error" ? "error" : "warning"}: ${issue.message}`).join("\n")}\n${errors === 0 ? "Only warnings: you can go on." : `${errors} problem${errors === 1 ? "" : "s"} to fix first.`}\n`);
      return errors === 0 ? 0 : 1;
    }
    if (action === "probe") {
      const [target] = positional(rest);
      if (target !== undefined) await readFile(join(factoryDir(target, options.home), FACTORY_FILES.definition), "utf8").catch(() => { throw new Error(`${factoryDir(target, options.home)} is not a factory (no ${FACTORY_FILES.definition}).`); });
      const root = await ensureWorkRoot();
      const hardware = await probeHardware(root);
      const recommendation = recommend(hardware);
      io.out(json ? `${JSON.stringify({ hardware, recommendation, basis: "defaults: no trial run yet" }, null, 2)}\n`
        : `This computer: ${hardware.cpuCores} cores, ${gb(hardware.memoryTotalBytes)} memory, ${gb(hardware.diskFreeBytes)} free disk, copies ${hardware.cloneCopy ? "are cheap clones" : "are full copies"}.\n`
        + `Suggested start (a trial run will refine it): ${recommendation.slots} at a time, ${recommendation.instances} copies, ${gb(recommendation.diskBudgetBytes)} disk, ${mb(recommendation.outputLimitBytes)} per result, ${Math.round(recommendation.turnSeconds / 60)} min per turn.\n`);
      return 0;
    }
    if (action === "try") {
      const [target] = positional(rest);
      if (target === undefined) { io.err(FACTORY_USAGE); return 2; }
      const { tryFactory } = await import("./lifecycle.js");
      const report = await tryFactory(factoryDir(target, options.home));
      io.out(json ? `${JSON.stringify(report, null, 2)}\n` : `${report.ok ? "The trial round worked." : `The trial round did not work: ${report.error ?? report.state}`}\n`
        + `Time ${report.seconds} s, disk growth ${mb(report.instanceGrowthBytes)}, result ${mb(report.outputBytes)} in ${report.files.length} file(s).\n`
        + `Not measured yet: ${report.notMeasured.join(", ")} (defaults used).\nSuggested: ${report.recommendation.slots} at a time, ${report.recommendation.instances} copies, ${Math.round(report.recommendation.turnSeconds / 60)} min per turn.\n`);
      return report.ok ? 0 : 1;
    }
    if (action === "remove") {
      const [target] = positional(rest);
      if (target === undefined) { io.err(FACTORY_USAGE); return 2; }
      const { removeFactory } = await import("./lifecycle.js");
      const result = await removeFactory(factoryDir(target, options.home), { deleteFiles: rest.includes("--delete-files") });
      io.out(json ? `${JSON.stringify(result, null, 2)}\n` : `Stopped selling: ${result.unshared ? "yes" : "it was not listed"}. Sessions ended: ${result.sessionsRemoved}. Agent config folder removed: ${result.configRemoved ? "yes" : "no"}. Factory folder ${result.filesRemoved ? "deleted" : "kept"}.\n`);
      return 0;
    }
    io.err(FACTORY_USAGE);
    return action === undefined || action === "help" ? 0 : 2;
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
