import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { flatYamlSetKeys, mergeFlatYaml, mergeYamlSection, yamlSectionSetKeys } from "../yaml-fields.js";
import type { SkillCapabilityManifest } from "./manifest-expansion.js";

/**
 * The install-time config wizard's core: a Skill version declares the data it saves (`manifest.config`, the same
 * declaration the product page shows as "Data it saves"), and this module works out which of those fields this
 * computer does not have yet, where each sensitivity belongs, and writes the answers the user gives.
 *
 * Storage follows the sensitivity mechanically, in the two skills-config layers:
 *   public  -> config.yaml `data:`        (may be tracked with a project)
 *   private -> data.local.yaml            (flat mapping, never tracked)
 *   secret  -> secrets.local.yaml, 0600   (flat mapping, never tracked)
 * Global is `~/.agents/skills-config/<skill>/`, project is `<project>/.agents/skills-config/<skill>/`.
 * Existing values are only ever checked for presence by key name; a value never leaves its file here.
 */
export type ConfigSensitivity = "public" | "private" | "secret";
export type ConfigScope = "global" | "project";
export interface SkillConfigField {
  readonly name: string;
  readonly sensitivity: ConfigSensitivity;
  readonly required: boolean;
  readonly suggestedScope: ConfigScope;
  readonly description: string;
}

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u;
const SENSITIVITIES: readonly string[] = ["public", "private", "secret"];

/** The declared saved-data fields of a manifest; a manifest without a config section (or a malformed one) declares none. */
export function configFieldsOf(manifest: SkillCapabilityManifest): SkillConfigField[] {
  const config = manifest !== null && typeof manifest === "object" ? (manifest as Record<string, unknown>).config : undefined;
  const fields = config !== null && typeof config === "object" ? (config as Record<string, unknown>).fields : undefined;
  if (!Array.isArray(fields)) return [];
  const seen = new Set<string>();
  return fields.flatMap((item): SkillConfigField[] => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    const field = item as Record<string, unknown>;
    if (typeof field.name !== "string" || !FIELD_NAME.test(field.name) || seen.has(field.name)) return [];
    if (typeof field.sensitivity !== "string" || !SENSITIVITIES.includes(field.sensitivity)) return [];
    seen.add(field.name);
    return [{
      name: field.name,
      sensitivity: field.sensitivity as ConfigSensitivity,
      required: field.required === true,
      suggestedScope: field.suggestedScope === "global" ? "global" : "project",
      description: typeof field.description === "string" && field.description.trim() !== "" ? field.description.trim().slice(0, 200) : field.name,
    }];
  }).slice(0, 64);
}

export const CONFIG_FILES: Record<ConfigSensitivity, string> = {
  public: "config.yaml", private: "data.local.yaml", secret: "secrets.local.yaml",
};

export function skillConfigDir(scope: ConfigScope, skill: string, home = homedir(), projectDir = process.cwd()): string {
  return scope === "global"
    ? join(home, ".agents", "skills-config", skill)
    : join(resolve(projectDir), ".agents", "skills-config", skill);
}

async function readText(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

/** Which declared fields one layer already has, by sensitivity file; presence only, never a value. */
export async function presentConfigFields(dir: string): Promise<Record<ConfigSensitivity, Set<string>>> {
  const [config, data, secrets] = await Promise.all([
    readText(join(dir, CONFIG_FILES.public)), readText(join(dir, CONFIG_FILES.private)), readText(join(dir, CONFIG_FILES.secret)),
  ]);
  return { public: yamlSectionSetKeys(config, "data"), private: flatYamlSetKeys(data), secret: flatYamlSetKeys(secrets) };
}

export interface ConfigSetupField extends SkillConfigField {
  /** Layers that already hold this field (in its sensitivity's file). */
  readonly presentIn: readonly ConfigScope[];
  readonly missing: boolean;
}
export interface ConfigSetupPlan {
  readonly skill: string;
  readonly fields: readonly ConfigSetupField[];
  /** Fields no layer holds yet: the only ones the wizard asks for. */
  readonly missing: readonly ConfigSetupField[];
  readonly complete: boolean;
}

/**
 * What installing this Skill still needs on this computer. A field already in the global layer (an applicant
 * promoted once) or in this project is not asked again; only the missing fields are.
 */
export async function planConfigSetup(input: {
  readonly skill: string;
  readonly manifest: SkillCapabilityManifest;
  readonly home?: string;
  readonly projectDir?: string;
}): Promise<ConfigSetupPlan> {
  const declared = configFieldsOf(input.manifest);
  const [global, project] = await Promise.all([
    presentConfigFields(skillConfigDir("global", input.skill, input.home, input.projectDir)),
    presentConfigFields(skillConfigDir("project", input.skill, input.home, input.projectDir)),
  ]);
  const fields = declared.map((field): ConfigSetupField => {
    const presentIn: ConfigScope[] = [
      ...(global[field.sensitivity].has(field.name) ? ["global" as const] : []),
      ...(project[field.sensitivity].has(field.name) ? ["project" as const] : []),
    ];
    return { ...field, presentIn, missing: presentIn.length === 0 };
  });
  const missing = fields.filter(field => field.missing);
  return { skill: input.skill, fields, missing, complete: missing.length === 0 };
}

/**
 * Write the user's answers into one layer, each field to its sensitivity's file, merging with what is there.
 * Empty answers are skipped (an optional field left blank stays unset). Returns the files written, by name.
 */
export async function writeConfigValues(input: {
  readonly skill: string;
  readonly scope: ConfigScope;
  readonly values: ReadonlyArray<{ readonly field: SkillConfigField; readonly value: string }>;
  readonly home?: string;
  readonly projectDir?: string;
}): Promise<string[]> {
  const dir = skillConfigDir(input.scope, input.skill, input.home, input.projectDir);
  const bySensitivity = new Map<ConfigSensitivity, Array<readonly [string, string]>>();
  for (const { field, value } of input.values) {
    if (value === "") continue;
    bySensitivity.set(field.sensitivity, [...(bySensitivity.get(field.sensitivity) ?? []), [field.name, value] as const]);
  }
  if (bySensitivity.size === 0) return [];
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  for (const [sensitivity, entries] of bySensitivity) {
    const path = join(dir, CONFIG_FILES[sensitivity]);
    const existing = await readText(path);
    const next = sensitivity === "public" ? mergeYamlSection(existing, "data", entries) : mergeFlatYaml(existing, entries);
    await writeFile(path, next, { mode: sensitivity === "public" ? 0o644 : 0o600 });
    if (sensitivity !== "public") await chmod(path, 0o600);
    written.push(path);
  }
  return written;
}

export interface SecretDropSuggestion {
  readonly label: string;
  readonly target: {
    readonly kind: "file"; readonly path: string; readonly owner: string; readonly group: string; readonly mode: string;
    readonly format: "yaml";
    readonly fields: ReadonlyArray<{ readonly name: string; readonly label: string; readonly type: "password" | "text"; readonly required: boolean }>;
  };
}

/**
 * How an agent gets the missing fields filled without ever seeing a value: one secret_drop per config file of
 * the chosen scope (chunked to the drop's 8-field limit), secret fields as password boxes. The user types on
 * the approval page, which shows the destination file, and the device merges the answers into that file.
 */
export function secretDropSuggestions(plan: ConfigSetupPlan, scope: ConfigScope, home = homedir(), projectDir = process.cwd()): SecretDropSuggestion[] {
  const dir = skillConfigDir(scope, plan.skill, home, projectDir);
  const me = userInfo();
  const suggestions: SecretDropSuggestion[] = [];
  for (const sensitivity of ["secret", "private", "public"] as const) {
    if (sensitivity === "public") continue; // public fields live under data: in config.yaml; the terminal wizard writes those
    const fields = plan.missing.filter(field => field.sensitivity === sensitivity);
    for (let at = 0; at < fields.length; at += 8) {
      const chunk = fields.slice(at, at + 8);
      suggestions.push({
        label: `${plan.skill} config (${scope}): ${chunk.map(field => field.description).join(", ")}`.slice(0, 200),
        target: {
          kind: "file", path: join(dir, CONFIG_FILES[sensitivity]), owner: me.username, group: me.username,
          mode: "0600", format: "yaml",
          fields: chunk.map(field => ({
            name: field.name, label: field.description.slice(0, 80),
            type: sensitivity === "secret" ? "password" as const : "text" as const, required: field.required,
          })),
        },
      });
    }
  }
  return suggestions;
}

/** One-line-per-field summary for install output; names, sensitivity and where a field already lives, never values. */
export function formatConfigSetup(plan: ConfigSetupPlan): string {
  if (plan.fields.length === 0) return "";
  if (plan.complete) return `Saved data: all ${plan.fields.length} declared field${plan.fields.length === 1 ? " is" : "s are"} already configured on this computer.\n`;
  const lines = plan.missing.map(field =>
    `  ${field.name} (${field.sensitivity}${field.required ? ", required" : ""}, suggested ${field.suggestedScope}) — ${field.description}`);
  return `Saved data: this Skill stores ${plan.fields.length} field${plan.fields.length === 1 ? "" : "s"} in your Skill config; ${plan.missing.length} not set yet:\n${lines.join("\n")}\n`;
}
