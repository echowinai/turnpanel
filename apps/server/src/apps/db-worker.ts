/**
 * The isolated app database worker (apps.md §6, docs/spikes/storage.md Q4). One worker thread owns one app's
 * SQLite file and nothing else. Self-contained on purpose: it runs as its own thread and, in tests, straight
 * from source with Node's type stripping, so it imports only Node built-ins and uses only erasable TypeScript.
 *
 * The protections, all on the one connection that app SQL can reach:
 * - an authorizer that denies ATTACH, DETACH (so also VACUUM INTO), load_extension and friends, transactions,
 *   writes to host tables (`__tp_*`) and any PRAGMA outside a short allow-list;
 * - `limits.attach = 0`, defensive mode, extension loading off, `trusted_schema = OFF`;
 * - SQL length, expression depth, string size and similar limits;
 * - `max_page_count` for the size quota.
 * The host (the thread that owns this worker) adds the per-statement time limit by terminating the worker.
 */
import { backup, DatabaseSync, constants as sqlite } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

interface WorkerConfig {
  path: string;
  maxPageCount: number;
  maxRows: number;
  maxResultBytes: number;
  maxValueBytes: number;
  sqlLength: number;
}
type Scalar = string | number | boolean | null;
type Params = Scalar[] | Record<string, Scalar>;
type Statement = { sql: string; params?: Params };

type Request =
  | { id: number; op: "query"; sql: string; params?: Params }
  | { id: number; op: "exec"; sql: string; params?: Params }
  | { id: number; op: "batch"; statements: Statement[] }
  | { id: number; op: "migrate"; files: { version: number; name: string; sql: string }[] }
  | { id: number; op: "kv.get"; key: string }
  | { id: number; op: "kv.set"; key: string; value: string }
  | { id: number; op: "kv.delete"; key: string }
  | { id: number; op: "kv.list"; prefix: string; limit: number }
  | { id: number; op: "info" }
  | { id: number; op: "checkpoint" }
  | { id: number; op: "backup"; path: string };

const config = workerData as WorkerConfig;

// What app SQL may do. `host` is for TurnPanel's own statements (the key/value table, migrations bookkeeping).
let mode: "query" | "write" | "host" = "host";
let touched = new Set<string>();

/**
 * PRAGMAs an app may use. The authorizer's second argument is the pragma's argument or the value being set, and
 * it can't tell the two apart, so each name says what is safe: introspection pragmas take an argument,
 * `user_version` only reads (the host owns it), and `foreign_keys` may be set.
 */
const ARGUMENT_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
]);
const READ_ONLY_PRAGMAS = new Set(["user_version"]);
const SETTABLE_PRAGMAS = new Set(["foreign_keys", "defer_foreign_keys"]);
/** Functions that reach outside the database. `load_extension` is also off at the connection. */
const DENIED_FUNCTIONS = new Set([
  "load_extension",
  "readfile",
  "writefile",
  "edit",
  "fts3_tokenizer",
  "zipfile",
]);
// Actions that carry the table they touch in the first argument.
const TABLE_ACTIONS = new Set<number>([
  sqlite.SQLITE_INSERT,
  sqlite.SQLITE_UPDATE,
  sqlite.SQLITE_DELETE,
  sqlite.SQLITE_CREATE_TABLE,
  sqlite.SQLITE_DROP_TABLE,
  sqlite.SQLITE_ALTER_TABLE,
]);
// Actions that are read-only for query mode.
const QUERY_ACTIONS = new Set<number>([
  sqlite.SQLITE_SELECT,
  sqlite.SQLITE_READ,
  sqlite.SQLITE_FUNCTION,
  sqlite.SQLITE_RECURSIVE,
]);

function authorize(action: number, a1: string | null, a2: string | null): number {
  const { SQLITE_OK: ok, SQLITE_DENY: deny } = sqlite;
  if (action === sqlite.SQLITE_ATTACH || action === sqlite.SQLITE_DETACH) return deny;
  if (mode === "host") return ok;
  if (action === sqlite.SQLITE_FUNCTION) return DENIED_FUNCTIONS.has((a2 ?? "").toLowerCase()) ? deny : ok;
  if (action === sqlite.SQLITE_PRAGMA) {
    const name = (a1 ?? "").toLowerCase();
    if (ARGUMENT_PRAGMAS.has(name) || SETTABLE_PRAGMAS.has(name)) return ok;
    return READ_ONLY_PRAGMAS.has(name) && (a2 === null || a2 === undefined) ? ok : deny;
  }
  if (action === sqlite.SQLITE_TRANSACTION || action === sqlite.SQLITE_SAVEPOINT) return deny;
  if (action === sqlite.SQLITE_CREATE_VTABLE) return (a2 ?? "").toLowerCase() === "fts5" ? ok : deny;
  if (action === sqlite.SQLITE_DROP_VTABLE) return ok;
  if (mode === "query") return QUERY_ACTIONS.has(action) ? ok : deny;
  if (TABLE_ACTIONS.has(action) && (a1 ?? "").startsWith("__tp_")) return deny;
  if (TABLE_ACTIONS.has(action) && a1) touched.add(a1);
  return ok;
}

const db = new DatabaseSync(config.path, {
  defensive: true,
  allowExtension: false,
  limits: {
    attach: 0,
    sqlLength: config.sqlLength,
    length: 4_000_000,
    exprDepth: 100,
    compoundSelect: 20,
    functionArg: 16,
    likePatternLength: 200,
    variableNumber: 200,
    triggerDepth: 10,
  },
});
db.exec("pragma journal_mode = wal");
db.exec("pragma synchronous = normal");
db.exec("pragma busy_timeout = 2000");
db.exec("pragma foreign_keys = on");
db.exec("pragma temp_store = memory");
db.exec("pragma trusted_schema = off");
db.exec("pragma cell_size_check = on");
db.exec(`pragma max_page_count = ${Math.max(1, Math.floor(config.maxPageCount))}`);
db.exec(
  "create table if not exists __tp_kv (key text primary key, value text not null, version integer not null default 1, updated_at text not null)",
);
db.setAuthorizer((action, a1, a2) => authorize(action, a1, a2));

function toBound(params: Params | undefined): Scalar[] | [Record<string, Scalar>] {
  if (params === undefined) return [];
  const clean = (v: Scalar) => (typeof v === "boolean" ? (v ? 1 : 0) : v);
  if (Array.isArray(params)) return params.map(clean);
  return [
    Object.fromEntries(Object.entries(params).map(([k, v]) => [k, clean(v)])) as Record<string, Scalar>,
  ];
}

function plainValue(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return { $base64: Buffer.from(v).toString("base64") };
  return v;
}

function runQuery(sql: string, params?: Params) {
  mode = "query";
  try {
    const stmt = db.prepare(sql);
    const columns = stmt.columns().map((c) => c.name);
    const rows: Record<string, unknown>[] = [];
    let bytes = 0;
    let truncated = false;
    for (const raw of stmt.iterate(...(toBound(params) as never[]))) {
      if (rows.length >= config.maxRows) {
        truncated = true;
        break;
      }
      const row: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) row[k] = plainValue(v);
      bytes += JSON.stringify(row).length;
      if (bytes > config.maxResultBytes) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    return { columns, rows, truncated };
  } finally {
    mode = "host";
  }
}

function runWrite(sql: string, params?: Params) {
  mode = "write";
  try {
    const result = db.prepare(sql).run(...(toBound(params) as never[]));
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  } finally {
    mode = "host";
  }
}

/** A statement must not leave a transaction open: apps can't hold a lock while they wait on a page. */
function assertNoOpenTransaction() {
  if (db.isTransaction) {
    db.exec("rollback");
    throw new Error("A transaction was left open. Apps can't hold one across calls; use db.batch.");
  }
}

function inTransaction<T>(fn: () => T): T {
  db.exec("begin immediate");
  try {
    const out = fn();
    db.exec("commit");
    return out;
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    throw error;
  }
}

function takeTouched(): string[] {
  const tables = [...touched].filter((t) => !t.startsWith("__tp_") && !t.startsWith("sqlite_"));
  touched = new Set();
  return tables;
}

function handle(req: Request): unknown {
  switch (req.op) {
    case "query":
      return runQuery(req.sql, req.params);
    case "exec": {
      touched = new Set();
      const result = runWrite(req.sql, req.params);
      assertNoOpenTransaction();
      return { ...result, tables: takeTouched() };
    }
    case "batch": {
      touched = new Set();
      const results = inTransaction(() => req.statements.map((s) => runWrite(s.sql, s.params)));
      return { results, tables: takeTouched() };
    }
    case "migrate": {
      touched = new Set();
      inTransaction(() => {
        for (const file of req.files) {
          mode = "write";
          try {
            db.exec(file.sql);
          } finally {
            mode = "host";
          }
          db.exec(`pragma user_version = ${Math.floor(file.version)}`);
        }
      });
      return {
        tables: takeTouched(),
        version: Number((db.prepare("pragma user_version").get() as { user_version: number }).user_version),
      };
    }
    case "kv.get": {
      const row = db.prepare("select value, version from __tp_kv where key = ?").get(req.key) as
        | { value: string; version: number }
        | undefined;
      return row ? { found: true, value: row.value, version: Number(row.version) } : { found: false };
    }
    case "kv.set": {
      if (Buffer.byteLength(req.value) > config.maxValueBytes) throw new Error("value_too_large");
      db.prepare(
        `insert into __tp_kv (key, value, version, updated_at) values (?, ?, 1, ?)
         on conflict (key) do update set value = excluded.value, version = version + 1, updated_at = excluded.updated_at`,
      ).run(req.key, req.value, new Date().toISOString());
      const row = db.prepare("select version from __tp_kv where key = ?").get(req.key) as { version: number };
      return { version: Number(row.version) };
    }
    case "kv.delete":
      return { removed: Number(db.prepare("delete from __tp_kv where key = ?").run(req.key).changes) > 0 };
    case "kv.list": {
      const escaped = req.prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = db
        .prepare("select key from __tp_kv where key like ? escape '\\' order by key limit ?")
        .all(`${escaped}%`, req.limit) as { key: string }[];
      return { keys: rows.map((r) => r.key) };
    }
    case "info": {
      const page = db.prepare("pragma page_size").get() as { page_size: number };
      const count = db.prepare("pragma page_count").get() as { page_count: number };
      const version = db.prepare("pragma user_version").get() as { user_version: number };
      return {
        bytes: Number(page.page_size) * Number(count.page_count),
        version: Number(version.user_version),
      };
    }
    case "checkpoint":
      db.exec("pragma wal_checkpoint(truncate)");
      return {};
  }
}

/**
 * Copies the whole database to another file with SQLite's online backup, a few pages at a time, so writes in
 * between are fine and the copy is consistent. Each step reports `{ done, total }` pages (apps.md section 3b).
 */
async function backupTo(req: { id: number; path: string }): Promise<{ pages: number }> {
  const pages = await backup(db, req.path, {
    rate: 256,
    progress: ({ totalPages, remainingPages }) =>
      parentPort?.postMessage({
        id: req.id,
        progress: { done: totalPages - remainingPages, total: totalPages },
      }),
  });
  return { pages };
}

function failure(error: unknown) {
  mode = "host";
  const e = error as { message?: string; code?: string; errcode?: number };
  return { message: String(e.message ?? error), code: e.code ?? null, errcode: e.errcode ?? null };
}

parentPort?.on("message", (req: Request) => {
  if (req.op === "backup") {
    backupTo(req).then(
      (value) => parentPort?.postMessage({ id: req.id, ok: true, value }),
      (error) => parentPort?.postMessage({ id: req.id, ok: false, error: failure(error) }),
    );
    return;
  }
  try {
    parentPort?.postMessage({ id: req.id, ok: true, value: handle(req) });
  } catch (error) {
    parentPort?.postMessage({ id: req.id, ok: false, error: failure(error) });
  }
});

// The database is open and requests are heard: the host starts each statement's time limit from here.
parentPort?.postMessage({ ready: true });
