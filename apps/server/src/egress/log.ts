import type { AuditRecordInput } from "@turnpanel/api";

export interface ConnectionRecord {
  time: string;
  host: string;
  port: number;
  /** Bytes the VM sent out. */
  bytesOut: number;
  /** Bytes the VM received. */
  bytesIn: number;
  outcome: "allowed" | "blocked";
  /** Why a connection was blocked: a short code such as `not_on_allow_list` or `private_address`. */
  reason?: string;
  /** The member's Linux user, when the guest can tell. It cannot by default. */
  user?: string;
}

export interface Clock {
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  every(ms, fn) {
    const t = setInterval(fn, ms);
    t.unref();
    return () => clearInterval(t);
  },
};

export const FLUSH_INTERVAL_MS = 10_000;
const MAX_PER_EVENT = 200;

/**
 * Collects connections per space and writes them to the audit log every 10 seconds as
 * `egress.connection` events (audit.md §4), so a busy build does not write thousands of
 * hash-chained events. Each event carries the list of connections of one batch.
 */
export class ConnectionLog {
  private readonly pending = new Map<string, ConnectionRecord[]>();
  private stop: (() => void) | undefined;

  constructor(
    private readonly audit: { record(input: AuditRecordInput): unknown },
    private readonly clock: Clock,
  ) {}

  start(): void {
    this.stop ??= this.clock.every(FLUSH_INTERVAL_MS, () => this.flush());
  }

  end(): void {
    this.stop?.();
    this.stop = undefined;
    this.flush();
  }

  add(spaceId: string, record: ConnectionRecord): void {
    const list = this.pending.get(spaceId);
    if (list) list.push(record);
    else this.pending.set(spaceId, [record]);
  }

  flush(): void {
    for (const [spaceId, all] of this.pending) {
      for (let i = 0; i < all.length; i += MAX_PER_EVENT) {
        const connections = all.slice(i, i + MAX_PER_EVENT);
        this.audit.record({
          actor: { type: "system", id: "egress-proxy" },
          action: "egress.connection",
          outcome: "success",
          target: { type: "space", id: spaceId, space: spaceId },
          context: { space: spaceId },
          details: {
            count: connections.length,
            blocked: connections.filter((c) => c.outcome === "blocked").length,
            connections,
          },
        });
      }
    }
    this.pending.clear();
  }
}
