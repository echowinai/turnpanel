import type {
  ApplyResult,
  LogEntry,
  Persisted,
  RaftConfig,
  RaftNodeId,
  RaftStorage,
  StateMachine,
} from "./types.js";

/** A Raft storage that lives in memory. Tests use it; so can anything that needs no durability. */
export class MemoryRaftStorage implements RaftStorage {
  private state: Persisted = {
    term: 0,
    votedFor: null,
    snapshotIndex: 0,
    snapshotTerm: 0,
    baseConfig: undefined,
  };
  private log: LogEntry[] = [];

  constructor(initial?: { config?: RaftConfig }) {
    this.state.baseConfig = initial?.config;
  }

  load(): Persisted {
    return { ...this.state };
  }

  saveTermVote(term: number, votedFor: RaftNodeId | null): void {
    this.state.term = term;
    this.state.votedFor = votedFor;
  }

  lastIndex(): number {
    return this.log.at(-1)?.index ?? this.state.snapshotIndex;
  }

  entry(index: number): LogEntry | undefined {
    return this.log.find((e) => e.index === index);
  }

  entries(from: number, max: number): LogEntry[] {
    return this.log.filter((e) => e.index >= from).slice(0, max);
  }

  append(entries: LogEntry[]): void {
    this.log.push(...entries.map((e) => ({ ...e })));
  }

  truncateFrom(index: number): void {
    this.log = this.log.filter((e) => e.index < index);
  }

  lastConfig(upTo = Number.POSITIVE_INFINITY): { index: number; config: RaftConfig } | undefined {
    for (let i = this.log.length - 1; i >= 0; i -= 1) {
      const e = this.log[i];
      if (e && e.kind === "config" && e.index <= upTo)
        return { index: e.index, config: JSON.parse(e.data) as RaftConfig };
    }
    return undefined;
  }

  setBase(index: number, term: number, config: RaftConfig | undefined): void {
    this.log = this.log.filter((e) => e.index > index);
    this.state.snapshotIndex = index;
    this.state.snapshotTerm = term;
    this.state.baseConfig = config;
  }
}

/** A state machine that records the writes it applied, for tests of the consensus code alone. */
export class ListStateMachine implements StateMachine {
  values: string[] = [];
  applied = 0;

  lastApplied(): number {
    return this.applied;
  }

  apply(entry: LogEntry): ApplyResult {
    this.applied = entry.index;
    if (entry.kind === "write") this.values.push(entry.data);
    return { ok: true };
  }

  snapshot(): Buffer {
    return Buffer.from(JSON.stringify({ values: this.values }));
  }

  restore(data: Buffer, index: number): void {
    this.values = (JSON.parse(data.toString()) as { values: string[] }).values;
    this.applied = index;
  }
}
