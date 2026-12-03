import { ApiError } from "@turnpanel/api";
import { invertChangeset } from "../storage/changeset.js";
import type { Database } from "../storage/database.js";
import type { RaftConfig } from "./raft/types.js";

/**
 * Replication of every directory write, whichever module made it (docs/specs/cluster.md section 3).
 *
 * Once a second node is in the cluster, the cluster database records the row changes of each write
 * (SQLite's session extension, which sees Better Auth's writes as well as ours). The collected
 * changes, a changeset of typed row operations and never SQL, go into an outbox in the same database,
 * and a pump sends them to the primary, which orders them in the Raft log. Every node, the one that
 * made the change included, applies the log. A write is therefore visible at once on the node that
 * made it, durable across a restart or a primary that is away, and the same everywhere once the log
 * has it. A one-node cluster records nothing.
 */

/** What the pump hands to the cluster: sends one changeset to the primary and resolves once it is committed. */
export type SubmitChanges = (changes: Buffer, origin: { node: string; seq: number }) => Promise<void>;

export interface ReplicationOptions {
  /** This node's id, put on every submitted change so the log tells the node whose outbox row to retire. */
  selfId: string;
  /** How long to wait before sending again after the primary could not be reached. */
  retryMs?: number;
  log?: (line: string) => void;
}

interface OutboxRow {
  seq: number;
  changes: Buffer;
}

export function isSolo(config: RaftConfig | undefined, selfId: string): boolean {
  return (
    config === undefined ||
    (config.voters.length === 1 && config.voters[0] === selfId && config.learners.length === 0)
  );
}

export class Replication {
  private active = false;
  private queued = false;
  private pumping = false;
  private submit: SubmitChanges | undefined;
  private lastSubmitted = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly retryMs: number;

  constructor(
    private readonly db: Database,
    private readonly options: ReplicationOptions,
  ) {
    this.retryMs = options.retryMs ?? 1000;
    db.onWrite(() => this.schedule());
  }

  /** Recording is on while another node is in the cluster. */
  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    if (on) this.db.startCapture();
    else {
      this.collect();
      this.db.stopCapture();
    }
  }

  get recording(): boolean {
    return this.active;
  }

  /** Starts sending collected changes to the primary. Anything left from before a restart goes first. */
  attach(submit: SubmitChanges): void {
    this.submit = submit;
    this.stopped = false;
    this.pumpSoon();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.collect();
  }

  /** Changes waiting for the cluster to confirm them. */
  pending(): number {
    return this.db.get<{ n: number }>("select count(*) as n from raft_outbox")?.n ?? 0;
  }

  private schedule(): void {
    if (!this.active || this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.collect();
    });
  }

  /** Moves the changes made since the last collection into the outbox. */
  collect(): void {
    const changes = this.db.takeChanges();
    if (!changes) return;
    this.db.run("insert into raft_outbox (changes, created_at) values (?, ?)", [
      changes,
      new Date().toISOString(),
    ]);
    this.pumpSoon();
  }

  /**
   * Runs `fn`, which writes what other nodes decided (a log entry, a snapshot), without recording it
   * as this node's own change. Local changes made before it are collected first so none are lost.
   */
  applyingRemote<T>(fn: () => T): T {
    if (!this.active) return fn();
    this.collect();
    return this.db.withoutCapture(() => {
      // What this node applied ahead of the log is taken back for the moment, so the log's order wins when
      // two nodes made conflicting changes (the same email twice): the entry applies on exactly the state
      // every other node applies it on. Whatever is still waiting afterwards is applied again.
      const waiting = this.waiting();
      for (const row of [...waiting].reverse()) this.undo(row.changes);
      try {
        return fn();
      } finally {
        for (const row of this.waiting()) {
          const outcome = this.db.applyChanges(row.changes);
          // A change that no longer fits stays in the outbox and is refused, here and everywhere, when its turn in the log comes.
          if (!outcome.ok)
            this.options.log?.(`A change waiting for the cluster no longer applies yet: ${outcome.error}`);
        }
      }
    });
  }

  private waiting(): { seq: number; changes: Buffer }[] {
    return this.db
      .all<OutboxRow>("select seq, changes from raft_outbox order by seq")
      .map((r) => ({ seq: r.seq, changes: Buffer.from(r.changes) }));
  }

  /**
   * Called as the log applies an entry that came from this node: its outbox row is done. When the
   * change was refused, undoes what this node had applied ahead of the log.
   */
  retire(seq: number, refusedChanges?: Buffer): void {
    if (refusedChanges) this.undo(refusedChanges);
    this.db.run("delete from raft_outbox where seq = ?", [seq]);
  }

  private undo(changes: Buffer): void {
    const inverse = invertChangeset(changes);
    // Called from inside `applyingRemote`, where recording is already paused.
    const outcome = this.db.applyChanges(inverse);
    if (!outcome.ok) this.options.log?.(`Couldn't take back a change locally: ${outcome.error}`);
  }

  private pumpSoon(): void {
    if (this.pumping || !this.submit || this.stopped) return;
    queueMicrotask(() => void this.pump());
  }

  private async pump(): Promise<void> {
    if (this.pumping || !this.submit || this.stopped) return;
    this.pumping = true;
    try {
      for (;;) {
        const row = this.db.get<OutboxRow>(
          "select seq, changes from raft_outbox where seq > ? order by seq limit 1",
          [this.lastSubmitted],
        );
        if (!row || this.stopped) return;
        const changes = Buffer.from(row.changes);
        try {
          await this.submit(changes, { node: this.options.selfId, seq: row.seq });
          this.lastSubmitted = row.seq;
        } catch (e) {
          if (e instanceof ApiError && e.code !== "unavailable") {
            // The primary will never take this change (it breaks a rule there). The log will not carry
            // it either, so retire it here and take back what this node applied ahead of it.
            this.options.log?.(`A directory change was refused and has been undone here: ${e.message}`);
            this.lastSubmitted = row.seq;
            this.applyingRemote(() => this.retire(row.seq, changes));
            continue;
          }
          // No primary or no link right now: the change stays in the outbox and goes again shortly.
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.pump();
          }, this.retryMs);
          this.retryTimer.unref();
          return;
        }
      }
    } finally {
      this.pumping = false;
    }
  }
}
