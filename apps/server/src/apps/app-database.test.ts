import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppDatabase, hasSecondStatement } from "./app-database.js";

let dir: string;
let db: AppDatabase;
let changes: string[][];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-appdb-"));
  changes = [];
  db = new AppDatabase({ path: join(dir, "app.sqlite"), onChange: (t) => changes.push(t) });
});
afterEach(async () => {
  await db.close();
  // A worker stopped mid-statement can hold its file a moment longer on Windows. The retries are spelled out
  // because rm's own maxRetries hangs for minutes on Windows while a file is still held.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt < 20) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      // The worker stopped mid-statement keeps its file locked on Windows; the system's temp folder takes it later.
      if (process.platform !== "win32") throw error;
      break;
    }
  }
});

async function denied(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code: "forbidden" });
}

describe("the authorizer", () => {
  it("denies ATTACH and creates no file", async () => {
    const evil = join(dir, "evil.db");
    await denied(db.exec(`attach database '${evil}' as e`));
    expect(existsSync(evil)).toBe(false);
  });

  it("denies VACUUM INTO", async () => {
    await db.exec("create table t (a)");
    const evil = join(dir, "evil2.db");
    await expect(db.exec(`vacuum into '${evil}'`)).rejects.toBeDefined();
    expect(existsSync(evil)).toBe(false);
  });

  it("denies load_extension", async () => {
    await denied(db.query("select load_extension('x')"));
  });

  it("denies PRAGMAs outside the allow-list and lets table_info through", async () => {
    await denied(db.exec("pragma journal_mode = delete"));
    await denied(db.exec("pragma writable_schema = on"));
    await denied(db.exec("pragma user_version = 9"));
    await denied(db.exec("pragma max_page_count = 100000000"));
    await db.exec("create table notes (id integer primary key, text text)");
    const info = await db.query("pragma table_info(notes)");
    expect(info.rows.map((r) => r.name)).toEqual(["id", "text"]);
  });

  it("denies transactions, so none stays open between calls", async () => {
    await denied(db.exec("begin"));
    await denied(db.exec("savepoint s"));
  });

  it("keeps the host's key/value table out of app SQL writes, but readable", async () => {
    await db.kvSet("a", 1);
    await denied(db.exec("delete from __tp_kv"));
    await denied(db.exec("drop table __tp_kv"));
    const r = await db.query("select key from __tp_kv");
    expect(r.rows).toEqual([{ key: "a" }]);
  });

  it("makes db.query read-only", async () => {
    await db.exec("create table t (a)");
    await denied(db.query("insert into t values (1)"));
    await denied(db.query("create table u (a)"));
    expect((await db.query("select count(*) as n from t")).rows).toEqual([{ n: 0 }]);
  });

  it("allows only fts5 virtual tables", async () => {
    await db.exec("create virtual table docs using fts5(body)");
    await denied(db.exec("create virtual table x using rtree(id, a, b)"));
  });
});

describe("writes", () => {
  it("binds parameters, reports changes and which tables changed", async () => {
    await db.exec("create table notes (id integer primary key, text text, done integer)");
    const r = await db.exec("insert into notes (text, done) values (?, ?)", ["Buy tea", true]);
    expect(r).toEqual({ changes: 1, lastInsertRowid: 1 });
    await db.exec("update notes set text = :t where id = :id", { t: "Buy oat milk", id: 1 });
    expect((await db.query("select text, done from notes")).rows).toEqual([
      { text: "Buy oat milk", done: 1 },
    ]);
    expect(changes).toEqual([["notes"], ["notes"], ["notes"]]);
  });

  it("runs a batch all or nothing", async () => {
    await db.exec("create table t (a integer primary key)");
    await expect(
      db.batch([{ sql: "insert into t values (1)" }, { sql: "insert into t values (1)" }]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await db.query("select count(*) as n from t")).rows).toEqual([{ n: 0 }]);
    await db.batch([{ sql: "insert into t values (1)" }, { sql: "insert into t values (2)" }]);
    expect((await db.query("select count(*) as n from t")).rows).toEqual([{ n: 2 }]);
  });

  it("refuses a second statement instead of running only the first", async () => {
    await db.exec("create table t (a)");
    await expect(db.exec("insert into t values (1); drop table t")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(db.query("select 1; select 2")).rejects.toMatchObject({ code: "invalid_input" });
    expect((await db.query("select count(*) as n from t")).rows).toEqual([{ n: 0 }]);
  });

  it("caps result rows", async () => {
    await db.exec("create table t (a)");
    await db.exec(
      "with recursive n(i) as (select 1 union all select i + 1 from n where i < 12000) insert into t select i from n",
    );
    const r = await db.query("select a from t");
    expect(r.rows).toHaveLength(10_000);
    expect(r.truncated).toBe(true);
  });

  it("rejects an over-long statement before it reaches the worker", async () => {
    await expect(db.query(`select '${"x".repeat(101 * 1024)}'`)).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("limits", () => {
  it("stops a statement that runs too long and recovers", async () => {
    const slow = new AppDatabase({ path: join(dir, "slow.sqlite"), statementTimeoutMs: 300 });
    await expect(
      slow.query("with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n"),
    ).rejects.toThrow(/took longer than/);
    expect((await slow.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    await slow.close();
  });

  it("starts a statement's time limit only once the worker has opened the database", async () => {
    // A worker that takes 600 ms to start, as a cold start can on a slow or busy machine, against a 300 ms limit.
    const late = join(dir, "late-worker.mjs");
    writeFileSync(
      late,
      `const until = Date.now() + 600; while (Date.now() < until) {}\nawait import(${JSON.stringify(new URL("./db-worker.ts", import.meta.url).href)});\n`,
    );
    const cold = new AppDatabase({
      path: join(dir, "cold.sqlite"),
      statementTimeoutMs: 300,
      workerUrl: new URL(`file://${late}`),
    });
    expect((await cold.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    await cold.close();
  });

  it("enforces the size quota", async () => {
    const small = new AppDatabase({ path: join(dir, "small.sqlite"), quotaBytes: 64 * 1024 });
    await small.exec("create table t (a)");
    await expect(
      small.exec(
        "with recursive n(i) as (select 1 union all select i + 1 from n where i < 5000) insert into t select randomblob(100) from n",
      ),
    ).rejects.toMatchObject({ code: "quota_exceeded" });
    await small.close();
  });
});

describe("migrations", () => {
  it("applies new numbered files in order and tracks user_version", async () => {
    const files = [
      { version: 2, name: "002_tags.sql", sql: "alter table notes add column tag text;" },
      { version: 1, name: "001_init.sql", sql: "create table notes (id integer primary key, text text);" },
    ];
    expect(await db.migrate(files)).toEqual({ version: 2, applied: 2 });
    expect(await db.migrate(files)).toEqual({ version: 2, applied: 0 });
    expect((await db.query("pragma table_info(notes)")).rows.map((r) => r.name)).toEqual([
      "id",
      "text",
      "tag",
    ]);
  });

  it("rolls everything back when one migration fails", async () => {
    await db.migrate([{ version: 1, name: "001_init.sql", sql: "create table a (x);" }]);
    await expect(
      db.migrate([
        { version: 2, name: "002_ok.sql", sql: "create table b (x);" },
        { version: 3, name: "003_bad.sql", sql: "create table b (x);" },
      ]),
    ).rejects.toThrow(/rolled back/);
    expect((await db.info()).version).toBe(1);
    expect((await db.query("select name from sqlite_master where name = 'b'")).rows).toEqual([]);
    expect(existsSync(`${db.path}.before-migration`)).toBe(true);
  });

  it("refuses migration SQL that tries ATTACH", async () => {
    await expect(
      db.migrate([{ version: 1, name: "001_evil.sql", sql: `attach database '${join(dir, "x.db")}' as x;` }]),
    ).rejects.toThrow(/rolled back/);
    expect(existsSync(join(dir, "x.db"))).toBe(false);
  });
});

describe("key/value storage", () => {
  it("round-trips, versions, lists by prefix and deletes", async () => {
    expect(await db.kvGet("a")).toEqual({ found: false, version: null });
    expect(await db.kvSet("settings/theme", { dark: true })).toBe(1);
    expect(await db.kvSet("settings/theme", { dark: false })).toBe(2);
    await db.kvSet("settings/lang", "en");
    await db.kvSet("other", 1);
    expect(await db.kvGet("settings/theme")).toEqual({ found: true, value: { dark: false }, version: 2 });
    expect(await db.kvList("settings/", 10)).toEqual(["settings/lang", "settings/theme"]);
    expect(await db.kvDelete("other")).toBe(true);
    expect(await db.kvDelete("other")).toBe(false);
  });

  it("refuses a value over 64 KiB", async () => {
    await expect(db.kvSet("big", "x".repeat(70 * 1024))).rejects.toMatchObject({ code: "quota_exceeded" });
  });

  it("is removed with the database on uninstall", async () => {
    await db.kvSet("a", 1);
    writeFileSync(`${db.path}.before-migration`, "x");
    await db.close({ remove: true });
    expect(existsSync(db.path)).toBe(false);
    expect(existsSync(`${db.path}.before-migration`)).toBe(false);
  });
});

describe("hasSecondStatement", () => {
  it("accepts one statement, with or without a trailing semicolon, comments and quoted semicolons", () => {
    expect(hasSecondStatement("select 1")).toBe(false);
    expect(hasSecondStatement("select 1; -- done\n")).toBe(false);
    expect(hasSecondStatement("insert into t values ('a;b', \"c;d\")")).toBe(false);
    expect(hasSecondStatement("select 1; /* nothing */ ")).toBe(false);
  });
  it("refuses a second statement", () => {
    expect(hasSecondStatement("select 1; select 2")).toBe(true);
    expect(hasSecondStatement("delete from t; drop table t;")).toBe(true);
  });
});
