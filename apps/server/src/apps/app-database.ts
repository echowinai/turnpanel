import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { ApiError } from "@turnpanel/api";

/** The limits of an app's database (apps.md §6). */
export const APP_DB_LIMITS = {
  statementTimeoutMs: 2_000,
  maxRows: 10_000,
  maxResultBytes: 4 * 1024 * 1024,
  maxSqlChars: 100 * 1024,
  maxValueBytes: 64 * 1024,
  /** Default size quota, raisable by an admin. */
  defaultQuotaBytes: 100 * 1024 * 1024,
  /** A worker with nothing to do for this long is stopped; the next call starts it again. */
  idleStopMs: 30_000,
} as const;

const PAGE_SIZE = 4096;

type Scalar = string | number | boolean | null;
export type SqlParams = Scalar[] | Record<string, Scalar>;
export interface SqlStatement {
  sql: string;
  params?: SqlParams;
}
export interface WriteResult {
  changes: number;
  lastInsertRowid: number;
}
export interface MigrationFile {
  version: number;
  name: string;
  sql: string;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** The statement's time limit; set once the worker is ready, so starting it never counts against the statement. */
  timer?: ReturnType<typeof setTimeout>;
  /** Starts the time limit (when the worker says it is ready). */
  arm(): void;
  /** Told how far a long request (a backup) has got. */
  progress?(step: { done: number; total: number }): void;
}

/** How long a new worker may take to open its database before its waiting statements fail. */
const WORKER_START_MS = 30_000;

export interface AppDatabaseOptions {
  path: string;
  quotaBytes?: number;
  statementTimeoutMs?: number;
  /** Where the worker script is; tests and the compiled server both resolve it beside this file. */
  workerUrl?: URL;
  /** Told which tables a write touched, for `db.changed`. */
  onChange?: (tables: string[]) => void;
}

function defaultWorkerUrl(): URL {
  const js = new URL("./db-worker.js", import.meta.url);
  // From source (tests, tsx) there is only the .ts file; Node strips its types.
  return existsSync(js) ? js : new URL("./db-worker.ts", import.meta.url);
}

/** Turns the worker's SQLite errors into messages an app author can act on. */
function mapError(error: { message: string; code: string | null; errcode: number | null }): ApiError {
  const text = error.message;
  if (/database or disk is full|SQLITE_FULL/i.test(text)) {
    return new ApiError(
      "quota_exceeded",
      "This app's database is full. Delete rows it no longer needs, or ask a space admin to raise its size limit.",
    );
  }
  if (/not authorized|authorization denied/i.test(text)) {
    return new ApiError(
      "forbidden",
      "That SQL isn't allowed in an app's database: no ATTACH, VACUUM INTO, extensions, transactions or PRAGMAs beyond table_info and similar reads, and db.query is read-only.",
    );
  }
  if (error.code === "ERR_SQLITE_ERROR" || error.errcode !== null) {
    return new ApiError("invalid_input", `SQLite said: ${text}`);
  }
  return new ApiError(
    "invalid_input",
    text === "value_too_large" ? "That value is too big for storage (64 KiB at most)." : text,
  );
}

/**
 * One app's database file, reached only through a worker thread that applies the isolation in `db-worker.ts`.
 * The worker starts on first use, stops when idle, and is terminated (and restarted by the next call) when a
 * statement runs past its time limit, since SQLite offers no way to interrupt it from outside.
 */
export class AppDatabase {
  private worker: Worker | undefined;
  /** The current worker has opened its database and answers. */
  private ready = false;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly options: AppDatabaseOptions) {}

  get path(): string {
    return this.options.path;
  }

  async query(sql: string, params?: SqlParams) {
    this.checkLength(sql);
    this.checkSingle(sql);
    return this.request<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }>({
      op: "query",
      sql,
      params,
    });
  }

  async exec(sql: string, params?: SqlParams): Promise<WriteResult> {
    this.checkLength(sql);
    this.checkSingle(sql);
    const r = await this.request<WriteResult & { tables: string[] }>({ op: "exec", sql, params });
    this.changed(r.tables);
    return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
  }

  async batch(statements: readonly SqlStatement[]): Promise<WriteResult[]> {
    for (const s of statements) {
      this.checkLength(s.sql);
      this.checkSingle(s.sql);
    }
    const r = await this.request<{ results: WriteResult[]; tables: string[] }>({
      op: "batch",
      statements,
    });
    this.changed(r.tables);
    return r.results;
  }

  /** Applies numbered migrations above the database's `user_version`, all in one transaction. */
  async migrate(files: readonly MigrationFile[]): Promise<{ version: number; applied: number }> {
    const current = (await this.info()).version;
    const todo = [...files].filter((f) => f.version > current).sort((a, b) => a.version - b.version);
    if (todo.length === 0) return { version: current, applied: 0 };
    for (const f of todo) this.checkLength(f.sql);
    await this.snapshot();
    try {
      const r = await this.request<{ version: number; tables: string[] }>({ op: "migrate", files: todo });
      this.changed(r.tables);
      return { version: r.version, applied: todo.length };
    } catch (error) {
      // The transaction rolled back, so data is as it was; the caller keeps the old code.
      const e = error instanceof ApiError ? error : ApiError.from(error);
      const file = todo[0]?.name ?? "a migration";
      throw new ApiError("conflict", `Migration failed and was rolled back (${file}...): ${e.message}`);
    }
  }

  async kvGet(key: string): Promise<{ found: boolean; value?: unknown; version: number | null }> {
    const r = await this.request<{ found: boolean; value?: string; version?: number }>({ op: "kv.get", key });
    return r.found
      ? { found: true, value: JSON.parse(r.value as string), version: r.version ?? null }
      : { found: false, version: null };
  }

  async kvSet(key: string, value: unknown): Promise<number> {
    const json = JSON.stringify(value === undefined ? null : value);
    if (Buffer.byteLength(json) > APP_DB_LIMITS.maxValueBytes) {
      throw new ApiError(
        "quota_exceeded",
        "A saved value can be at most 64 KiB. Put bigger data in a table.",
      );
    }
    const r = await this.request<{ version: number }>({ op: "kv.set", key, value: json });
    return r.version;
  }

  async kvDelete(key: string): Promise<boolean> {
    return (await this.request<{ removed: boolean }>({ op: "kv.delete", key })).removed;
  }

  async kvList(prefix: string, limit: number): Promise<string[]> {
    return (await this.request<{ keys: string[] }>({ op: "kv.list", prefix, limit })).keys;
  }

  info(): Promise<{ bytes: number; version: number }> {
    return this.request({ op: "info" });
  }

  /** Copies the database file beside itself before a migration, so a bad one can be undone by hand. */
  async snapshot(): Promise<string | undefined> {
    if (!existsSync(this.options.path)) return undefined;
    await this.request({ op: "checkpoint" });
    const target = `${this.options.path}.before-migration`;
    await copyFile(this.options.path, target);
    return target;
  }

  /**
   * Copies the database to `path` while the app keeps working (SQLite's online backup), for copying or moving the
   * app to another space (apps.md section 3b). It has no statement time limit; `signal` stops it by stopping the
   * worker, and the half-written file is removed. Progress is in database pages.
   */
  async backupTo(
    path: string,
    options: { onProgress?: (step: { done: number; total: number }) => void; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (options.signal?.aborted) throw new ApiError("conflict", "The copy was cancelled.");
    mkdirSync(dirname(path), { recursive: true });
    const worker = this.ensureWorker();
    const stop = () => {
      this.fail(worker, new ApiError("conflict", "The copy was cancelled."));
      void this.stopWorker(worker);
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    try {
      await this.request({ op: "backup", path }, { timeoutMs: null, onProgress: options.onProgress });
    } catch (error) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${path}${suffix}`, { force: true });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", stop);
    }
  }

  /** Stops the worker and, when asked, removes the file (uninstall). */
  async close(options: { remove?: boolean } = {}): Promise<void> {
    this.closed = true;
    await this.stop();
    if (options.remove) {
      for (const suffix of ["", "-wal", "-shm", ".before-migration"]) {
        rmSync(`${this.options.path}${suffix}`, { force: true });
      }
    }
  }

  /** SQLite would silently run only the first statement, so a second one is refused (use db.batch for several). */
  private checkSingle(sql: string): void {
    if (hasSecondStatement(sql)) {
      throw new ApiError(
        "invalid_input",
        "Send one SQL statement per call. Use db.batch to run several in one transaction.",
      );
    }
  }

  private checkLength(sql: string): void {
    if (sql.length > APP_DB_LIMITS.maxSqlChars) {
      throw new ApiError(
        "invalid_input",
        "A statement can be at most 100 KB. Split it, or pass big values as parameters.",
      );
    }
  }

  private changed(tables: string[]): void {
    if (tables.length > 0) this.options.onChange?.(tables);
  }

  private ensureWorker(): Worker {
    if (this.closed) throw new ApiError("conflict", "This app's database is closed.");
    if (this.worker) return this.worker;
    mkdirSync(dirname(this.options.path), { recursive: true });
    const quota = this.options.quotaBytes ?? APP_DB_LIMITS.defaultQuotaBytes;
    const worker = new Worker(this.options.workerUrl ?? defaultWorkerUrl(), {
      workerData: {
        path: this.options.path,
        maxPageCount: Math.ceil(quota / PAGE_SIZE),
        maxRows: APP_DB_LIMITS.maxRows,
        maxResultBytes: APP_DB_LIMITS.maxResultBytes,
        maxValueBytes: APP_DB_LIMITS.maxValueBytes,
        sqlLength: APP_DB_LIMITS.maxSqlChars,
      },
    });
    this.ready = false;
    // A start that never finishes (a disk that doesn't answer) must not leave statements waiting forever.
    this.startTimer = setTimeout(() => {
      this.fail(worker, new ApiError("unavailable", "The app database didn't start. Try again."));
      void worker.terminate();
    }, WORKER_START_MS);
    this.startTimer.unref();
    worker.on(
      "message",
      (m: {
        id: number;
        ok: boolean;
        ready?: boolean;
        progress?: { done: number; total: number };
        value?: unknown;
        error?: { message: string; code: string | null; errcode: number | null };
      }) => {
        if (m.progress) {
          this.pending.get(m.id)?.progress?.(m.progress);
          return;
        }
        if (m.ready) {
          if (this.worker !== worker) return;
          this.ready = true;
          if (this.startTimer) clearTimeout(this.startTimer);
          for (const p of this.pending.values()) p.arm();
          return;
        }
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.value);
        else p.reject(mapError(m.error ?? { message: "Unknown database error", code: null, errcode: null }));
        this.armIdle();
      },
    );
    worker.on("error", (error) =>
      this.fail(worker, new ApiError("internal", `The app database stopped: ${error.message}`)),
    );
    worker.on("exit", () =>
      this.fail(worker, new ApiError("unavailable", "The app database stopped. Try again.")),
    );
    worker.unref();
    this.worker = worker;
    return worker;
  }

  private request<T>(
    body: Record<string, unknown>,
    options: {
      /** null: no time limit (a backup, which the caller can stop). */
      timeoutMs?: number | null;
      onProgress?: ((step: { done: number; total: number }) => void) | undefined;
    } = {},
  ): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    const timeoutMs =
      options.timeoutMs === undefined
        ? (this.options.statementTimeoutMs ?? APP_DB_LIMITS.statementTimeoutMs)
        : options.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = {
        resolve: resolve as (v: unknown) => void,
        reject,
        ...(options.onProgress ? { progress: options.onProgress } : {}),
        arm: () => {
          if (p.timer || timeoutMs === null) return;
          p.timer = setTimeout(() => {
            this.pending.delete(id);
            reject(
              new ApiError(
                "invalid_input",
                `That statement took longer than ${timeoutMs / 1000} seconds and was stopped. Add an index, or ask for less.`,
              ),
            );
            // SQLite can't be interrupted from outside, so the worker goes; uncommitted work rolls back with it.
            void this.stopWorker(worker);
          }, timeoutMs);
        },
      };
      this.pending.set(id, p);
      // The clock is the statement's own: a worker still opening its database starts it when it is ready.
      if (this.ready) p.arm();
      worker.postMessage({ id, ...body });
    });
  }

  private fail(worker: Worker, error: ApiError): void {
    if (this.worker === worker) {
      this.worker = undefined;
      this.ready = false;
      if (this.startTimer) clearTimeout(this.startTimer);
    }
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(error);
      this.pending.delete(id);
    }
  }

  private async stopWorker(worker: Worker): Promise<void> {
    if (this.worker === worker) {
      this.worker = undefined;
      this.ready = false;
      if (this.startTimer) clearTimeout(this.startTimer);
    }
    await worker.terminate();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => void this.stop(), APP_DB_LIMITS.idleStopMs);
    this.idleTimer.unref();
  }

  private async stop(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const worker = this.worker;
    if (worker) await this.stopWorker(worker);
  }
}

/** Reads `db/NNN_name.sql` from an app project, in version order. */
export function readMigrations(projectDir: string): MigrationFile[] {
  const dir = join(projectDir, "db");
  if (!existsSync(dir)) return [];
  const files: MigrationFile[] = [];
  for (const name of readdirSync(dir)) {
    const m = /^(\d{3,6})_[A-Za-z0-9_-]+\.sql$/.exec(name);
    if (!m) continue;
    files.push({ version: Number(m[1]), name, sql: readFileSync(join(dir, name), "utf8") });
  }
  files.sort((a, b) => a.version - b.version);
  for (let i = 1; i < files.length; i++) {
    if (files[i]?.version === files[i - 1]?.version) {
      throw new ApiError(
        "invalid_input",
        `Two migrations are numbered ${files[i]?.version}. Number them 001, 002, 003 in order.`,
      );
    }
  }
  return files;
}

/** The databases of one node's apps, opened on first use. */
export class AppDatabases {
  private readonly open = new Map<string, AppDatabase>();

  constructor(
    /** `<data>/spaces/<spaceId>/apps`: each app's file is `<appId>.sqlite` in it. */
    private readonly dirFor: (spaceId: string) => string,
    private readonly hooks: {
      quotaBytes?: (spaceId: string, appId: string) => number | undefined;
      onChange?: (spaceId: string, appId: string, tables: string[]) => void;
      workerUrl?: URL;
      statementTimeoutMs?: number;
    } = {},
  ) {}

  get(spaceId: string, appId: string): AppDatabase {
    const key = `${spaceId}/${appId}`;
    let db = this.open.get(key);
    if (!db) {
      const quotaBytes = this.hooks.quotaBytes?.(spaceId, appId);
      db = new AppDatabase({
        path: join(this.dirFor(spaceId), `${appId}.sqlite`),
        ...(quotaBytes ? { quotaBytes } : {}),
        ...(this.hooks.workerUrl ? { workerUrl: this.hooks.workerUrl } : {}),
        ...(this.hooks.statementTimeoutMs ? { statementTimeoutMs: this.hooks.statementTimeoutMs } : {}),
        onChange: (tables) => this.hooks.onChange?.(spaceId, appId, tables),
      });
      this.open.set(key, db);
    }
    return db;
  }

  /** Stops and, with `remove`, deletes one app's database. */
  async drop(spaceId: string, appId: string, remove: boolean): Promise<void> {
    const key = `${spaceId}/${appId}`;
    const db = this.open.get(key) ?? this.get(spaceId, appId);
    this.open.delete(key);
    await db.close({ remove });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.open.values()].map((d) => d.close()));
    this.open.clear();
  }
}

/**
 * True when text follows a statement's closing semicolon. Quoted names and strings and comments are skipped.
 * A CREATE TRIGGER body holds semicolons of its own, so triggers are not checked.
 */
export function hasSecondStatement(sql: string): boolean {
  if (/^\s*create\s+(temp(orary)?\s+)?trigger\b/i.test(sql)) return false;
  let i = 0;
  let ended = false;
  while (i < sql.length) {
    const c = sql[i] as string;
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (ended) return true;
    if (c === ";") {
      ended = true;
      i++;
      continue;
    }
    const close = c === "'" || c === '"' || c === "`" ? c : c === "[" ? "]" : undefined;
    if (close) {
      i++;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (close !== "]" && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
    }
    i++;
  }
  return false;
}
