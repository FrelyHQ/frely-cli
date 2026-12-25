type Mode = "read" | "write";

type Job<T> = {
  mode: Mode;
  work: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

export class FairRwScheduler {
  private activeReaders = 0;
  private activeShared = 0;
  private writer = false;
  private readonly queue: Job<unknown>[] = [];
  private readonly sharedQueue: Job<unknown>[] = [];

  constructor(private readonly maxReaders = 4, private readonly beforeWork: () => void | Promise<void> = () => undefined) {
    if (!Number.isSafeInteger(maxReaders) || maxReaders < 1 || maxReaders > 64) {
      throw new Error("maxReaders must be an integer between 1 and 64.");
    }
  }

  /** With `signal`, a job still waiting in the queue leaves it as soon as the signal aborts; a started job is up to `work`. */
  read<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.enqueue("read", work, signal);
  }

  write<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.enqueue("write", work, signal);
  }

  /**
   * Work that must not overlap a writer but does not take one of the `maxReaders` places: a file write or a process start that has to wait for an
   * exclusive command, and make it wait, without queueing behind slow commands that merely fill the places. It starts at once unless a writer is
   * running or waiting; then it waits until every writer queued before it has run.
   */
  shared<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const job: Job<unknown> = { mode: "read", work, resolve: resolve as (value: unknown) => void, reject };
      if (signal) {
        const onAbort = () => {
          const index = this.sharedQueue.indexOf(job);
          if (index < 0) return;
          this.sharedQueue.splice(index, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        job.resolve = (value) => { signal.removeEventListener("abort", onAbort); resolve(value as T); };
        job.reject = (error) => { signal.removeEventListener("abort", onAbort); reject(error); };
      }
      this.sharedQueue.push(job);
      this.drainShared();
    });
  }

  private enqueue<T>(mode: Mode, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const job: Job<unknown> = { mode, work, resolve: resolve as (value: unknown) => void, reject };
      if (signal) {
        const onAbort = () => {
          const index = this.queue.indexOf(job);
          if (index < 0) return; // already started
          this.queue.splice(index, 1);
          reject(signal.reason);
          this.drain(); // a writer that was first may have been blocking readers behind it
        };
        signal.addEventListener("abort", onAbort, { once: true });
        job.resolve = (value) => { signal.removeEventListener("abort", onAbort); resolve(value as T); };
        job.reject = (error) => { signal.removeEventListener("abort", onAbort); reject(error); };
      }
      this.queue.push(job);
      this.drain();
    });
  }

  private drain(): void {
    this.drainQueue();
    this.drainShared();
  }

  private drainShared(): void {
    if (this.writer || this.queue.some((job) => job.mode === "write")) return;
    while (this.sharedQueue.length > 0) {
      const job = this.sharedQueue.shift()!;
      this.activeShared += 1;
      void Promise.resolve().then(() => this.beforeWork()).then(job.work).then(job.resolve, job.reject).finally(() => {
        this.activeShared -= 1;
        this.drain();
      });
    }
  }

  private drainQueue(): void {
    if (this.writer) return;
    const first = this.queue[0];
    if (!first) return;

    if (first.mode === "write") {
      if (this.activeReaders > 0 || this.activeShared > 0) return;
      this.writer = true;
      this.queue.shift();
      void Promise.resolve().then(() => this.beforeWork()).then(first.work).then(first.resolve, first.reject).finally(() => {
        this.writer = false;
        this.drain();
      });
      return;
    }

    while (!this.writer && this.activeReaders < this.maxReaders && this.queue[0]?.mode === "read") {
      const job = this.queue.shift()!;
      this.activeReaders += 1;
      void Promise.resolve().then(() => this.beforeWork()).then(job.work).then(job.resolve, job.reject).finally(() => {
        this.activeReaders -= 1;
        this.drain();
      });
    }
  }
}
