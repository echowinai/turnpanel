import type { Database } from "../../storage/database.js";
import type { LogEntry, Persisted, RaftConfig, RaftNodeId, RaftStorage } from "./types.js";

interface LogRow {
  idx: number;
  term: number;
  kind: LogEntry["kind"];
  data: string;
}

const toEntry = (r: LogRow): LogEntry => ({ index: r.idx, term: r.term, kind: r.kind, data: r.data });

/** Raft's log and state in the cluster database's `raft_log` and `raft_state` tables. */
export class SqliteRaftStorage implements RaftStorage {
  private snapshotIndex = 0;

  constructor(private readonly db: Database) {}

  private getState(key: string): string | undefined {
    return this.db.get<{ value: string }>("select value from raft_state where key = ?", [key])?.value;
  }

  private setState(key: string, value: string): void {
    this.db.run(
      "insert into raft_state (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      [key, value],
    );
  }

  load(): Persisted {
    const base = this.getState("base_config");
    this.snapshotIndex = Number(this.getState("snapshot_index") ?? 0);
    return {
      term: Number(this.getState("term") ?? 0),
      votedFor: this.getState("voted_for") || null,
      snapshotIndex: this.snapshotIndex,
      snapshotTerm: Number(this.getState("snapshot_term") ?? 0),
      baseConfig: base ? (JSON.parse(base) as RaftConfig) : undefined,
    };
  }

  saveTermVote(term: number, votedFor: RaftNodeId | null): void {
    this.db.transaction(() => {
      this.setState("term", String(term));
      this.setState("voted_for", votedFor ?? "");
    });
  }

  lastIndex(): number {
    const row = this.db.get<{ m: number | null }>("select max(idx) as m from raft_log");
    return row?.m ?? this.snapshotIndex;
  }

  entry(index: number): LogEntry | undefined {
    const row = this.db.get<LogRow>("select idx, term, kind, data from raft_log where idx = ?", [index]);
    return row ? toEntry(row) : undefined;
  }

  entries(from: number, max: number): LogEntry[] {
    return this.db
      .all<LogRow>("select idx, term, kind, data from raft_log where idx >= ? order by idx limit ?", [
        from,
        max,
      ])
      .map(toEntry);
  }

  append(entries: LogEntry[]): void {
    this.db.transaction(() => {
      for (const e of entries) {
        this.db.run("insert into raft_log (idx, term, kind, data) values (?, ?, ?, ?)", [
          e.index,
          e.term,
          e.kind,
          e.data,
        ]);
      }
    });
  }

  truncateFrom(index: number): void {
    this.db.run("delete from raft_log where idx >= ?", [index]);
  }

  lastConfig(upTo = Number.MAX_SAFE_INTEGER): { index: number; config: RaftConfig } | undefined {
    const row = this.db.get<LogRow>(
      "select idx, term, kind, data from raft_log where kind = 'config' and idx <= ? order by idx desc limit 1",
      [upTo],
    );
    return row ? { index: row.idx, config: JSON.parse(row.data) as RaftConfig } : undefined;
  }

  setBase(index: number, term: number, config: RaftConfig | undefined): void {
    this.db.transaction(() => {
      this.db.run("delete from raft_log where idx <= ?", [index]);
      this.setState("snapshot_index", String(index));
      this.setState("snapshot_term", String(term));
      if (config) this.setState("base_config", JSON.stringify(config));
      else this.db.run("delete from raft_state where key = 'base_config'");
    });
    this.snapshotIndex = index;
  }
}
