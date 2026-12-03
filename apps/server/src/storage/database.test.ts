import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Database, readJson, writeJson } from "./database.js";

const dirs: string[] = [];
const open: Database[] = [];

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "tp-storage-"));
  dirs.push(dir);
  return join(dir, "test.db");
}

function track(db: Database): Database {
  open.push(db);
  return db;
}

afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("database pragmas", () => {
  it("turns on WAL, foreign keys and a 5 second busy timeout", () => {
    const db = track(Database.open(tempPath(), { kind: "cluster" }));
    expect(db.get<{ journal_mode: string }>("pragma journal_mode")?.journal_mode).toBe("wal");
    expect(db.get<{ foreign_keys: number }>("pragma foreign_keys")?.foreign_keys).toBe(1);
    expect(db.get<{ timeout: number }>("pragma busy_timeout")?.timeout).toBe(5000);
  });

  it("enforces foreign keys", () => {
    const db = track(Database.openMemory("cluster"));
    expect(() =>
      db.run("insert into space_members (space_id, user_id, role, added_at) values (?, ?, ?, ?)", [
        "spc_none",
        "usr_none",
        "member",
        "2026-01-01T00:00:00Z",
      ]),
    ).toThrow(/FOREIGN KEY/);
  });

  it("does not leave SQL extension loading enabled on a space database", () => {
    const db = track(Database.openMemory("space"));
    expect(() => db.get("select load_extension('nothing')")).toThrow();
  });
});

describe("queries", () => {
  it("accepts positional and named parameters and returns plain rows", () => {
    const db = track(Database.openMemory("cluster"));
    db.run("insert into workspace (id, name, created_at) values (?, ?, ?)", [
      "wsp_1",
      "Harbor",
      "2026-01-01T00:00:00Z",
    ]);
    expect(db.get("select id, name from workspace where id = ?", ["wsp_1"])).toEqual({
      id: "wsp_1",
      name: "Harbor",
    });
    expect(db.get<{ name: string }>("select name from workspace where id = :id", { id: "wsp_1" })?.name).toBe(
      "Harbor",
    );
    expect(db.all("select id from workspace")).toEqual([{ id: "wsp_1" }]);
    expect(db.get("select id from workspace where id = ?", ["nope"])).toBeUndefined();
    expect(db.run("delete from workspace").changes).toBe(1);
  });
});

describe("transactions", () => {
  function counter(): Database {
    const db = track(Database.openMemory("space"));
    db.exec("create table t (n integer)");
    return db;
  }
  const count = (db: Database) => db.get<{ c: number }>("select count(*) as c from t")?.c;

  it("commits on success and returns the value", () => {
    const db = counter();
    expect(db.transaction(() => db.run("insert into t values (1)").changes)).toBe(1);
    expect(count(db)).toBe(1);
  });

  it("rolls back when the function throws", () => {
    const db = counter();
    expect(() =>
      db.transaction(() => {
        db.run("insert into t values (1)");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(count(db)).toBe(0);
    db.transaction(() => db.run("insert into t values (2)"));
    expect(count(db)).toBe(1);
  });

  it("undoes only the inner work when a nested transaction throws and is caught", () => {
    const db = counter();
    db.transaction(() => {
      db.run("insert into t values (1)");
      expect(() =>
        db.transaction(() => {
          db.run("insert into t values (2)");
          throw new Error("inner");
        }),
      ).toThrow("inner");
      db.transaction(() => db.run("insert into t values (3)"));
    });
    expect(db.all<{ n: number }>("select n from t order by n").map((r) => r.n)).toEqual([1, 3]);
  });

  it("rolls everything back when the outer transaction throws after a nested commit", () => {
    const db = counter();
    expect(() =>
      db.transaction(() => {
        db.transaction(() => db.run("insert into t values (1)"));
        throw new Error("outer");
      }),
    ).toThrow("outer");
    expect(count(db)).toBe(0);
  });

  it("refuses an async function", () => {
    const db = counter();
    expect(() => db.transaction((async () => 1) as unknown as () => number)).toThrow(/synchronous/);
    expect(count(db)).toBe(0);
  });
});

describe("json columns", () => {
  const schema = z.object({ vcpus: z.number().int(), memory_mib: z.number().int() });

  it("round-trips a valid value", () => {
    const text = writeJson(schema, { vcpus: 2, memory_mib: 2048 }, "spaces.resources");
    expect(readJson(schema, text, "spaces.resources")).toEqual({ vcpus: 2, memory_mib: 2048 });
  });

  it("names the column when a value is invalid", () => {
    expect(() => writeJson(schema, { vcpus: "two" } as never, "spaces.resources")).toThrow(
      /spaces\.resources/,
    );
    expect(() => readJson(schema, "{", "spaces.resources")).toThrow(/not valid JSON/);
    expect(() => readJson(schema, '{"vcpus":1}', "spaces.resources")).toThrow(/does not match/);
  });
});

describe("settled directory observers", () => {
  it("coalesces writes and replication, reads silently, and allows unsubscription", async () => {
    const source = track(Database.open(tempPath(), { kind: "cluster" }));
    const replica = track(Database.open(tempPath(), { kind: "cluster" }));
    for (const db of [source, replica])
      db.exec("create table appearance (id text primary key, colour text not null)");
    source.startCapture();
    const seen: string[] = [];
    const stop = replica.observe(() => {
      seen.push(replica.get<{ colour: string }>("select colour from appearance")?.colour ?? "none");
    });
    source.run("insert into appearance values ('org', 'ocean')");
    const changes = source.takeChanges();
    expect(changes).toBeDefined();
    expect(replica.applyChanges(changes as Uint8Array)).toEqual({ ok: true });
    await Promise.resolve();
    expect(seen).toEqual(["ocean"]);
    replica.transaction(() => {
      replica.run("update appearance set colour = 'forest'");
      replica.run("update appearance set colour = 'berry'");
    });
    await Promise.resolve();
    expect(seen).toEqual(["ocean", "berry"]);
    await Promise.resolve();
    expect(seen).toHaveLength(2);
    stop();
    replica.run("update appearance set colour = 'default'");
    await Promise.resolve();
    expect(seen).toHaveLength(2);
  });
});
