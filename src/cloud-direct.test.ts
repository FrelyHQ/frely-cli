import assert from "node:assert/strict";
import test from "node:test";
import { callCloudToolWith } from "./cloud.js";
import { CloudToolError } from "./skill/cloud-item.js";

/** A Cloud tool result exactly as the relay sends it: structuredContent on success, a JSON error part on failure. */
function relayResult(body: Record<string, unknown>, isError = false): DirectResultLike {
  return { isError, content: [{ type: "text", text: JSON.stringify(body) }] };
}

interface DirectResultLike { isError?: boolean; content?: unknown; structuredContent?: unknown; [key: string]: unknown }

function reader(result: DirectResultLike | Error, log: string[]) {
  return async () => ({
    tools: async () => { throw new Error("not used in this test"); },
    call: async () => {
      log.push("reader");
      if (result instanceof Error) throw result;
      return result;
    },
    close: async () => { log.push("reader-close"); },
  });
}

test("a Cloud call runs on the login reader alone", async () => {
  const log: string[] = [];
  const value = await callCloudToolWith("skills.install", { skill: "frely/gpt800" }, {
    openReader: reader(relayResult({ installed: true }), log),
  });
  assert.deepEqual(value, { installed: true });
  assert.deepEqual(log, ["reader", "reader-close"]);
});

test("a write the login is refused is reported as it is and never retried on another connection", async () => {
  const log: string[] = [];
  await assert.rejects(
    callCloudToolWith("keys.create", { name: "ci" }, { openReader: reader(relayResult({ error: { code: "tool_unavailable_or_forbidden" } }, true), log) }),
    (error: unknown) => error instanceof CloudToolError && error.code === "tool_unavailable_or_forbidden",
  );
  assert.deepEqual(log, ["reader", "reader-close"]);
});

test("any other Cloud failure propagates without a fallback", async () => {
  const log: string[] = [];
  await assert.rejects(
    callCloudToolWith("skills.install", { skill: "frely/gpt800" }, {
      openReader: reader(relayResult({ error: { code: "creator_pass_required" } }, true), log),
    }),
    (error: unknown) => error instanceof CloudToolError && error.code === "creator_pass_required",
  );
  assert.deepEqual(log, ["reader", "reader-close"]);
});

test("a success whose body is not a JSON object fails as invalid_operation_output", async () => {
  const log: string[] = [];
  await assert.rejects(
    callCloudToolWith("skills.install", {}, {
      openReader: reader({ isError: false, content: [{ type: "text", text: JSON.stringify("just a string") }] }, log),
    }),
    (error: unknown) => error instanceof CloudToolError && error.code === "invalid_operation_output",
  );
});
