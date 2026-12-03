/**
 * The variable each agent reads to find its own login and settings folder (`frely task local add --agent-config <dir>`). Optional: how the
 * agent gets its model (subscription login, API key, local model, the Frely gateway) is the owner's choice; Frely does not decide it.
 */
export const AGENT_CONFIG_ENV: Readonly<Record<string, string>> = {
  codex: "CODEX_HOME",
  "claude-code": "CLAUDE_CONFIG_DIR",
  pi: "PI_CODING_AGENT_DIR",
};
