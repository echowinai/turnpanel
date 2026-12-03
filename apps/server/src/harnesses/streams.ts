import { stripVTControlCharacters } from "node:util";
import type { HarnessProcess } from "./types.js";

/**
 * Stream plumbing shared by the adapters: line framing for JSONL protocols and the queue that
 * turns an adapter's pushes into the `events` iterable a session exposes. They moved here
 * from the pi adapter unchanged so the other adapters don't grow second copies.
 */

/**
 * Splits a byte stream into JSONL records the way pi, Claude Code and Codex frame them: LF only,
 * with an optional CR before it (docs/spikes/pi.md §2). U+2028 and U+2029 are
 * ordinary characters, so this never uses Node's `readline`, which splits on them.
 */
export class JsonlReader {
  private readonly decoder = new TextDecoder();
  private pending = "";

  /** Feeds a chunk and returns the complete lines it finished (without the line ending, empty lines skipped). */
  push(chunk: Uint8Array | string): string[] {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    let start = 0;
    for (let at = this.pending.indexOf("\n", start); at >= 0; at = this.pending.indexOf("\n", start)) {
      let end = at;
      if (end > start && this.pending[end - 1] === "\r") end--;
      const line = this.pending.slice(start, end);
      if (line.length > 0) lines.push(line);
      start = at + 1;
    }
    this.pending = this.pending.slice(start);
    return lines;
  }

  /** What is left when the stream ends: a last record with no line ending. */
  end(): string[] {
    const rest = this.pending + this.decoder.decode();
    this.pending = "";
    const line = rest.endsWith("\r") ? rest.slice(0, -1) : rest;
    return line.length > 0 ? [line] : [];
  }
}

/** A push-to-pull queue that ends when closed, or throws once failed. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiting: { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void } | undefined;
  private done = false;
  private failure: { error: unknown } | undefined;

  push(item: T): void {
    if (this.done) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w.resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(error?: unknown): void {
    if (this.done) return;
    this.done = true;
    if (error !== undefined) this.failure = { error };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      if (this.failure) w.reject(this.failure.error);
      else w.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.done) {
          if (this.failure) {
            const { error } = this.failure;
            this.failure = undefined;
            return Promise.reject(error);
          }
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => {
          this.waiting = { resolve, reject };
        });
      },
    };
  }
}

/** The last few KB of a process's stderr, kept so a crash can say why. */
export class StderrTail {
  private readonly chunks: string[] = [];

  constructor(stderr: AsyncIterable<Uint8Array>) {
    void this.drain(stderr);
  }

  private async drain(stderr: AsyncIterable<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stderr) {
        this.chunks.push(decoder.decode(chunk, { stream: true }));
        while (this.chunks.join("").length > 4000) this.chunks.shift();
      }
    } catch {
      // stderr is only for error messages
    }
  }

  text(max = 500): string {
    return stripVTControlCharacters(this.chunks.join("")).trim().slice(-max);
  }
}

/**
 * Ends a harness process the polite way and then the firm way: close stdin, wait a moment,
 * SIGTERM, wait, SIGKILL. Resolves once the process has exited.
 */
export async function endProcess(
  process: Pick<HarnessProcess, "closeStdin" | "signal" | "exited">,
  killAfterMs = 5000,
): Promise<void> {
  const exitedWithin = async (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const done = await Promise.race([process.exited.then(() => true), late]);
    clearTimeout(timer);
    return done;
  };
  await process.closeStdin().catch(() => {});
  if (await exitedWithin(Math.min(2000, killAfterMs))) return;
  await process.signal("SIGTERM").catch(() => {});
  if (await exitedWithin(killAfterMs)) return;
  await process.signal("SIGKILL").catch(() => {});
  await process.exited;
}

/** Rejects with `message` if `work` takes longer than `ms`. */
export async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The longest prefix of `text` that fits in `budget` bytes without splitting a character. */
export function takeBytes(text: string, budget: number): string {
  if (budget <= 0) return "";
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= budget) return text;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, budget)).replace(/�+$/, "");
}

/** At most this much of a tool's output goes into `tool.output` events (job-events.md §2). */
export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

export type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (o: Json | undefined, key: string): string | undefined => {
  const v = o?.[key];
  return typeof v === "string" ? v : undefined;
};
export const obj = (o: Json | undefined, key: string): Json | undefined => {
  const v = o?.[key];
  return isObject(v) ? v : undefined;
};
export const list = (o: Json | undefined, key: string): unknown[] => {
  const v = o?.[key];
  return Array.isArray(v) ? v : [];
};
export const num = (o: Json | undefined, key: string): number | undefined => {
  const v = o?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
};
