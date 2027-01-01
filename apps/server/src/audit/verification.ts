import type { KeyObject } from "node:crypto";
import { verifySnapshot } from "./scan.js";
import { FileGuard, manifest, scanTimeout } from "./snapshot.js";
import type { Checkpoint, VerifyOptions, VerifyResult } from "./verify.js";

const DAY = 86400000;
export interface VerificationStatus {
  running?: "full" | "incremental";
  progress: number;
  completedAt?: number;
  lastFull?: number;
  mode?: "full" | "incremental";
  result?: VerifyResult;
  failed?: boolean;
}

export class Verification {
  private active?: { key: KeyObject; full: boolean; promise: Promise<VerifyResult> };
  private queued?: { key: KeyObject; promise: Promise<VerifyResult> };
  private checkpoint: { key: KeyObject; state: Checkpoint; since: number } | undefined;
  private status: VerificationStatus = { progress: 0 };
  guard: FileGuard | undefined;
  constructor(
    private readonly dir: string,
    private readonly snapshot: () => Pick<VerifyOptions, "nodeId" | "joinRecordHash" | "head" | "anchors">,
    private readonly signal: AbortSignal,
    private readonly timeout: number | undefined,
  ) {}
  read() {
    return structuredClone(this.status);
  }
  run(key: KeyObject, force: boolean): Promise<VerifyResult> {
    return this.request(key, force, performance.now() + (this.timeout ?? scanTimeout(manifest(this.dir))));
  }

  private request(key: KeyObject, force: boolean, deadline: number): Promise<VerifyResult> {
    const current = this.active;
    if (current) {
      if (current.key.equals(key) && (!force || current.full)) return current.promise;
      // All forced callers queued behind an incremental join the same subsequent full run.
      if (this.queued) {
        if (this.queued.key.equals(key)) return this.queued.promise;
        return Promise.reject(new Error("Audit verification already queued for a different key"));
      }
      const next = () => {
        delete this.queued;
        return this.request(key, true, deadline);
      };
      const promise = current.promise.then(next, next);
      this.queued = { key, promise };
      return promise;
    }
    const promise = this.start(key, force, deadline).finally(() => {
      delete this.active;
    });
    this.active = { key, full: this.status.running === "full", promise };
    return promise;
  }
  private async start(key: KeyObject, force: boolean, deadline: number) {
    try {
      this.signal.throwIfAborted();
      if (performance.now() >= deadline) throw new Error("Audit deadline expired");
      const boundary = this.snapshot();
      const files = manifest(this.dir);
      const previous = this.checkpoint;
      const age = Date.now() - (previous?.since ?? 0);
      const resume =
        !force && previous?.key.equals(key) && age >= 0 && age < DAY && this.guard?.matches(files)
          ? previous
          : undefined;
      this.guard = new FileGuard(files);
      this.checkpoint = undefined;
      const mode = resume ? "incremental" : "full";
      this.status.running = mode;
      this.status.progress = resume?.state.events ?? 0;
      const reply = await verifySnapshot(
        {
          ...boundary,
          dir: this.dir,
          files,
          publicKey: key,
          ...(resume && { resume: resume.state }),
        },
        this.signal,
        deadline,
        (n) => {
          this.status.progress = n;
        },
      );
      this.signal.throwIfAborted();
      if (!this.guard.matches(manifest(this.dir))) throw new Error("Audit files changed during verification");
      if (performance.now() >= deadline) throw new Error("Audit deadline expired");
      const { checkpoint, restarted, ...result } = reply;
      if (
        result.ok &&
        (!checkpoint || checkpoint.hash !== boundary.head.hash || checkpoint.events !== boundary.head.seq)
      )
        throw new Error("Unexpected verification boundary");
      const completedAt = Date.now();
      this.status = {
        ...this.status,
        mode: restarted ? "full" : mode,
        result,
        progress: result.events,
        completedAt,
        failed: false,
      };
      if (result.ok && checkpoint) {
        this.checkpoint = {
          state: checkpoint,
          key,
          since: restarted ? completedAt : (resume?.since ?? completedAt),
        };
        this.status.lastFull = this.checkpoint.since;
      }
      return structuredClone(result);
    } catch {
      this.checkpoint = undefined;
      this.status.failed = true;
      throw new Error("Audit verification could not complete");
    } finally {
      delete this.status.running;
      if (!this.checkpoint) this.guard = undefined;
    }
  }
}
