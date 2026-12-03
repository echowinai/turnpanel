import { constants, DatabaseSync, type Session, type SQLInputValue, type StatementSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import type { z } from "zod";
import { migrate } from "./migrations.js";

/**
 * The one storage layer. A small typed wrapper over `node:sqlite` so the rest of the server never
 * touches the driver (docs/specs/data-schemas.md section 1; docs/spikes/storage.md).
 */

/** The cluster directory database, or one space's database (which also carries sqlite-vec). */
export type DatabaseKind = "cluster" | "space";

export interface OpenOptions {
  kind: DatabaseKind;
  /** Overrides the migrations folder; tests use it to exercise newer or broken sets. */
  migrationsRoot?: string;
}

export type Params = readonly SQLInputValue[] | Record<string, SQLInputValue>;

export const MEMORY_PATH = ":memory:";

const WRITING_SQL = /^\s*(insert|update|delete|replace|with)\b/i;

/**
 * The cluster database's connection. It tells the storage layer when a statement that may write has
 * run, whoever ran it (our own methods or Better Auth through `raw()`), so replication can collect the
 * row changes afterwards (docs/specs/cluster.md section 3). Spaces' databases use the plain driver.
 */
class WatchedConnection extends DatabaseSync {
  notify: (() => void) | undefined;

  override prepare(sql: string): StatementSync {
    const statement = super.prepare(sql);
    if (!WRITING_SQL.test(sql)) return statement;
    const run = statement.run.bind(statement);
    const all = statement.all.bind(statement);
    const get = statement.get.bind(statement);
    // Instance properties shadow the prototype's methods; the statement stays a real StatementSync.
    statement.run = ((...args: SQLInputValue[]) => {
      try {
        return run(...args);
      } finally {
        this.notify?.();
      }
    }) as StatementSync["run"];
    statement.all = ((...args: SQLInputValue[]) => {
      try {
        return all(...args);
      } finally {
        this.notify?.();
      }
    }) as StatementSync["all"];
    statement.get = ((...args: SQLInputValue[]) => {
      try {
        return get(...args);
      } finally {
        this.notify?.();
      }
    }) as StatementSync["get"];
    return statement;
  }

  override exec(sql: string): void {
    try {
      super.exec(sql);
    } finally {
      this.notify?.();
    }
  }
}

/** What a conflicting row change does when a changeset is applied (see `applyChanges`). */
function resolveConflict(kind: number): number {
  switch (kind) {
    // The row is not what the change expected, or it is already there: the change wins, which makes
    // applying the same change twice, and applying a node's own change back to it, harmless.
    case constants.SQLITE_CHANGESET_DATA:
    case constants.SQLITE_CHANGESET_CONFLICT:
      return constants.SQLITE_CHANGESET_REPLACE;
    // Deleting or updating a row that is already gone has nothing left to do.
    case constants.SQLITE_CHANGESET_NOTFOUND:
      return constants.SQLITE_CHANGESET_OMIT;
    // A real constraint (a second person with the same email): refuse the whole change on every node.
    default:
      return constants.SQLITE_CHANGESET_ABORT;
  }
}

export class Database {
  readonly kind: DatabaseKind;
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;
  private closed = false;
  private sessions = new Map<string, Session>();
  private capturing = false;
  private readonly observers = new Set<() => void>();
  private observationQueued = false;
  private writeListener: (() => void) | undefined;

  private constructor(path: string, kind: DatabaseKind, db: DatabaseSync) {
    this.path = path;
    this.kind = kind;
    this.db = db;
  }

  /** Move a settled job tree between this node's space databases in one SQLite transaction. */
  moveJobsTo(target: Database, ids: string[], prepare?: () => void): void {
    if (this.depth || target.depth) throw new Error("A job move needs its own transaction.");
    // SQLite's super-journal makes attached commits atomic across files. WAL does not, so
    // checkpoint both connections and use rollback journals for this synchronous operation.
    const mode = this.db.prepare("pragma journal_mode = delete").get() as { journal_mode: string };
    if (mode.journal_mode !== "delete")
      throw new Error("The source database could not enter atomic transfer mode.");
    let attached = false;
    try {
      const targetMode = target.db.prepare("pragma journal_mode = delete").get() as { journal_mode: string };
      if (targetMode.journal_mode !== "delete")
        throw new Error("The target database could not enter atomic transfer mode.");
      this.db.prepare("attach database ? as incoming").run(target.path);
      attached = true;
      this.transaction(() => {
        // Parents precede children in the caller's recursive tree. Defer self-references until all exist.
        this.db.exec("pragma defer_foreign_keys = on");
        for (const id of ids)
          this.run("insert into incoming.jobs select * from main.jobs where id = ?", [id]);
        for (const table of ["job_events", "job_blobs", "job_pins", "pending_requests"] as const) {
          for (const id of ids)
            this.run(`insert into incoming.${table} select * from main.${table} where job_id = ?`, [id]);
        }
        prepare?.();
        for (const id of [...ids].reverse()) this.run("delete from main.jobs where id = ?", [id]);
      });
    } finally {
      // Once committed, journal housekeeping must never make the caller remove the transferred files.
      // Opening the databases after a restart also restores WAL.
      for (const finish of [
        () => {
          if (attached) this.db.exec("detach database incoming");
        },
        () => this.db.exec("pragma journal_mode = wal"),
        () => target.db.exec("pragma journal_mode = wal"),
      ]) {
        try {
          finish();
        } catch {
          // A journal can be restored at the next open; never turn a committed move into a failed copy.
          process.emitWarning("Job move journal cleanup will be retried when the database opens.");
        }
      }
    }
  }

  /** Opens (creating if needed) and migrates a database. Use `MEMORY_PATH` or `openMemory` for tests. */
  static open(path: string, options: OpenOptions): Database {
    const { kind } = options;
    const raw =
      kind === "cluster" ? new WatchedConnection(path) : new DatabaseSync(path, { allowExtension: true });
    const database = new Database(path, kind, raw);
    if (raw instanceof WatchedConnection)
      raw.notify = () => {
        database.writeListener?.();
        database.scheduleObservation();
      };
    try {
      if (kind === "space") {
        sqliteVec.load(raw);
        // Loading is per connection; turn it off again so SQL load_extension() stays refused.
        raw.enableLoadExtension(false);
      }
      raw.exec("pragma journal_mode = wal");
      raw.exec("pragma foreign_keys = on");
      raw.exec("pragma busy_timeout = 5000");
      migrate(database, kind, options.migrationsRoot);
    } catch (error) {
      database.close();
      throw error;
    }
    return database;
  }

  /** Inspect existing storage during startup without creating or migrating it. */
  static openReadOnly(path: string, kind: DatabaseKind): Database {
    return new Database(path, kind, new DatabaseSync(path, { readOnly: true }));
  }

  static openMemory(kind: DatabaseKind, options: { migrationsRoot?: string } = {}): Database {
    return Database.open(MEMORY_PATH, { kind, ...options });
  }

  /** The first row, or undefined when nothing matches. */
  get<T = Record<string, unknown>>(sql: string, params?: Params): T | undefined {
    const row = this.statement(sql).get(...spread(params));
    return row === undefined ? undefined : (plain(row) as T);
  }

  all<T = Record<string, unknown>>(sql: string, params?: Params): T[] {
    return this.statement(sql)
      .all(...spread(params))
      .map((row) => plain(row) as T);
  }

  run(sql: string, params?: Params): { changes: number; lastInsertRowid: number | bigint } {
    const result = this.statement(sql).run(...spread(params));
    return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
  }

  /** Runs SQL with no parameters and no result, such as a migration file. */
  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * Runs `fn` atomically. The outermost call is BEGIN IMMEDIATE (so a writer waits for the lock up
   * front instead of failing halfway); nested calls are savepoints, so an inner throw undoes only
   * the inner work. The callback must be synchronous: the driver is.
   */
  transaction<T>(fn: () => T): T {
    const outermost = this.depth === 0;
    const savepoint = `sp_${this.depth}`;
    this.db.exec(outermost ? "begin immediate" : `savepoint ${savepoint}`);
    this.depth += 1;
    try {
      const result = fn();
      if (isPromise(result)) {
        throw new TypeError(
          "Database.transaction needs a synchronous function; an async one would commit before it finished.",
        );
      }
      this.depth -= 1;
      this.db.exec(outermost ? "commit" : `release ${savepoint}`);
      return result;
    } catch (error) {
      this.depth -= 1;
      if (outermost) {
        this.db.exec("rollback");
      } else {
        // Rolling back to a savepoint keeps it on the stack, so release it as well.
        this.db.exec(`rollback to ${savepoint}`);
        this.db.exec(`release ${savepoint}`);
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Change capture, for replication (cluster database only)

  /** Observe settled directory state without replacing the replication collector. Reads in an observer are silent. */
  observe(listener: () => void): () => void {
    this.observers.add(listener);
    return () => {
      this.observers.delete(listener);
    };
  }

  private scheduleObservation(): void {
    if (this.observationQueued || this.observers.size === 0) return;
    this.observationQueued = true;
    queueMicrotask(() => {
      if (!this.closed) for (const listener of this.observers) listener();
      this.observationQueued = false;
    });
  }

  /** Called after any statement that may have written, on any path to this connection. */
  onWrite(listener: (() => void) | undefined): void {
    this.writeListener = listener;
  }

  /** True while row changes are being recorded. */
  get isCapturing(): boolean {
    return this.capturing;
  }

  /**
   * Starts recording the row changes of every table that replicates (not `raft_*`, `schema_migrations`,
   * `ee_migrations` or SQLite's own). Tables made after this call are not recorded until it is called again.
   */
  startCapture(): void {
    this.stopCapture();
    for (const name of this.replicatedTables()) {
      this.sessions.set(name, this.db.createSession({ table: name }));
    }
    this.capturing = true;
  }

  stopCapture(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.capturing = false;
  }

  /**
   * The row changes committed since the last call, as one changeset, or undefined when there are none.
   * Rolled-back work is never in it. Must not be called inside `transaction`.
   */
  takeChanges(): Buffer | undefined {
    if (!this.capturing || this.depth > 0) return undefined;
    const parts: Buffer[] = [];
    for (const [name, session] of this.sessions) {
      const changes = session.changeset();
      if (changes.length === 0) continue;
      parts.push(Buffer.from(changes));
      session.close();
      this.sessions.set(name, this.db.createSession({ table: name }));
    }
    return parts.length > 0 ? Buffer.concat(parts) : undefined;
  }

  /**
   * Runs `fn` with recording paused, so what it writes (a changeset from another node, a snapshot)
   * is not recorded as this node's own change. The caller takes pending changes first.
   */
  withoutCapture<T>(fn: () => T): T {
    if (!this.capturing) return fn();
    if (this.takeChanges() !== undefined) {
      throw new Error(
        "Local changes were still waiting to be collected; collect them before applying others.",
      );
    }
    this.stopCapture();
    try {
      return fn();
    } finally {
      this.startCapture();
    }
  }

  /**
   * Applies a changeset made on another node. Conflicts resolve the same way on every node (the change
   * wins over a different or missing row; a violated constraint refuses the whole change), tables that
   * do not replicate are refused, and the columns are checked by SQLite against this node's schema.
   */
  applyChanges(changes: Uint8Array): { ok: true } | { ok: false; error: string } {
    const allowed = new Set(this.replicatedTables());
    const refused = new Set<string>();
    try {
      const applied = this.db.applyChangeset(changes, {
        filter: (table) => {
          if (allowed.has(table)) return true;
          refused.add(table);
          return false;
        },
        onConflict: resolveConflict,
      });
      this.scheduleObservation();
      if (refused.size > 0) {
        return { ok: false, error: `${[...refused].join(", ")} is not a directory table.` };
      }
      return applied
        ? { ok: true }
        : {
            ok: false,
            error:
              "The change broke a rule of the directory (for example a duplicate email), so it was refused.",
          };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Tables whose rows replicate: everything except Raft's own tables, migrations bookkeeping and SQLite's. */
  replicatedTables(): string[] {
    return this.all<{ name: string }>(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like 'raft_%' and name not in ('schema_migrations', 'ee_migrations') order by name",
    ).map((r) => r.name);
  }

  /**
   * The underlying connection. It exists only so Better Auth can use the same connection as the
   * rest of the server; everything else goes through the methods above.
   */
  raw(): DatabaseSync {
    return this.db;
  }

  /** False once `close` has run. */
  get isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopCapture();
    this.statements.clear();
    this.db.close();
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
}

// Positional values are spread; a named-parameter object is passed as the single argument. The driver
// accepts that object but its types only list it on a separate overload, hence the cast.
function spread(params: Params | undefined): SQLInputValue[] {
  if (params === undefined) return [];
  return Array.isArray(params) ? [...params] : [params as unknown as SQLInputValue];
}

/** node:sqlite returns null-prototype rows; copy them to ordinary objects so equality and spreads behave. */
function plain(row: unknown): unknown {
  return row !== null && typeof row === "object" ? { ...row } : row;
}

function isPromise(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

/** Reads a JSON column, checking it against the schema of the same name in packages/api. */
export function readJson<S extends z.ZodType>(schema: S, text: string, column: string): z.output<S> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`The stored value in ${column} is not valid JSON.`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`The stored value in ${column} does not match its schema: ${result.error.message}`);
  }
  return result.data;
}

/** Serialises a value for a JSON column after checking it, so bad data never reaches the file. */
export function writeJson<S extends z.ZodType>(schema: S, value: z.input<S>, column: string): string {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`The value for ${column} does not match its schema: ${result.error.message}`);
  }
  return JSON.stringify(result.data);
}

/**
 * Reads rows from a copy of another program's SQLite file (a harness's own store, memory-and-skills.md section 10),
 * without migrating it. The program's own file is never opened: the copy may take in its write-ahead log.
 */
export function readForeignRows<T = Record<string, unknown>>(copy: string, sql: string): T[] {
  const db = new DatabaseSync(copy);
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => plain(row) as T);
  } finally {
    db.close();
  }
}
