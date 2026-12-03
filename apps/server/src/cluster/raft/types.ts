/**
 * The types Raft and the things around it agree on. The core in core.ts knows nothing about SQLite,
 * sockets or timers; it is handed a storage, a state machine, a transport and a clock, so the same
 * code runs against in-memory fakes in tests and against the cluster database and node links in the
 * server.
 */

export type RaftNodeId = string;

/**
 * Who is in the cluster. Every voter counts towards the majority. A witness is a voter that holds a
 * copy of the directory and never becomes primary. A learner receives the log and votes for nothing,
 * which is how a node catches up before it gets a vote and how a lost voter is parked.
 */
export interface RaftConfig {
  voters: RaftNodeId[];
  witnesses: RaftNodeId[];
  learners: RaftNodeId[];
}

export type EntryKind = "write" | "config" | "noop";

export interface LogEntry {
  index: number;
  term: number;
  kind: EntryKind;
  /** JSON text: a directory write, a RaftConfig, or empty for a noop. */
  data: string;
}

export type RaftMessage =
  | {
      type: "vote";
      term: number;
      candidate: RaftNodeId;
      lastIndex: number;
      lastTerm: number;
      /** A pre-vote asks "would you vote for me" without changing anyone's term. */
      pre: boolean;
    }
  | { type: "vote_reply"; term: number; granted: boolean; pre: boolean }
  | {
      type: "append";
      term: number;
      leader: RaftNodeId;
      prevIndex: number;
      prevTerm: number;
      entries: LogEntry[];
      commit: number;
    }
  | {
      type: "append_reply";
      term: number;
      success: boolean;
      /** Highest index known to match the leader's log (success) or the follower's last index (failure). */
      matchIndex: number;
      /** On a mismatch: where the leader should resume from. */
      conflictIndex?: number;
      /** The follower has no state at all (a node that just joined) or fell behind the compacted log. */
      needSnapshot?: boolean;
    }
  | {
      type: "snapshot";
      term: number;
      leader: RaftNodeId;
      index: number;
      lastTerm: number;
      config: RaftConfig;
      /** The state machine's snapshot, base64. */
      data: string;
    }
  | { type: "snapshot_reply"; term: number; success: boolean; index: number }
  | { type: "timeout_now"; term: number };

export interface Persisted {
  term: number;
  votedFor: RaftNodeId | null;
  snapshotIndex: number;
  snapshotTerm: number;
  /** The configuration at snapshotIndex, or undefined for a node that has not been given one yet. */
  baseConfig: RaftConfig | undefined;
}

/** Durable Raft state. Calls are synchronous because the cluster database is. */
export interface RaftStorage {
  load(): Persisted;
  saveTermVote(term: number, votedFor: RaftNodeId | null): void;
  /** Index of the last log entry, or the snapshot index when the log is empty. */
  lastIndex(): number;
  entry(index: number): LogEntry | undefined;
  /** Entries in [from, from + max). */
  entries(from: number, max: number): LogEntry[];
  append(entries: LogEntry[]): void;
  /** Removes `index` and everything after it. */
  truncateFrom(index: number): void;
  /** The newest configuration entry still in the log, at or before `upTo` when given. */
  lastConfig(upTo?: number): { index: number; config: RaftConfig } | undefined;
  /**
   * Makes `index` the new start of the log: entries up to and including it are dropped and its term
   * and the configuration then in effect are kept. Works when the log is empty or shorter than
   * `index`, which is how a node leaves solo mode.
   */
  setBase(index: number, term: number, config: RaftConfig | undefined): void;
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  value?: unknown;
}

export interface StateMachine {
  /** The last index durably applied, read once at start. */
  lastApplied(): number;
  /** Applies one entry and records its index atomically with the effects. Must be deterministic. */
  apply(entry: LogEntry): ApplyResult;
  snapshot(): Buffer;
  /** Replaces the whole state with the snapshot taken at `index`. */
  restore(data: Buffer, index: number): void;
}

export interface RaftTransport {
  send(to: RaftNodeId, message: RaftMessage): void;
}

export interface TimerHandle {
  readonly id: number;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t as unknown as TimerHandle;
  },
  clearTimeout: (h) => clearTimeout(h as unknown as NodeJS.Timeout),
};

export type RaftRole = "follower" | "candidate" | "leader" | "removed";

export interface RaftStatus {
  id: RaftNodeId;
  role: RaftRole;
  term: number;
  leader: RaftNodeId | null;
  commitIndex: number;
  lastApplied: number;
  lastIndex: number;
  snapshotIndex: number;
  config: RaftConfig | undefined;
  /** True when this node is the only voter and nothing is logged. */
  solo: boolean;
}

export class RaftError extends Error {
  constructor(
    readonly code:
      | "not_leader"
      | "no_primary"
      | "config_pending"
      | "invalid_config"
      | "stopped"
      | "lost_leadership",
    message: string,
    readonly leader: RaftNodeId | null = null,
  ) {
    super(message);
    this.name = "RaftError";
  }
}
