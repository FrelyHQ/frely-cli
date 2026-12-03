import { realpathSync } from "node:fs";
import { cliLaunchArguments } from "../cli-launch.js";
import type { LaunchAdapter, ParsedOutput, RunInput, TaskLaunch } from "./types.js";

const shellQuote = (text: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);
const entry = (): string => { try { return realpathSync(process.argv[1] ?? ""); } catch { return process.argv[1] ?? ""; } };

/** Exit code of `frely acp-run` when the agent asks to authenticate: the run is a login failure, not a task failure. */
export const ACP_AUTH_EXIT = 4;
/** What the run's error code says for that exit code. */
export const AUTH_REQUIRED_CODE = "auth_required";

/**
 * The adapter of an agent that has no dedicated code: `frely` itself is the ACP client (`acp-run`, started in the sandbox like any task
 * program, and it starts the agent as its child), or the task's own launch command runs and answers on stdout. Both read the prompt on stdin.
 */
export function launchAdapter(launch: TaskLaunch): LaunchAdapter {
  return {
    id: "agent", kind: "coding-agent", title: "The agent", binary: "", installHint: "", capabilities: { run: true, skillHost: false, gateway: false }, skillHost: "generic", hosts: [],
    runArguments: () => [],
    commandLine: ({ resume }: RunInput): string => {
      if (launch.kind === "acp") return [...cliLaunchArguments(entry(), ["acp-run"]), ...(resume === undefined ? [] : ["--resume", resume]), "--", launch.command].map(shellQuote).join(" ");
      const extra = resume !== undefined && launch.resumeArgs !== undefined ? ` ${launch.resumeArgs.replaceAll("{session}", resume === "continue" ? "" : resume)}` : "";
      return `${launch.command}${extra}`;
    },
    parseOutput: (output): ParsedOutput => {
      if (launch.kind !== "acp") return { answer: output.trim() };
      const last = output.trim().split("\n").filter((line) => line.startsWith("{")).at(-1);
      try { const value = JSON.parse(last ?? "") as { answer?: unknown; sessionId?: unknown }; return { answer: typeof value.answer === "string" ? value.answer : "", ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}) }; } catch { return { answer: output.trim() }; }
    },
  };
}
