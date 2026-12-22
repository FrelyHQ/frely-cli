import { createInterface } from "node:readline/promises";
import {
  formatConfigSetup, planConfigSetup, secretDropSuggestions, writeConfigValues,
  type ConfigScope, type ConfigSetupPlan,
} from "./skill/config-wizard.js";
import type { SkillCapabilityManifest } from "./skill/manifest-expansion.js";

/**
 * The install wizard as the user meets it. In a terminal it asks, once, where the missing saved-data fields
 * should live (this project or this computer's global config; the manifest's suggestion is the default) and
 * then only for the fields no layer holds yet, secret ones with echo off. Outside a terminal (an agent ran
 * the install) it never prompts and never takes a value: it returns the plan plus ready-made secret_drop
 * targets, so the user fills the fields on the approval page and the agent sees no value.
 */
export interface ConfigSetupOutcome {
  readonly plan: ConfigSetupPlan;
  /** Scope the answers were written to, or null when nothing was written here. */
  readonly writtenScope: ConfigScope | null;
  readonly writtenFiles: readonly string[];
  /** For an agent caller: secret_drop calls that fill the missing private/secret fields of each scope. */
  readonly secretDrop: { readonly global: ReturnType<typeof secretDropSuggestions>; readonly project: ReturnType<typeof secretDropSuggestions> } | null;
}

export async function runConfigWizard(input: {
  readonly skill: string;
  readonly manifest: SkillCapabilityManifest;
  readonly interactive: boolean;
  readonly configScope?: ConfigScope | "skip";
  readonly projectDir?: string;
  readonly write: (text: string) => void;
  readonly promptLine?: (question: string, secret: boolean) => Promise<string>;
}): Promise<ConfigSetupOutcome | null> {
  const plan = await planConfigSetup({ skill: input.skill, manifest: input.manifest, ...(input.projectDir ? { projectDir: input.projectDir } : {}) });
  if (plan.fields.length === 0) return null;
  if (plan.complete || input.configScope === "skip") {
    return { plan, writtenScope: null, writtenFiles: [], secretDrop: null };
  }
  if (!input.interactive) {
    return {
      plan, writtenScope: null, writtenFiles: [],
      secretDrop: {
        global: secretDropSuggestions(plan, "global", undefined, input.projectDir),
        project: secretDropSuggestions(plan, "project", undefined, input.projectDir),
      },
    };
  }
  const prompt = input.promptLine ?? terminalPrompt;
  input.write(formatConfigSetup(plan));
  const suggested: ConfigScope = plan.missing.every(field => field.suggestedScope === "global") ? "global"
    : plan.missing.every(field => field.suggestedScope === "project") ? "project" : "global";
  let scope = input.configScope;
  if (scope === undefined) {
    const answer = (await prompt(`Store these in [g]lobal config for this computer or [p]roject config here? (default ${suggested === "global" ? "g" : "p"}, s to skip) `, false)).trim().toLowerCase();
    if (answer === "s" || answer === "skip") return { plan, writtenScope: null, writtenFiles: [], secretDrop: null };
    scope = answer === "p" || answer === "project" ? "project" : answer === "g" || answer === "global" ? "global" : suggested;
  }
  const values: Array<{ field: ConfigSetupPlan["missing"][number]; value: string }> = [];
  for (const field of plan.missing) {
    const value = await prompt(`${field.description} (${field.name}, ${field.sensitivity}${field.required ? ", required" : ", optional, Enter to skip"}): `, field.sensitivity === "secret");
    values.push({ field, value: value.trim() });
  }
  const writtenFiles = await writeConfigValues({ skill: input.skill, scope, values, ...(input.projectDir ? { projectDir: input.projectDir } : {}) });
  const after = await planConfigSetup({ skill: input.skill, manifest: input.manifest, ...(input.projectDir ? { projectDir: input.projectDir } : {}) });
  input.write(after.complete
    ? `Saved to ${scope} config. All declared fields are set.\n`
    : `Saved to ${scope} config. Still unset: ${after.missing.map(field => field.name).join(", ")}.\n`);
  return { plan: after, writtenScope: scope, writtenFiles, secretDrop: null };
}

/** Terminal prompt; a secret answer is read with echo off so it never lands in scrollback. */
async function terminalPrompt(question: string, secret: boolean): Promise<string> {
  if (!secret || !process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(question); } finally { rl.close(); }
  }
  process.stdout.write(question);
  return new Promise((resolvePromise) => {
    const stdin = process.stdin;
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n" || char === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolvePromise(value);
          return;
        }
        if (char === "\u0003") { stdin.setRawMode(false); process.stdout.write("\n"); process.exit(130); }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    stdin.on("data", onData);
  });
}

/** The JSON shape install and config-setup print for an agent caller: field names and drop targets, no values. */
export function configSetupJson(outcome: ConfigSetupOutcome): Record<string, unknown> {
  return {
    skill: outcome.plan.skill,
    complete: outcome.plan.complete,
    fields: outcome.plan.fields.map(field => ({
      name: field.name, sensitivity: field.sensitivity, required: field.required,
      suggestedScope: field.suggestedScope, description: field.description, presentIn: field.presentIn, missing: field.missing,
    })),
    ...(outcome.writtenScope ? { writtenScope: outcome.writtenScope, writtenFiles: outcome.writtenFiles } : {}),
    ...(outcome.secretDrop ? {
      next: "Ask the user whether these fields belong in global or project config, then call secret_drop once per target of that scope; the user types the values on the approval page and you never see them. Public fields, if any, are set with frely item config-setup in a terminal.",
      secretDrop: outcome.secretDrop,
    } : {}),
  };
}
