import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type Stream } from "@agentclientprotocol/sdk";

/**
 * One generic ACP (Agent Client Protocol) client turn: start the program, say hello, open a new session or continue the given one, send the
 * prompt, collect what the agent says, and report the session id so the next turn can continue it. Nothing here is specific to an agent:
 * the program that speaks ACP is data in the task definition. The agent runs inside Frely's sandbox (this process is started in it), so its
 * permission questions are answered "allow" and it does its own file work.
 */
export interface AcpTurn {
  readonly answer: string;
  readonly sessionId: string;
  readonly stopReason: string;
}

export class AcpError extends Error {
  constructor(readonly kind: "auth" | "protocol" | "exit", message: string) { super(message); this.name = "AcpError"; }
}

export interface AcpRunOptions {
  readonly cwd: string;
  readonly prompt: string;
  /** Continue this session when the agent supports it (`session/load` or `session/resume`); otherwise a new session starts. */
  readonly resume?: string;
  readonly signal?: AbortSignal;
}

const AUTH_REQUIRED = -32000;

/** Runs one turn over an existing ACP stream. */
export async function runAcpTurn(stream: Stream, options: AcpRunOptions): Promise<AcpTurn> {
  let text = "";
  const app = client({ name: "frely" })
    .onNotification(methods.client.session.update, ({ params }) => {
      const update = params.update as { sessionUpdate?: string; content?: { type?: string; text?: string } };
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") text += update.content.text;
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      const allow = params.options.find((option) => option.kind === "allow_always") ?? params.options.find((option) => option.kind === "allow_once");
      return allow === undefined ? { outcome: { outcome: "cancelled" as const } } : { outcome: { outcome: "selected" as const, optionId: allow.optionId } };
    });
  try {
    return await app.connectWith(stream, async (agent) => {
      const init = await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "frely", version: "1" } });
      let sessionId: string | undefined;
      const caps = (init as { agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: { resume?: unknown } } }).agentCapabilities;
      if (options.resume !== undefined && caps?.loadSession === true) {
        await agent.request(methods.agent.session.load, { sessionId: options.resume, cwd: options.cwd, mcpServers: [] });
        sessionId = options.resume;
        text = ""; // a loaded session replays its history as updates: only this turn's answer counts
      } else if (options.resume !== undefined && caps?.sessionCapabilities?.resume !== undefined) {
        await agent.request(methods.agent.session.resume, { sessionId: options.resume, cwd: options.cwd, mcpServers: [] });
        sessionId = options.resume;
      }
      if (sessionId === undefined) sessionId = (await agent.request(methods.agent.session.new, { cwd: options.cwd, mcpServers: [] })).sessionId;
      const stop = await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: options.prompt }] });
      return { answer: text.trim(), sessionId, stopReason: String((stop as { stopReason?: string }).stopReason ?? "end_turn") };
    });
  } catch (error) {
    const code = (error as { code?: number }).code;
    const message = error instanceof Error ? error.message : String(error);
    throw new AcpError(code === AUTH_REQUIRED || /auth/iu.test(message) && /requir|login|sign/iu.test(message) ? "auth" : "protocol", message);
  }
}

/** Starts `command` (a shell command line that speaks ACP on stdin/stdout) and runs one turn against it. */
export async function runAcpCommand(command: string, options: AcpRunOptions & { env?: NodeJS.ProcessEnv }): Promise<AcpTurn> {
  const child = spawn(command, { cwd: options.cwd, env: options.env ?? process.env, shell: true, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const exited = new Promise<never>((_, reject) => { child.once("error", (error) => reject(new AcpError("exit", `Could not start the agent: ${error.message}`))); child.once("close", (code) => reject(new AcpError("exit", `The agent program ended before answering (exit code ${code ?? "unknown"}).`))); });
  const stream = ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
  options.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
  try {
    return await Promise.race([runAcpTurn(stream, options), exited]);
  } finally {
    child.stdin?.end();
    child.kill("SIGTERM");
  }
}
