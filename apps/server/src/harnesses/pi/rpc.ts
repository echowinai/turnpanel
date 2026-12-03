import { AsyncQueue, JsonlReader } from "../streams.js";
import type { HarnessProcess } from "../types.js";

export { AsyncQueue, JsonlReader };

export type PiRecord = { type: string } & Record<string, unknown>;

export function parseRecord(line: string): PiRecord | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") {
      return value as PiRecord;
    }
  } catch {
    // not a protocol record
  }
  return undefined;
}

/** A failed pi command: pi's own message, which says what to do. */
export class RpcCommandError extends Error {
  constructor(
    readonly command: string,
    message: string,
  ) {
    super(message);
    this.name = "RpcCommandError";
  }
}

interface PendingCommand {
  command: string;
  resolve(data: unknown): void;
  reject(error: unknown): void;
}

/**
 * pi's RPC channel over a harness process: writes commands with ids and
 * matches each response to its command. pi handles commands concurrently
 * (spike gap 4), so a caller that needs one command's effect before the next
 * awaits `command()` before sending the next.
 */
export class RpcChannel {
  private readonly pending = new Map<string, PendingCommand>();
  private nextId = 1;
  private ended = false;
  /** Every record that isn't a command response, in order. Ends when the process's stdout ends. */
  readonly records = new AsyncQueue<PiRecord>();
  /** Lines that weren't protocol records, so the adapter can say so rather than drop them. */
  readonly unreadable: string[] = [];

  constructor(private readonly process: HarnessProcess) {
    void this.read();
  }

  private async read(): Promise<void> {
    const reader = new JsonlReader();
    try {
      for await (const chunk of this.process.stdout) {
        for (const line of reader.push(chunk)) this.handle(line);
      }
      for (const line of reader.end()) this.handle(line);
    } catch (err) {
      this.finish(err instanceof Error ? err : new Error("Reading pi's output failed."));
      return;
    }
    this.finish();
  }

  private handle(line: string): void {
    const record = parseRecord(line);
    if (!record) {
      this.unreadable.push(line.slice(0, 200));
      return;
    }
    if (record.type === "response") {
      const id = typeof record.id === "string" ? record.id : undefined;
      const waiter = id ? this.pending.get(id) : undefined;
      if (id && waiter) {
        this.pending.delete(id);
        if (record.success === false) {
          waiter.reject(
            new RpcCommandError(
              waiter.command,
              typeof record.error === "string" ? record.error : "pi refused the command.",
            ),
          );
        } else {
          waiter.resolve(record.data);
        }
        return;
      }
      // A response with no waiting command (a parse error response has none): keep it visible.
      this.records.push(record);
      return;
    }
    this.records.push(record);
  }

  private finish(error?: Error): void {
    this.ended = true;
    for (const [, waiter] of this.pending) {
      waiter.reject(error ?? new Error("pi stopped before it answered."));
    }
    this.pending.clear();
    this.records.close();
  }

  /** Sends a command and resolves with its response data once pi answers. */
  command(type: string, fields: Record<string, unknown> = {}): Promise<unknown> {
    if (this.ended) return Promise.reject(new Error("pi is no longer running."));
    const id = String(this.nextId++);
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { command: type, resolve, reject });
      this.process.write(`${JSON.stringify({ ...fields, id, type })}\n`).catch((err: unknown) => {
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  /** Sends a record that has no response (an extension UI answer). */
  send(record: Record<string, unknown>): Promise<void> {
    if (this.ended) return Promise.reject(new Error("pi is no longer running."));
    return this.process.write(`${JSON.stringify(record)}\n`);
  }
}
