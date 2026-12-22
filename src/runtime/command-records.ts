import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The device's record of commands: one place for the idempotency key of a call (T5) and for the process table that
 * outlives a session (T6). Each change is one JSON line of the whole record, so the last line of an id wins.
 *
 * - running: started and not finished yet.
 * - succeeded / failed: the command ran to the end (exit status 0 / not 0); the result is kept and can be replayed.
 * - aborted: stopped before the end (cancelled, timed out, stopped, session closed); running it again is safe.
 * - interrupted: the device service stopped while it ran; whether it finished is unknown, so it is never run again on its own.
 */
export type RecordState = "running" | "succeeded" | "failed" | "aborted" | "interrupted";

export interface CommandRecord {
  id: string;
  kind: "run" | "start";
  key?: string;
  fingerprint: string;
  command: string;
  cwd: string;
  startedAt: string;
  endedAt?: string;
  state: RecordState;
  exitCode?: number | null;
  signal?: string | null;
  processId?: string;
  stdout?: string;
  stderr?: string;
  /** Error text of a failed run, as the caller first received it. */
  message?: string;
  reason?: string;
  truncated?: boolean;
}

export type RecordPatch = Partial<Pick<CommandRecord, "state" | "exitCode" | "signal" | "stdout" | "stderr" | "message" | "reason">>;

export type BeginResult =
  | { outcome: "new"; record: CommandRecord }
  | { outcome: "existing"; record: CommandRecord }
  | { outcome: "conflict"; record: CommandRecord };

export const RECORD_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_RECORDS = 500;
const MAX_STORED_CHARS = 128 * 1024;
const MAX_COMMAND_CHARS = 2000;
const COMPACT_AFTER_LINES = MAX_RECORDS * 4;

export function commandFingerprint(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** `commands.jsonl` in the service's state directory, next to its other state. */
export function defaultRecordsPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "frely", "commands.jsonl");
}

const cap = (text: string | undefined): { text?: string; truncated: boolean } =>
  text === undefined ? { truncated: false } : text.length > MAX_STORED_CHARS ? { text: text.slice(0, MAX_STORED_CHARS), truncated: true } : { text, truncated: false };

export class CommandRecordStore {
  private readonly records = new Map<string, CommandRecord>();
  private readonly byKey = new Map<string, string>();
  private readonly waiters = new Map<string, Array<(record: CommandRecord) => void>>();
  private readonly ready: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private lines = 0;

  /** Without a path the records live in memory only (a session that is not the device service). */
  constructor(private readonly path?: string, private readonly now: () => number = Date.now) {
    this.ready = this.load().catch(() => undefined);
  }

  /** Waits until everything written so far is on disk. */
  async flush(): Promise<void> {
    await this.ready;
    await this.writes;
  }

  /** Claims `key` for this command, or says what already holds it. Without a key every call is new. */
  async begin(input: { kind: "run" | "start"; key?: string; fingerprint: string; command: string; cwd: string }): Promise<BeginResult> {
    await this.ready;
    this.expire();
    if (input.key !== undefined) {
      const existing = this.records.get(this.byKey.get(input.key) ?? "");
      if (existing) {
        if (existing.fingerprint !== input.fingerprint) return { outcome: "conflict", record: existing };
        if (existing.state !== "aborted") return { outcome: "existing", record: existing };
      }
    }
    const record: CommandRecord = {
      id: randomUUID(), kind: input.kind, fingerprint: input.fingerprint, command: input.command.slice(0, MAX_COMMAND_CHARS), cwd: input.cwd,
      startedAt: new Date(this.now()).toISOString(), state: "running", ...(input.key === undefined ? {} : { key: input.key }),
    };
    this.records.set(record.id, record);
    if (input.key !== undefined) this.byKey.set(input.key, record.id);
    this.persist(record);
    return { outcome: "new", record };
  }

  attachProcess(id: string, processId: string): void {
    const record = this.records.get(id);
    if (!record) return;
    record.processId = processId;
    this.persist(record);
  }

  /** Ends a record. A record that already ended keeps its first outcome. */
  finish(id: string, patch: RecordPatch): CommandRecord | undefined {
    const record = this.records.get(id);
    if (!record || record.state !== "running") return record;
    const out = cap(patch.stdout);
    const err = cap(patch.stderr);
    Object.assign(record, { ...patch, stdout: out.text, stderr: err.text, endedAt: new Date(this.now()).toISOString() });
    if (out.text === undefined) delete record.stdout;
    if (err.text === undefined) delete record.stderr;
    if (out.truncated || err.truncated) record.truncated = true;
    this.persist(record);
    for (const resolve of this.waiters.get(id) ?? []) resolve(record);
    this.waiters.delete(id);
    return record;
  }

  /** Ends the record of a managed process by its process id. */
  finishProcess(processId: string, patch: RecordPatch): void {
    const record = this.find({ processId });
    if (record) this.finish(record.id, patch);
  }

  /** Resolves when the record is no longer running. */
  waitFor(id: string, signal?: AbortSignal): Promise<CommandRecord> {
    const record = this.records.get(id);
    if (!record) return Promise.reject(new Error("Unknown record."));
    if (record.state !== "running") return Promise.resolve(record);
    return new Promise((resolve, reject) => {
      const done = (value: CommandRecord) => { signal?.removeEventListener("abort", aborted); resolve(value); };
      const aborted = () => {
        const list = this.waiters.get(id);
        if (list) this.waiters.set(id, list.filter((item) => item !== done));
        reject(signal?.reason ?? new Error("Aborted."));
      };
      if (signal?.aborted) return aborted();
      signal?.addEventListener("abort", aborted, { once: true });
      this.waiters.set(id, [...(this.waiters.get(id) ?? []), done]);
    });
  }

  find(ref: { id?: string; key?: string; processId?: string }): CommandRecord | undefined {
    if (ref.id !== undefined) return this.records.get(ref.id);
    if (ref.key !== undefined) return this.records.get(this.byKey.get(ref.key) ?? "");
    if (ref.processId !== undefined) return [...this.records.values()].find((record) => record.processId === ref.processId);
    return undefined;
  }

  /** Newest first. */
  list(limit = 50): CommandRecord[] {
    return [...this.records.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }

  private expire(): void {
    const cutoff = this.now() - RECORD_TTL_MS;
    for (const record of [...this.records.values()]) {
      if (record.state === "running" || Date.parse(record.endedAt ?? record.startedAt) >= cutoff) continue;
      this.drop(record);
    }
    const over = this.records.size - MAX_RECORDS;
    if (over > 0) for (const record of this.list(this.records.size).reverse().filter((item) => item.state !== "running").slice(0, over)) this.drop(record);
  }

  private drop(record: CommandRecord): void {
    this.records.delete(record.id);
    if (record.key !== undefined && this.byKey.get(record.key) === record.id) this.byKey.delete(record.key);
  }

  private async load(): Promise<void> {
    if (!this.path) return;
    let text = "";
    try { text = await readFile(this.path, "utf8"); } catch { return; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as CommandRecord;
        if (typeof record.id === "string" && typeof record.fingerprint === "string") this.records.set(record.id, record);
      } catch { /* A torn last line from a crash is skipped. */ }
    }
    for (const record of this.records.values()) {
      if (record.key !== undefined) {
        const held = this.records.get(this.byKey.get(record.key) ?? "");
        if (!held || held.startedAt <= record.startedAt) this.byKey.set(record.key, record.id);
      }
      // Nothing of the earlier service run is still running: what it left open has an unknown outcome.
      if (record.state === "running") Object.assign(record, { state: "interrupted", reason: "The device service stopped while this was running.", endedAt: new Date(this.now()).toISOString() });
    }
    this.expire();
    this.persistAll();
  }

  private persist(record: CommandRecord): void {
    if (!this.path) return;
    const line = `${JSON.stringify(record)}\n`;
    this.lines += 1;
    if (this.lines > COMPACT_AFTER_LINES) return this.persistAll();
    this.queue(async () => { await this.prepare(); await appendFile(this.path!, line, { mode: 0o600 }); });
  }

  /** Rewrites the file with one line per record. */
  private persistAll(): void {
    if (!this.path) return;
    const body = [...this.records.values()].map((record) => JSON.stringify(record)).join("\n");
    this.lines = this.records.size;
    const path = this.path;
    this.queue(async () => {
      await this.prepare();
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, body ? `${body}\n` : "", { mode: 0o600 });
      await rename(temporary, path);
    });
  }

  private async prepare(): Promise<void> {
    await mkdir(dirname(this.path!), { recursive: true, mode: 0o700 });
  }

  /** Disk trouble never fails a command: the records then only live in memory. */
  private queue(work: () => Promise<void>): void {
    this.writes = this.writes.then(work).catch(() => undefined);
  }
}
