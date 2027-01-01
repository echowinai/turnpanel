import type { Worker } from "node:worker_threads";
import type { VerifyOptions, verifyLog } from "./verify.js";

type Result = ReturnType<typeof verifyLog>;
export type Request = { id: number; verify: VerifyOptions };
export type Response = { id: number } & ({ result: Result } | { events: number } | { failed: true });

interface Job extends Request {
  deadline: number;
  progress: (events: number) => void;
  resolve: (value: Result) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

const IDLE_MS = 150;
const MAX_WAITING = 32;

// Bound both data and per-segment work. Even an incremental pass over a large
// history uses a separate worker so it cannot hold up another log's quick check.
export function smallSnapshot({ files, anchors }: VerifyOptions) {
  return (
    files.length <= 16 && anchors.length <= 16 && files.reduce((n, file) => n + file.size, 0) <= 256 * 1024
  );
}

/** A single FIFO for small snapshots. Only worker code is reused, never results or keys. */
export class SmallScans {
  private worker: Worker | undefined;
  private idle: NodeJS.Timeout | undefined;
  private active: Job | undefined;
  private readonly waiting = new Set<Job>();
  private sequence = 0;
  private retiring = false;

  constructor(private readonly create: () => Worker) {}

  run(verify: VerifyOptions, signal: AbortSignal, deadline: number, progress: (events: number) => void) {
    return new Promise<Result>((resolve, reject) => {
      signal.throwIfAborted();
      if (this.waiting.size >= MAX_WAITING) throw new Error("Audit verification queue full");
      const snapshot = structuredClone(verify);
      const abort = () => this.cancel(job);
      const timer = setTimeout(abort, Math.max(1, Math.ceil(deadline - performance.now())));
      const job: Job = {
        id: ++this.sequence,
        verify: snapshot,
        deadline,
        resolve,
        reject,
        progress,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiting.add(job);
      this.dispatch();
    });
  }

  private dispatch() {
    if (this.active || this.retiring) return;
    clearTimeout(this.idle);
    const job = this.waiting.values().next().value;
    if (!job) {
      const worker = this.worker;
      if (worker) {
        worker.unref();
        this.idle = setTimeout(() => this.retire(worker), IDLE_MS).unref();
      }
      return;
    }
    this.waiting.delete(job);
    this.active = job;
    if (performance.now() >= job.deadline) return this.cancel(job);
    try {
      this.worker ??= this.open();
      const worker = this.worker;
      worker.ref();
      worker.postMessage({ id: job.id, verify: job.verify } satisfies Request);
    } catch {
      this.cancel(job);
    }
  }

  private open() {
    const worker = this.create();
    const lost = () => {
      if (this.worker !== worker) return;
      if (this.active) this.cancel(this.active);
      else this.retire(worker);
    };
    worker.once("error", lost);
    worker.once("exit", lost);
    worker.on("messageerror", lost);
    worker.on("message", (message: Response) => {
      const job = this.active;
      if (this.worker !== worker || !job || message.id !== job.id) return;
      if (performance.now() >= job.deadline || "failed" in message) return this.cancel(job);
      if ("events" in message) {
        job.progress(message.events);
        return;
      }
      this.active = undefined;
      job.cleanup();
      job.resolve(message.result);
      this.dispatch();
    });
    return worker;
  }

  private retire(worker: Worker) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    clearTimeout(this.idle);
    this.retiring = true;
    const exited = () => {
      this.retiring = false;
      this.dispatch();
    };
    void worker.terminate().then(exited, exited);
  }

  private cancel(job: Job) {
    if (job === this.active) {
      this.active = undefined;
      if (this.worker) this.retire(this.worker);
    } else if (!this.waiting.delete(job)) return;
    job.cleanup();
    job.reject(new Error("Audit verification interrupted or timed out"));
    this.dispatch();
  }
}
