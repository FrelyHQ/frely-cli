import assert from "node:assert/strict";
import test from "node:test";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { AcpError, runAcpTurn } from "./acp-run.js";

/** A fake ACP agent on in-memory pipes. */
function fakeAgent(options: { loadSession?: boolean; authRequired?: boolean; reply?: (prompt: string) => string; seen?: string[] } = {}) {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const clientStream = ndJsonStream(toAgent.writable, toClient.readable);
  const agentStream = ndJsonStream(toClient.writable, toAgent.readable);
  let count = 0;
  const app = agent({ name: "fake" })
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: options.loadSession === true } }))
    .onRequest(methods.agent.session.new, () => { options.seen?.push("new"); return { sessionId: `s${++count}` }; })
    .onRequest(methods.agent.session.load, async ({ params, client: ctx }) => { options.seen?.push(`load:${params.sessionId}`); await ctx.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD HISTORY " } } }); return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client: ctx }) => {
      if (options.authRequired) throw new RequestError(-32000, "Authentication required");
      const prompt = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
      const permission = await ctx.request(methods.client.session.requestPermission, { sessionId: params.sessionId, toolCall: { toolCallId: "t1" }, options: [{ optionId: "no", name: "No", kind: "reject_once" }, { optionId: "yes", name: "Yes", kind: "allow_once" }] });
      options.seen?.push(`perm:${permission.outcome.outcome === "selected" ? permission.outcome.optionId : "cancelled"}`);
      for (const part of (options.reply?.(prompt) ?? `echo: ${prompt}`).match(/.{1,6}/gu) ?? []) await ctx.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } } });
      return { stopReason: "end_turn" as const };
    });
  void app.connect(agentStream);
  return clientStream;
}

test("a turn opens a session, answers permission questions with allow, and joins the streamed answer", async () => {
  const seen: string[] = [];
  const turn = await runAcpTurn(fakeAgent({ seen }), { cwd: "/tmp", prompt: "hello there" });
  assert.deepEqual([turn.answer, turn.sessionId, turn.stopReason], ["echo: hello there", "s1", "end_turn"]);
  assert.deepEqual(seen, ["new", "perm:yes"]);
});

test("resume loads the earlier session when the agent supports it and drops the replayed history from the answer", async () => {
  const seen: string[] = [];
  const turn = await runAcpTurn(fakeAgent({ loadSession: true, seen }), { cwd: "/tmp", prompt: "more", resume: "s9" });
  assert.equal(turn.sessionId, "s9");
  assert.equal(turn.answer, "echo: more");
  assert.deepEqual(seen, ["load:s9", "perm:yes"]);
  const fresh = await runAcpTurn(fakeAgent({ loadSession: false, seen: [] }), { cwd: "/tmp", prompt: "x", resume: "s9" });
  assert.equal(fresh.sessionId, "s1", "an agent that cannot continue starts a new session");
});

test("an authentication error is reported as auth, not as a protocol failure", async () => {
  await assert.rejects(() => runAcpTurn(fakeAgent({ authRequired: true }), { cwd: "/tmp", prompt: "x" }), (error: unknown) => error instanceof AcpError && error.kind === "auth");
});
