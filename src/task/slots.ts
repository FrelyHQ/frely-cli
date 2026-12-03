/**
 * Slots for one shared task (D9) inside a machine-wide cap (D32): N running turns, the rest wait in a queue and are told their place; one turn
 * per buyer at a time. Full means "busy" and nothing is charged.
 */
export type Admission = { kind: "run" } | { kind: "queued"; position: number } | { kind: "busy"; reason: "machine" | "queue" | "buyer" };

export interface SlotOptions { readonly slots: number; readonly queueLimit: number; readonly machineLimit: () => number; readonly machineRunning: () => number }

export class SlotScheduler {
  private readonly running = new Set<string>();
  private readonly queue: string[] = [];
  private readonly buyerOf = new Map<string, string>();
  constructor(private readonly options: SlotOptions) {}

  /** `turnId` is unique per turn; `buyer` is the irreversible buyer mark. */
  request(turnId: string, buyer: string): Admission {
    for (const [id, mark] of this.buyerOf) if (mark === buyer && (this.running.has(id) || this.queue.includes(id))) return { kind: "busy", reason: "buyer" };
    this.buyerOf.set(turnId, buyer);
    if (this.running.size < this.options.slots && this.options.machineRunning() < this.options.machineLimit()) { this.running.add(turnId); return { kind: "run" }; }
    if (this.queue.length >= this.options.queueLimit) { this.buyerOf.delete(turnId); return { kind: "busy", reason: this.running.size < this.options.slots ? "machine" : "queue" }; }
    this.queue.push(turnId);
    return { kind: "queued", position: this.queue.length };
  }

  position(turnId: string): number | undefined { const i = this.queue.indexOf(turnId); return i < 0 ? undefined : i + 1; }

  /** A turn ended or was cancelled; returns the queued turn that may start now, if any. */
  release(turnId: string): string | undefined {
    this.running.delete(turnId);
    this.buyerOf.delete(turnId);
    const queued = this.queue.indexOf(turnId);
    if (queued >= 0) this.queue.splice(queued, 1);
    if (this.running.size < this.options.slots && this.options.machineRunning() < this.options.machineLimit() && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.running.add(next);
      return next;
    }
    return undefined;
  }

  get runningCount(): number { return this.running.size; }
  get queuedCount(): number { return this.queue.length; }
}
