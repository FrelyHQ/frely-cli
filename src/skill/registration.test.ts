import assert from "node:assert/strict";
import { test } from "node:test";
import { registerEmail, type PendingStore } from "./registration.js";

const memory = (): PendingStore & { value: { challengeId: string; email: string } | null } => {
  const store = { value: null as { challengeId: string; email: string } | null,
    async read() { return store.value; }, async write(next: { challengeId: string; email: string }) { store.value = next; }, async clear() { store.value = null; } };
  return store;
};

test("registerEmail mails a code and keeps the challenge for the next run", async () => {
  const store = memory(); const calls: unknown[] = [];
  const step = await registerEmail({ email: "a@example.com" }, async (name, input) => { calls.push([name, input]); return { challengeId: "c1", emailMasked: "a***@example.com", expiresIn: 600, reference: "R1" }; }, store);
  assert.deepEqual(calls, [["account.register_email", { email: "a@example.com" }]]);
  assert.deepEqual(step, { state: "code_sent", emailMasked: "a***@example.com", expiresIn: 600, reference: "R1" });
  assert.deepEqual(store.value, { challengeId: "c1", email: "a@example.com" });
});

test("registerEmail verifies the code against the kept challenge and clears it", async () => {
  const store = memory(); store.value = { challengeId: "c1", email: "a@example.com" };
  const calls: unknown[] = [];
  const step = await registerEmail({ code: "123456" }, async (name, input) => { calls.push([name, input]); return { state: "registered", email: "a@example.com" }; }, store);
  assert.deepEqual(calls, [["account.register_email", { challengeId: "c1", code: "123456" }]]);
  assert.deepEqual(step, { state: "registered", email: "a@example.com" });
  assert.equal(store.value, null);
});

test("registerEmail refuses a code with no pending request, a malformed code, and a call with neither", async () => {
  await assert.rejects(registerEmail({ code: "123456" }, async () => ({}), memory()), /--email <address> first/);
  await assert.rejects(registerEmail({ code: "12" }, async () => ({}), memory()), /six-digit/);
  await assert.rejects(registerEmail({}, async () => ({}), memory()), /needs --email/);
});

test("registerEmail keeps the challenge when the code is wrong so the user can try again", async () => {
  const store = memory(); store.value = { challengeId: "c1", email: "a@example.com" };
  await assert.rejects(registerEmail({ code: "000000" }, async () => { throw new Error("email_code_invalid"); }, store), /email_code_invalid/);
  assert.deepEqual(store.value, { challengeId: "c1", email: "a@example.com" });
});
