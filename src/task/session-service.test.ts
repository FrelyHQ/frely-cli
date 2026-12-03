import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TaskRunRecord } from "./run-store.js";
import type { TaskShare } from "./share-store.js";
import { createSessionService, type SessionShare } from "./session-service.js";
import { looksLikeLoginFailure, evaluate } from "./guard.js";

const GB = 1024 ** 3;
async function setup(overrides: Partial<NonNullable<TaskShare["session"]>> = {}) {
  const base = await mkdtemp(join(tmpdir(), "frely-serve-"));
  const dir = join(base, "task-folder"); await mkdir(dir); await writeFile(join(dir, "AGENTS.md"), "rules");
  const share: SessionShare = { name: "shop", approvedHash: "h", workspace: "session", allowCredit: false, description: "", serviceShareId: "s", port: 1, sharedAt: "", session: { dir, slots: 1, queueLimit: 1, maxFileBytes: 1000, turnSeconds: 600, downloadBytes: 1000, instanceDiskBytes: 10 * GB, freeFloorBytes: 0, ...overrides } };
  const calls: Array<{ resume?: string; sessionDir?: string; input?: string }> = [];
  let behaviour: (sessionDir: string) => Promise<Partial<TaskRunRecord>> = async () => ({});
  const records = new Map<string, TaskRunRecord>();
  const uploads: string[] = [];
  const gate: { release?: () => void; hold?: Promise<void> } = {};
  const deps = {
    sessionsDir: join(base, "state"), instancesRoot: join(base, "instances"),
    start: (async (_name: string, options: { sessionDir?: string; resume?: string; input?: string }) => {
      calls.push({ ...options });
      const patch = await behaviour(options.sessionDir!);
      const record = { version: 1, runId: `run-${calls.length}`, snapshot: { runner: "codex", name: "shop" }, status: "completed", ...patch } as unknown as TaskRunRecord;
      records.set(record.runId, record);
      return record;
    }) as never,
    wait: (async (runId: string) => { if (gate.hold) await gate.hold; return records.get(runId)!; }) as never,
    upload: async (file: { name: string }) => { uploads.push(file.name); return { url: `https://files.example/${file.name}` }; },
  };
  return { share, deps, calls, uploads, base, gate, setBehaviour: (fn: typeof behaviour) => { behaviour = fn; } };
}

test("a session keeps its copy, resumes the agent, delivers out/ files by link and clears out/", async () => {
  const t = await setup();
  const service = createSessionService(t.share, t.deps);
  t.setBehaviour(async (dir) => { await writeFile(join(dir, "out", "movie.mp4"), "12345"); return { answer: "Done", agentSessionId: "agent-1" }; });
  const first = await service.send({ buyer: "A", text: "make it", files: [] });
  assert.equal(first.kind, "turn");
  if (first.kind !== "turn") return;
  await first.turn.done;
  assert.equal(first.turn.state, "completed");
  assert.deepEqual(first.turn.files.map((f) => [f.name, f.url, f.version]), [["movie.mp4", "https://files.example/movie.mp4", 1]]);
  assert.equal(t.calls[0]!.resume, undefined);
  assert.deepEqual(await readdir(join(t.calls[0]!.sessionDir!, "out")), [], "out/ is emptied after delivery");
  assert.ok(!(await readdir(t.calls[0]!.sessionDir!)).includes("deps"));
  // follow-up in the same conversation continues the agent session in the same copy
  t.setBehaviour(async () => ({ answer: "Changed", agentSessionId: "agent-1" }));
  const second = await service.send({ buyer: "A", contextId: first.turn.contextId, text: "bigger", files: [] });
  assert.equal(second.kind, "turn"); if (second.kind === "turn") await second.turn.done;
  assert.equal(t.calls[1]!.resume, "agent-1");
  assert.equal(t.calls[1]!.sessionDir, t.calls[0]!.sessionDir);
  // someone else cannot use this conversation
  await assert.rejects(() => service.send({ buyer: "B", contextId: first.turn.contextId, text: "hi", files: [] }), /someone else/u);
  // closing deletes the copy
  assert.equal(await service.close(first.turn.contextId, "A"), true);
  assert.deepEqual(await readdir(join(t.base, "instances")), []);
});

test("needs_input becomes input-required, and a delivery that cannot be uploaded is a failure, not a completion", async () => {
  const t = await setup();
  const service = createSessionService(t.share, t.deps);
  t.setBehaviour(async (dir) => { await writeFile(join(dir, "out", "result.json"), JSON.stringify({ status: "needs_input", question: "Colour?" })); return { answer: "?" }; });
  const ask = await service.send({ buyer: "A", text: "x", files: [] });
  if (ask.kind === "turn") { await ask.turn.done; assert.deepEqual([ask.turn.state, ask.turn.text], ["input-required", "Colour?"]); }
  const noUpload = await setup();
  const svc = createSessionService(noUpload.share, { ...noUpload.deps, upload: undefined as never });
  noUpload.setBehaviour(async (dir) => { await writeFile(join(dir, "out", "a.txt"), "hello"); return { answer: "ok" }; });
  const out = await svc.send({ buyer: "A", text: "x", files: [] });
  if (out.kind === "turn") { await out.turn.done; assert.equal(out.turn.state, "failed"); assert.equal(out.turn.deliveryFailed, true); assert.deepEqual(out.turn.files, []); }
});

test("one turn per buyer, N at a time, the rest wait with a place, then busy", async () => {
  const t = await setup();
  let open!: () => void; t.gate.hold = new Promise<void>((resolve) => { open = resolve; });
  const service = createSessionService(t.share, t.deps);
  t.setBehaviour(async () => ({ answer: "ok" }));
  const a = await service.send({ buyer: "A", text: "1", files: [] });
  const again = await service.send({ buyer: "A", text: "2", files: [] });
  assert.equal(again.kind, "busy");
  const b = await service.send({ buyer: "B", text: "3", files: [] });
  assert.equal(b.kind, "turn"); if (b.kind === "turn") { assert.equal(b.turn.state, "submitted"); assert.equal(service.position(b.turn.id), 1); }
  const c = await service.send({ buyer: "C", text: "4", files: [] });
  assert.equal(c.kind, "busy");
  open();
  if (a.kind === "turn") await a.turn.done;
  if (b.kind === "turn") { await b.turn.done; assert.equal(b.turn.state, "completed"); }
  assert.equal(t.calls.length, 2);
});

test("three login failures in a row pause the shared task and answer busy without charging", async () => {
  const t = await setup();
  const service = createSessionService(t.share, t.deps);
  t.setBehaviour(async () => ({ status: "failed", answer: "Error: not logged in", error: { code: "exit", message: "Please run /login" } } as never));
  for (let i = 0; i < 3; i += 1) { const r = await service.send({ buyer: `u${i}`, text: "x", files: [] }); if (r.kind === "turn") await r.turn.done; }
  assert.match(service.paused ?? "", /three times/u);
  const after = await service.send({ buyer: "z", text: "x", files: [] });
  assert.equal(after.kind, "busy");
  assert.ok(looksLikeLoginFailure("401 Unauthorized"));
  assert.ok(!looksLikeLoginFailure("syntax error in file"));
});

test("a buyer file that cannot be downloaded fails the turn before the agent runs", async () => {
  const t = await setup();
  const service = createSessionService(t.share, { ...t.deps, download: async () => { throw new Error("That link points at a private or local address."); } });
  const r = await service.send({ buyer: "A", text: "x", files: [{ uri: "https://10.0.0.1/a" }] });
  if (r.kind === "turn") { await r.turn.done; assert.equal(r.turn.state, "failed"); assert.match(r.turn.text ?? "", /private/u); }
  assert.equal(t.calls.length, 0);
});

test("the guard stops a turn on time, memory, instance disk or low free disk", () => {
  const limits = { turnSeconds: 60, memoryBytes: 1 * GB, instanceDiskBytes: 1 * GB, freeFloorBytes: 5 * GB };
  const ok = { elapsedSeconds: 10, memoryBytes: 1, instanceBytes: 1, diskFreeBytes: 10 * GB };
  assert.equal(evaluate(ok, limits).ok, true);
  for (const [patch, reason] of [[{ elapsedSeconds: 61 }, "time"], [{ memoryBytes: 2 * GB }, "memory"], [{ instanceBytes: 2 * GB }, "instance-disk"], [{ diskFreeBytes: 1 }, "disk-free"]] as const) {
    const verdict = evaluate({ ...ok, ...patch }, limits);
    assert.equal(verdict.ok, false); if (!verdict.ok) assert.equal(verdict.reason, reason);
  }
});

test("inbound files: https only, no private addresses, no redirects, size capped, names cleaned", async () => {
  const { downloadInbound } = await import("./inbound.js");
  const dir = await mkdtemp(join(tmpdir(), "frely-in-"));
  const ok = (body: string, extra: Record<string, string> = {}) => (async () => new Response(body, { headers: extra })) as unknown as typeof fetch;
  const pub = async () => ["93.184.216.34"];
  await assert.rejects(() => downloadInbound("http://example.com/a", dir, { maxBytes: 10, resolve: pub }), /https/u);
  await assert.rejects(() => downloadInbound("https://intranet/a", dir, { maxBytes: 10, resolve: async () => ["10.0.0.5"] }), /private/u);
  await assert.rejects(() => downloadInbound("https://example.com/a", dir, { maxBytes: 3, resolve: pub, fetchFn: ok("12345") }), /larger/u);
  assert.deepEqual(await readdir(dir), [], "nothing is kept when the cap is hit");
  const got = await downloadInbound("https://example.com/x/..%2F..%2Fevil.txt", dir, { maxBytes: 100, resolve: pub, fetchFn: ok("hello"), name: "../../evil name.txt" });
  assert.equal(got.bytes, 5);
  assert.deepEqual(await readdir(dir), ["evil name.txt"]);
});

test("pi keeps its conversation only for session runs and continues it on later turns", async () => {
  const { piAdapter } = await import("../agents/pi.js");
  assert.deepEqual(piAdapter.runArguments({ outputFile: "x" }), ["-p", "--no-session"]);
  assert.deepEqual(piAdapter.runArguments({ outputFile: "x", persist: true }), ["-p"]);
  assert.deepEqual(piAdapter.runArguments({ outputFile: "x", persist: true, resume: "continue" }), ["-p", "--continue"]);
});
