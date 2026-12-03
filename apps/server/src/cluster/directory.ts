import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { z } from "zod";
import type { Database } from "../storage/database.js";
import type { RaftNode } from "./raft/core.js";
import type { ApplyResult, LogEntry, RaftStatus, StateMachine } from "./raft/types.js";
import { RaftError } from "./raft/types.js";
import type { Replication } from "./replication.js";

/**
 * The cluster directory's write path (cluster.md section 3, data-schemas.md section 2).
 *
 * A directory write is a short list of typed operations: insert, update or delete of named rows in a
 * named table. Each node turns them into SQL itself, after checking the table and every column
 * against its own schema, so what crosses the network is never SQL and a bad message can't touch
 * anything outside the directory's tables.
 */

/** A value in a row. Blobs travel as base64 because the log is JSON. */
export type DirectoryValue = string | number | null | { b64: string };

const value = z.union([z.string(), z.number(), z.null(), z.object({ b64: z.string() }).strict()]);
const row = z.record(z.string(), value);

export const directoryOp = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("insert"),
    table: z.string(),
    row,
    /** `replace` is an upsert on the table's key. */
    conflict: z.enum(["fail", "ignore", "replace"]).default("fail"),
  }),
  z.object({
    op: z.literal("update"),
    table: z.string(),
    set: row,
    where: row,
  }),
  z.object({ op: z.literal("delete"), table: z.string(), where: row }),
]);
export type DirectoryOp = z.infer<typeof directoryOp>;
const directoryWrite = z.object({ ops: z.array(directoryOp).min(1).max(500) });

type Input = Record<string, string | number | boolean | null | undefined | Uint8Array>;

function encode(input: Input): Record<string, DirectoryValue> {
  const out: Record<string, DirectoryValue> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if (typeof v === "boolean") out[k] = v ? 1 : 0;
    else if (v instanceof Uint8Array) out[k] = { b64: Buffer.from(v).toString("base64") };
    else out[k] = v;
  }
  return out;
}

/** The typed write API. Build operations with these and hand them to `Directory.write`. */
export const dir = {
  insert(table: string, values: Input, conflict: "fail" | "ignore" | "replace" = "fail"): DirectoryOp {
    return { op: "insert", table, row: encode(values), conflict };
  },
  upsert(table: string, values: Input): DirectoryOp {
    return { op: "insert", table, row: encode(values), conflict: "replace" };
  },
  update(table: string, set: Input, where: Input): DirectoryOp {
    return { op: "update", table, set: encode(set), where: encode(where) };
  },
  remove(table: string, where: Input): DirectoryOp {
    return { op: "delete", table, where: encode(where) };
  },
};

/** Tables that are never replicated or written through the directory. */
function internalTable(name: string): boolean {
  return name.startsWith("raft_") || name === "schema_migrations" || name.startsWith("sqlite_");
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const quote = (id: string) => `"${id}"`;

function decode(v: DirectoryValue): string | number | null | Buffer {
  return v !== null && typeof v === "object" ? Buffer.from(v.b64, "base64") : v;
}

class Schema {
  private readonly columns = new Map<string, Set<string>>();
  constructor(private readonly db: Database) {}

  table(name: string): Set<string> {
    let cols = this.columns.get(name);
    if (cols) return cols;
    if (!IDENT.test(name) || internalTable(name)) {
      throw new ApiError("invalid_input", `${name} is not a directory table.`);
    }
    const rows = this.db.all<{ name: string }>("select name from pragma_table_info(?) where 1 = 1", [name]);
    if (rows.length === 0) throw new ApiError("invalid_input", `${name} is not a directory table.`);
    cols = new Set(rows.map((r) => r.name));
    this.columns.set(name, cols);
    return cols;
  }

  check(name: string, keys: string[]): void {
    const cols = this.table(name);
    for (const k of keys) {
      if (!IDENT.test(k) || !cols.has(k)) {
        throw new ApiError("invalid_input", `${name} has no column ${k}.`);
      }
    }
  }
}

/** Turns one operation into SQL and parameters, after checking every name against the schema. */
function compile(
  schema: Schema,
  op: DirectoryOp,
): { sql: string; params: (string | number | null | Buffer)[] } {
  switch (op.op) {
    case "insert": {
      const keys = Object.keys(op.row);
      if (keys.length === 0) throw new ApiError("invalid_input", "An insert needs at least one column.");
      schema.check(op.table, keys);
      const verb =
        op.conflict === "ignore"
          ? "insert or ignore"
          : op.conflict === "replace"
            ? "insert or replace"
            : "insert";
      return {
        sql: `${verb} into ${quote(op.table)} (${keys.map(quote).join(", ")}) values (${keys.map(() => "?").join(", ")})`,
        params: keys.map((k) => decode(op.row[k] as DirectoryValue)),
      };
    }
    case "update": {
      const setKeys = Object.keys(op.set);
      const whereKeys = Object.keys(op.where);
      if (setKeys.length === 0 || whereKeys.length === 0) {
        throw new ApiError("invalid_input", "An update needs columns to set and a condition.");
      }
      schema.check(op.table, [...setKeys, ...whereKeys]);
      return {
        sql: `update ${quote(op.table)} set ${setKeys.map((k) => `${quote(k)} = ?`).join(", ")} where ${whereKeys.map((k) => (op.where[k] === null ? `${quote(k)} is null` : `${quote(k)} = ?`)).join(" and ")}`,
        params: [
          ...setKeys.map((k) => decode(op.set[k] as DirectoryValue)),
          ...whereKeys.filter((k) => op.where[k] !== null).map((k) => decode(op.where[k] as DirectoryValue)),
        ],
      };
    }
    case "delete": {
      const whereKeys = Object.keys(op.where);
      if (whereKeys.length === 0) throw new ApiError("invalid_input", "A delete needs a condition.");
      schema.check(op.table, whereKeys);
      return {
        sql: `delete from ${quote(op.table)} where ${whereKeys.map((k) => (op.where[k] === null ? `${quote(k)} is null` : `${quote(k)} = ?`)).join(" and ")}`,
        params: whereKeys
          .filter((k) => op.where[k] !== null)
          .map((k) => decode(op.where[k] as DirectoryValue)),
      };
    }
  }
}

/** Parses a log entry's data. Throws on anything that is not a directory write. */
export function parseWrite(data: string): DirectoryOp[] {
  return directoryWrite.parse(JSON.parse(data)).ops;
}

/**
 * A log entry is one of two kinds of write. Typed operations (above) are for the cluster's own control
 * writes, which wait for the log. Collected row changes are every other write in the server: a
 * changeset of row operations from the node that made them (cluster.md section 3).
 */
const collectedChanges = z.object({
  changes: z.string(),
  origin: z.object({ node: z.string(), seq: z.number().int() }).optional(),
});
export type CollectedChanges = z.infer<typeof collectedChanges>;

export function encodeChanges(changes: Buffer, origin: CollectedChanges["origin"]): string {
  return JSON.stringify({ changes: changes.toString("base64"), ...(origin ? { origin } : {}) });
}

function isCollected(data: string): CollectedChanges | undefined {
  const parsed = JSON.parse(data) as unknown;
  if (parsed === null || typeof parsed !== "object" || !("changes" in parsed)) return undefined;
  return collectedChanges.parse(parsed);
}

/**
 * The state machine under Raft: applies directory writes to the cluster database, remembers the last
 * applied index in the same transaction, and makes and installs snapshots (a copy of the database).
 */
export class DirectoryStateMachine implements StateMachine {
  private readonly schema: Schema;

  constructor(
    private readonly db: Database,
    private readonly replication?: Replication,
    private readonly selfId?: string,
  ) {
    this.schema = new Schema(db);
  }

  lastApplied(): number {
    const r = this.db.get<{ value: string }>("select value from raft_state where key = 'last_applied'");
    return r ? Number(r.value) : 0;
  }

  apply(entry: LogEntry): ApplyResult {
    const run = <T>(fn: () => T): T => (this.replication ? this.replication.applyingRemote(fn) : fn());
    return run(() => this.applyEntry(entry));
  }

  private applyEntry(entry: LogEntry): ApplyResult {
    return this.db.transaction((): ApplyResult => {
      let result: ApplyResult = { ok: true };
      const collected = entry.kind === "write" ? isCollected(entry.data) : undefined;
      if (collected) {
        const changes = Buffer.from(collected.changes, "base64");
        const outcome = this.db.applyChanges(changes);
        if (!outcome.ok) result = { ok: false, error: outcome.error };
        // On the node that made the change: it is in the log now, so its outbox row is done, and when
        // the log refused it, what this node applied ahead of the log is taken back.
        if (collected.origin && collected.origin.node === this.selfId) {
          this.replication?.retire(collected.origin.seq, outcome.ok ? undefined : changes);
        }
      } else if (entry.kind === "write") {
        try {
          // A failing write undoes only itself, the same way on every node, because every node
          // holds the same rows when it gets here.
          this.db.transaction(() => {
            for (const op of parseWrite(entry.data)) {
              const { sql, params } = compile(this.schema, op);
              this.db.run(sql, params);
            }
          });
        } catch (e) {
          result = { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      }
      this.db.run(
        "insert into raft_state (key, value) values ('last_applied', ?) on conflict (key) do update set value = excluded.value",
        [String(entry.index)],
      );
      return result;
    });
  }

  snapshot(): Buffer {
    const dir = mkdtempSync(join(tmpdir(), "tp-dirsnap-"));
    try {
      const file = join(dir, "snapshot.db");
      this.db.exec(`vacuum into '${file.replaceAll("'", "''")}'`);
      return readFileSync(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  restore(data: Buffer, index: number): void {
    const run = <T>(fn: () => T): T => (this.replication ? this.replication.applyingRemote(fn) : fn());
    run(() => this.restoreSnapshot(data, index));
  }

  private restoreSnapshot(data: Buffer, index: number): void {
    const dir = mkdtempSync(join(tmpdir(), "tp-dirsnap-"));
    try {
      const file = join(dir, "snapshot.db");
      writeFileSync(file, data);
      this.db.exec(`attach database '${file.replaceAll("'", "''")}' as snap`);
      // Foreign keys can't be switched inside a transaction, and the tables are refilled in no
      // particular order.
      this.db.exec("pragma foreign_keys = off");
      try {
        this.db.transaction(() => {
          const names = this.db
            .all<{ name: string }>(
              "select name from snap.sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
            )
            .map((r) => r.name)
            .filter((n) => !internalTable(n));
          for (const name of names) {
            const mine = this.db.all<{ name: string }>("select name from pragma_table_info(?, 'main')", [
              name,
            ]);
            const theirs = new Set(
              this.db
                .all<{ name: string }>("select name from pragma_table_info(?, 'snap')", [name])
                .map((r) => r.name),
            );
            const shared = mine.map((c) => c.name).filter((c) => theirs.has(c));
            if (mine.length === 0 || shared.length === 0) continue;
            const cols = shared.map(quote).join(", ");
            this.db.run(`delete from main.${quote(name)}`);
            this.db.run(`insert into main.${quote(name)} (${cols}) select ${cols} from snap.${quote(name)}`);
          }
          this.db.run(
            "insert into raft_state (key, value) values ('last_applied', ?) on conflict (key) do update set value = excluded.value",
            [String(index)],
          );
        });
      } finally {
        this.db.exec("pragma foreign_keys = on");
        this.db.exec("detach database snap");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export interface DirectoryOptions {
  db: Database;
  /** Sends a write to the primary and resolves with the index it was applied at. Set by the link layer. */
  forward?: (ops: DirectoryOp[]) => Promise<{ index: number }>;
  /** How long a write waits for a primary and for its own copy to catch up. */
  waitMs?: number;
}

/**
 * The directory as the rest of the server uses it. Reads go straight to the local database; writes
 * go through `write`, which applies at once on a one-node cluster and otherwise goes to the primary
 * (cluster.md section 3).
 */
export class Directory {
  private raft: RaftNode | undefined;
  private forward: ((ops: DirectoryOp[]) => Promise<{ index: number }>) | undefined;
  private readonly schema: Schema;
  private readonly waiters = new Set<{ index: number; resolve: () => void }>();
  private readonly waitMs: number;

  constructor(private readonly options: DirectoryOptions) {
    this.schema = new Schema(options.db);
    this.forward = options.forward;
    this.waitMs = options.waitMs ?? 10_000;
  }

  attach(raft: RaftNode, forward?: (ops: DirectoryOp[]) => Promise<{ index: number }>): void {
    this.raft = raft;
    if (forward) this.forward = forward;
  }

  /** Local reads, for the code that wants the database itself. */
  get db(): Database {
    return this.options.db;
  }

  status(): RaftStatus | undefined {
    return this.raft?.status();
  }

  /** Called as entries are applied, so writes sent to the primary can return once this copy has them. */
  noteApplied(index: number): void {
    for (const w of [...this.waiters]) {
      if (w.index <= index) {
        this.waiters.delete(w);
        w.resolve();
      }
    }
  }

  /** Checks operations against this node's schema without applying them. */
  validate(ops: DirectoryOp[]): DirectoryOp[] {
    const parsed = directoryWrite.parse({ ops });
    for (const op of parsed.ops) compile(this.schema, op);
    return parsed.ops;
  }

  /**
   * Applies a write on a one-node cluster, immediately and in the caller's own turn, with no log, no
   * message and no extra await. Returns false when other nodes are in the cluster; use `write`.
   */
  writeSolo(ops: DirectoryOp[]): boolean {
    const raft = this.raft;
    if (!raft) {
      this.applyUnclustered(ops);
      return true;
    }
    const checked = this.validate(ops);
    const outcome = raft.proposeSolo(JSON.stringify({ ops: checked }));
    if (!outcome) return false;
    if (!outcome.ok) throw new ApiError("invalid_input", outcome.error ?? "The write was refused.");
    return true;
  }

  /** True for the error of a write that was in flight when the primary changed: it may or may not have been saved. */
  static lostLeadership(e: unknown): boolean {
    return e instanceof ApiError && e.details?.reason === "lost_leadership";
  }

  /** The write every caller uses. Resolves when this node's copy has it. */
  async write(ops: DirectoryOp[]): Promise<void> {
    if (this.writeSolo(ops)) return;
    const raft = this.raft as RaftNode;
    const checked = this.validate(ops);
    if (raft.isLeader()) {
      await this.proposeHere(checked);
      return;
    }
    // A primary is being elected, or there is none: wait for one, then say so if it doesn't come.
    if (!(await this.waitForPrimary()) || !this.forward) {
      throw new ApiError(
        "unavailable",
        "The cluster has no primary right now, so this change has to wait. It will work again as soon as a primary is elected; check the other nodes are on.",
      );
    }
    if (raft.isLeader()) {
      await this.proposeHere(checked);
      return;
    }
    const { index } = await this.forward(checked);
    await this.waitApplied(index);
  }

  private async waitForPrimary(): Promise<boolean> {
    const raft = this.raft;
    if (!raft) return true;
    const deadline = Date.now() + this.waitMs;
    while (!raft.leaderId()) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    return true;
  }

  /** On the primary: orders collected row changes in the log. Also what a forwarded set of changes runs. */
  async proposeChanges(data: string): Promise<{ index: number }> {
    const raft = this.raft;
    if (!raft) return { index: 0 };
    try {
      const { index, result } = await raft.propose("write", data);
      if (!result.ok) throw new ApiError("invalid_input", result.error ?? "The change was refused.");
      return { index };
    } catch (e) {
      if (e instanceof RaftError) {
        throw new ApiError(
          "unavailable",
          e.code === "lost_leadership"
            ? "The primary changed while this change was being saved. It will be sent again."
            : e.message,
        );
      }
      throw e;
    }
  }

  /** On the primary: propose and wait for commit. Also what a forwarded write runs. */
  async proposeHere(ops: DirectoryOp[]): Promise<{ index: number }> {
    const raft = this.raft;
    if (!raft) {
      this.applyUnclustered(ops);
      return { index: 0 };
    }
    try {
      const { index, result } = await raft.propose("write", JSON.stringify({ ops: this.validate(ops) }));
      if (!result.ok) throw new ApiError("invalid_input", result.error ?? "The write was refused.");
      return { index };
    } catch (e) {
      if (e instanceof RaftError) {
        throw new ApiError(
          "unavailable",
          e.code === "lost_leadership"
            ? "The primary changed while this change was being saved. Check whether it took effect before trying again."
            : e.message,
          e.code === "lost_leadership" ? { reason: "lost_leadership" } : undefined,
        );
      }
      throw e;
    }
  }

  waitApplied(index: number): Promise<void> {
    const raft = this.raft;
    if (!raft || raft.status().lastApplied >= index) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { index, resolve: () => resolve() };
      this.waiters.add(waiter);
      const t = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(
          new ApiError(
            "unavailable",
            "The change was saved, but this node hasn't received it yet. Refresh in a moment.",
          ),
        );
      }, this.waitMs);
      t.unref();
    });
  }

  /** A directory with no consensus attached (tests, tools): the writes go straight to the database. */
  private applyUnclustered(ops: DirectoryOp[]): void {
    const checked = this.validate(ops);
    this.options.db.transaction(() => {
      for (const op of checked) {
        const { sql, params } = compile(this.schema, op);
        this.options.db.run(sql, params);
      }
    });
  }
}
