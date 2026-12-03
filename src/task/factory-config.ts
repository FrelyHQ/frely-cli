import type { TaskDefinition } from "./definition.js";

/**
 * Who may run a task on whose login (D2). An agent runs with the login of the account that signed in to it. Sharing with yourself or
 * your Team may use the owner's own login; sharing with everyone (public) must not: a factory run uses a dedicated agent config folder
 * holding an API key or the Frely gateway, never the owner's subscription login.
 * The variable below is what each agent reads to find its config folder.
 */
export const FACTORY_CONFIG_ENV: Readonly<Record<string, string>> = {
  codex: "CODEX_HOME",
  "claude-code": "CLAUDE_CONFIG_DIR",
  // Not yet confirmed against a real pi install; the check falls back to refusing, which is the safe side.
  pi: "PI_CODING_AGENT_DIR",
};

export type ShareVisibility = "private" | "team" | "public";

/** Whether the definition points its agent at a dedicated config folder (an absolute path set in the task's env). */
export function usesFactoryConfig(definition: Pick<TaskDefinition, "runner" | "env">): boolean {
  const name = FACTORY_CONFIG_ENV[definition.runner];
  if (name === undefined) return false;
  const value = definition.env[name];
  return typeof value === "string" && value.trim() !== "";
}

/** Why a definition may not be shared with everyone, or undefined. Scripts have no login to leak. */
export function publicShareRefusal(definition: Pick<TaskDefinition, "name" | "runner" | "env">, visibility: ShareVisibility | undefined): string | undefined {
  if (visibility !== "public" || definition.runner === "script") return undefined;
  if (usesFactoryConfig(definition)) return undefined;
  const name = FACTORY_CONFIG_ENV[definition.runner];
  return `${definition.name} runs ${definition.runner} with your own login, so it cannot be shared with everyone: a caller would spend your subscription. Share it with yourself or your Team, or run it from a factory (frely task local factory init), which gives the agent its own config folder (${name}) with an API key or the Frely gateway.`;
}
