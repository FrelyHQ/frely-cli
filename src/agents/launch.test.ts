import assert from "node:assert/strict";
import test from "node:test";
import { launchAdapter } from "./launch.js";
import { looksLikeLoginFailure } from "../task/guard.js";
import { buildDefinition, taskHash } from "../task/definition.js";

test("an ACP launch runs frely acp-run with the agent command and the resume id", () => {
  const adapter = launchAdapter({ kind: "acp", command: "npx codex-acp" });
  const line = adapter.commandLine!({ outputFile: "o", resume: "s1" });
  assert.match(line, /acp-run --resume s1 -- 'npx codex-acp'$/u);
  assert.doesNotMatch(adapter.commandLine!({ outputFile: "o" }), /--resume/u);
  assert.deepEqual(adapter.parseOutput('noise\n{"answer":"done","sessionId":"abc"}\n', ""), { answer: "done", sessionId: "abc" });
});

test("a command launch adds the resume arguments with the session id", () => {
  const adapter = launchAdapter({ kind: "command", command: "mybot --headless", resumeArgs: "--session {session}" });
  assert.equal(adapter.commandLine!({ outputFile: "o" }), "mybot --headless");
  assert.equal(adapter.commandLine!({ outputFile: "o", resume: "x9" }), "mybot --headless --session x9");
  assert.deepEqual(adapter.parseOutput("hello\n", ""), { answer: "hello" });
});

test("the launch data is part of the task and the hash; an agent task needs it", () => {
  const base = { name: "t", command: "go", cwd: "/tmp" };
  const a = buildDefinition({ ...base, runner: "agent", launch: { kind: "acp", command: "a" } });
  const b = buildDefinition({ ...base, runner: "agent", launch: { kind: "acp", command: "b" } });
  assert.notEqual(taskHash(a), taskHash(b));
  assert.throws(() => buildDefinition({ ...base, runner: "agent" }), /launch command/u);
  assert.throws(() => buildDefinition({ ...base, launch: { kind: "acp", command: "a" } }), /agent task only/u);
});

test("an auth_required error counts as a login failure whatever its text", () => {
  assert.ok(looksLikeLoginFailure("something odd", "auth_required"));
  assert.ok(!looksLikeLoginFailure("something odd", "failed"));
});
