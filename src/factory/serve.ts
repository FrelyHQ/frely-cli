import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { maxConcurrent } from "../task/manager.js";
import type { startTask, waitForTaskRun } from "../task/manager.js";
import { isActive, listTaskRuns, type TaskRunRecord } from "../task/run-store.js";
import type { TaskShare } from "../task/share-store.js";
import { readDelivery, type Delivery } from "./delivery.js";
import { diskFree, evaluate, looksLikeLoginFailure, LoginWatch, preventSleep } from "./guard.js";
import { downloadInbound } from "./inbound.js";
import { folderSize } from "./measure.js";
import { createSessionCopy, removeSessionCopy } from "./session-copy.js";
import { isExpired, listSessions, newSession, removeSession, saveSession, touchSession, type FactorySession } from "./sessions.js";
import { SlotScheduler } from "./slots.js";

export type FactoryShare = TaskShare & { factory: NonNullable<TaskShare["factory"]> };
export const isFactoryShare = (share: TaskShare): share is FactoryShare => share.factory !== undefined;

export interface UploadedFile { readonly name: string; readonly url: string; readonly bytes: number; readonly version: number }
export interface FactoryDeps {
  readonly start: typeof startTask;
  readonly wait: typeof waitForTaskRun;
  /** Where session folders and the session store live. */
  readonly sessionsDir: string;
  readonly instancesRoot?: string;
  /** Sends one result file to the buyer (the file transfer service, visible to this buyer only) and returns its link. */
  readonly upload?: (file: { path: string; name: string; bytes: number }, context: { contextId: string; buyer: string; version: number }) => Promise<{ url: string }>;
  readonly download?: typeof downloadInbound;
  readonly log?: (text: string) => void;
}

export type TurnState = "submitted" | "working" | "input-required" | "completed" | "failed" | "canceled";
export interface Turn {
  readonly id: string;
  readonly contextId: string;
  readonly buyer: string;
  state: TurnState;
  text?: string;
  files: UploadedFile[];
  /** Turn finished but no file could be sent: the buyer is told, nothing is delivered, nothing should be charged. */
  deliveryFailed?: boolean;
  runId?: string;
  done: Promise<void>;
}

export interface SendInput { readonly contextId?: string; readonly buyer: string; readonly text: string; readonly files: Array<{ uri: string; name?: string }> }
export type SendOutcome = { kind: "turn"; turn: Turn } | { kind: "busy"; message: string };

/**
 * One factory behind an A2A endpoint. A buyer\'s contextId is a session: its own copy of the factory folder, the agent\'s conversation
 * continued turn after turn, one turn at a time, N turns at once for the whole factory, the rest wait. A finished, idle or cancelled session
 * has its copy deleted. Delivery is `out/` (D25); a turn that produced files is `completed` only once every file has a link.
 */
export function createFactoryService(share: FactoryShare, deps: FactoryDeps) {
  const f = share.factory;
  const log = deps.log ?? (() => undefined);
  const turns = new Map<string, Turn>();
  const watch = new LoginWatch();
  let paused: string | undefined = f.pausedReason;
  const scheduler = new SlotScheduler({
    slots: f.slots, queueLimit: f.queueLimit,
    machineLimit: () => Number.MAX_SAFE_INTEGER, machineRunning: () => 0,
  });
  const waiting = new Map<string, () => void>();

  async function machineHasRoom(): Promise<boolean> { return (await listTaskRuns()).filter(isActive).length < maxConcurrent(); }

  async function load(contextId: string, buyer: string): Promise<FactorySession | undefined> {
    const existing = (await listSessions(deps.sessionsDir)).find((s) => s.contextId === contextId && s.factory === share.name);
    if (existing === undefined) return undefined;
    if (existing.buyer !== buyer) throw new Error("That conversation belongs to someone else.");
    if (isExpired(existing)) { await endSession(existing); return undefined; }
    return existing;
  }

  async function endSession(session: FactorySession): Promise<void> {
    await removeSessionCopy(session.contextId, deps.instancesRoot);
    await removeSession(deps.sessionsDir, session.contextId);
  }

  /** Called at start-up and on a timer: removes copies of expired sessions and copies no session owns. */
  async function sweep(): Promise<void> {
    const all = await listSessions(deps.sessionsDir);
    for (const session of all) if (session.factory === share.name && isExpired(session)) await endSession(session).catch(() => undefined);
    const { cleanupStaleCopies } = await import("./session-copy.js");
    const alive = new Set((await listSessions(deps.sessionsDir)).map((s) => s.contextId));
    await cleanupStaleCopies(alive, deps.instancesRoot).catch(() => []);
  }

  async function runTurn(turn: Turn, input: SendInput, session: FactorySession, resumeId: string | undefined): Promise<void> {
    const release = preventSleep();
    const startedAt = Date.now();
    try {
      turn.state = "working";
      const inDir = join(session.copyDir, "in");
      let budget = f.downloadBytes;
      for (const file of input.files) {
        const got = await (deps.download ?? downloadInbound)(file.uri, inDir, { maxBytes: budget, ...(file.name === undefined ? {} : { name: file.name }) });
        budget -= got.bytes;
      }
      const record = await deps.start(share.name, { trigger: "remote", input: input.text, workspace: "session", sessionDir: session.copyDir, ...(resumeId === undefined ? {} : { resume: resumeId }) });
      turn.runId = record.runId;
      // Wait in slices so the guard can end a turn that runs too long, writes too much or fills the disk.
      let final: TaskRunRecord = record;
      const limits = { turnSeconds: f.turnSeconds, instanceDiskBytes: f.instanceDiskBytes, freeFloorBytes: f.freeFloorBytes };
      for (;;) {
        final = await deps.wait(record.runId, 5_000);
        if (final.status !== "running" && final.status !== "queued") break;
        const verdict = evaluate({ elapsedSeconds: (Date.now() - startedAt) / 1000, instanceBytes: await folderSize(session.copyDir), diskFreeBytes: await diskFree(session.copyDir).catch(() => Number.MAX_SAFE_INTEGER) }, limits);
        if (!verdict.ok) { const { cancelTaskRun } = await import("../task/manager.js"); await cancelTaskRun(record.runId).catch(() => undefined); turn.state = "failed"; turn.text = verdict.message; return; }
      }
      const failed = final.status !== "completed";
      const reply = final.answer ?? final.error?.message ?? "";
      if (failed && looksLikeLoginFailure(`${reply} ${final.error?.message ?? ""}`)) {
        if (watch.record(true)) { paused = "The agent could not sign in three times in a row."; log(`Factory ${share.name} paused: ${paused}`); }
      } else watch.record(false);
      const delivery: Delivery = await readDelivery(session.copyDir, reply, { maxFileBytes: f.maxFileBytes, agentFailed: failed });
      const version = session.turns + 1;
      const links: UploadedFile[] = [];
      if (delivery.state === "completed" && delivery.files.length > 0) {
        if (deps.upload === undefined) { turn.state = "failed"; turn.deliveryFailed = true; turn.text = "The result could not be sent: this computer cannot upload files right now."; return; }
        try {
          for (const file of delivery.files) links.push({ name: file.path, bytes: file.bytes, version, url: (await deps.upload({ path: join(session.copyDir, "out", file.path), name: file.path, bytes: file.bytes }, { contextId: session.contextId, buyer: session.buyer, version })).url });
        } catch (error) { turn.state = "failed"; turn.deliveryFailed = true; turn.text = `The result could not be sent (${error instanceof Error ? error.message : String(error)}).`; return; }
        // The files are delivered: clear out/ so the next round starts clean.
        for (const name of await readdir(join(session.copyDir, "out"))) await rm(join(session.copyDir, "out", name), { recursive: true, force: true }).catch(() => undefined);
      }
      turn.files = links;
      const notes = delivery.rejected.length > 0 ? `\n\nNot delivered: ${delivery.rejected.map((r) => `${r.path} (${r.reason})`).join(", ")}.` : "";
      turn.text = delivery.state === "input-required" ? (delivery.question ?? delivery.summary) : `${delivery.summary}${notes}`.trim();
      turn.state = delivery.state;
      await saveSession(deps.sessionsDir, touchSession(session, { ...((final.agentSessionId ?? (final.snapshot.runner === "pi" ? "continue" : undefined)) === undefined ? {} : { agentSessionId: (final.agentSessionId ?? "continue") }), delivered: delivery.state === "completed" }));
    } catch (error) {
      turn.state = "failed";
      turn.text = error instanceof Error ? error.message : String(error);
    } finally {
      release();
      const next = scheduler.release(turn.id);
      if (next !== undefined) waiting.get(next)?.();
      waiting.delete(turn.id);
    }
  }

  /** The first running turn of a session makes its copy; later turns reuse it and continue the agent's conversation. */
  async function begin(turn: Turn, input: SendInput, existing: FactorySession | undefined): Promise<void> {
    try {
      let session = existing;
      if (session === undefined) {
        const copy = await createSessionCopy(f.dir, turn.contextId, deps.instancesRoot === undefined ? {} : { root: deps.instancesRoot });
        session = newSession({ contextId: turn.contextId, factory: share.name, buyer: input.buyer, copyDir: copy.dir });
        await saveSession(deps.sessionsDir, session);
      }
      await runTurn(turn, input, session, session.agentSessionId);
    } catch (error) {
      turn.state = "failed";
      turn.text = error instanceof Error ? error.message : String(error);
      const next = scheduler.release(turn.id);
      if (next !== undefined) waiting.get(next)?.();
      waiting.delete(turn.id);
    }
  }

  async function send(input: SendInput): Promise<SendOutcome> {
    if (paused !== undefined) return { kind: "busy", message: `This agent is paused (${paused}). Nothing was charged.` };
    if (!(await machineHasRoom())) return { kind: "busy", message: "busy: this computer is running other work. Nothing was charged. Try again later." };
    const contextId = input.contextId ?? randomUUID();
    const existing = await load(contextId, input.buyer);
    if (existing === undefined && await diskFree(deps.instancesRoot ?? f.dir).catch(() => Number.MAX_SAFE_INTEGER) < f.freeFloorBytes) return { kind: "busy", message: "busy: the provider's computer is short of disk space. Nothing was charged. Try again later." };
    const id = randomUUID();
    const admission = scheduler.request(id, input.buyer);
    if (admission.kind === "busy") return { kind: "busy", message: admission.reason === "buyer" ? "busy: your previous message is still being worked on. Nothing was charged." : "busy: this agent is handling other orders. Nothing was charged. Try again later." };
    const turn: Turn = { id, contextId, buyer: input.buyer, state: admission.kind === "run" ? "working" : "submitted", files: [], done: Promise.resolve() };
    turns.set(id, turn);
    if (admission.kind === "run") turn.done = begin(turn, input, existing);
    else turn.done = new Promise<void>((resolve) => { waiting.set(id, () => { void begin(turn, input, existing).then(resolve); }); });
    return { kind: "turn", turn };
  }

  /** The place in the queue, or undefined when the turn is running or over. */
  const position = (turnId: string): number | undefined => scheduler.position(turnId);

  async function cancel(turnId: string): Promise<void> {
    const turn = turns.get(turnId);
    if (turn === undefined || ["completed", "failed", "canceled", "input-required"].includes(turn.state)) return;
    if (scheduler.position(turnId) !== undefined) { scheduler.release(turnId); waiting.delete(turnId); turn.state = "canceled"; return; }
    turn.state = "canceled";
    if (turn.runId !== undefined) { const { cancelTaskRun } = await import("../task/manager.js"); await cancelTaskRun(turn.runId).catch(() => undefined); }
  }

  /** The owner or the buyer ends the whole conversation: the copy is deleted. */
  async function close(contextId: string, buyer: string): Promise<boolean> {
    const session = await load(contextId, buyer);
    if (session === undefined) return false;
    await endSession(session);
    return true;
  }

  return { send, sweep, cancel, close, position, pause: (reason: string) => { paused = reason; }, get paused() { return paused; }, turns };
}
