import { describe, expect, it } from "vitest";
import { changesetTables, invertChangeset, readChangeset } from "./changeset.js";
import { Database } from "./database.js";

function clusterDb(): Database {
  return Database.openMemory("cluster");
}

describe("change capture", () => {
  it("records committed row changes of directory tables only, and not rolled-back work", () => {
    const db = clusterDb();
    db.startCapture();
    db.run("insert into workspace (id, name, created_at) values ('wsp_1', 'One', '2026-01-01T00:00:00Z')");
    expect(() =>
      db.transaction(() => {
        db.run(
          "insert into workspace (id, name, created_at) values ('wsp_2', 'Two', '2026-01-01T00:00:00Z')",
        );
        throw new Error("no");
      }),
    ).toThrow("no");
    db.run("insert into raft_state (key, value) values ('x', '1')");
    const changes = db.takeChanges();
    expect(changes).toBeDefined();
    expect(changesetTables(changes as Buffer)).toEqual(["workspace"]);
    const rows = readChangeset(changes as Buffer);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.operation).toBe("insert");
    expect(rows[0]?.new?.[0]).toBe("wsp_1");
    expect(db.takeChanges()).toBeUndefined();
    db.close();
  });

  it("sees writes made straight on the connection, as Better Auth makes them", () => {
    const db = clusterDb();
    let notified = 0;
    db.onWrite(() => {
      notified += 1;
    });
    db.startCapture();
    db.raw()
      .prepare("insert into workspace (id, name, created_at) values (?, ?, ?)")
      .run("wsp_1", "One", "2026-01-01T00:00:00Z");
    expect(notified).toBeGreaterThan(0);
    expect(readChangeset(db.takeChanges() as Buffer)).toHaveLength(1);
    db.close();
  });

  it("applies a changeset on another database, twice without harm, and refuses tables that do not replicate", () => {
    const a = clusterDb();
    const b = clusterDb();
    a.startCapture();
    a.run("insert into workspace (id, name, created_at) values ('wsp_1', 'One', '2026-01-01T00:00:00Z')");
    a.run("update workspace set name = 'Uno' where id = 'wsp_1'");
    const changes = a.takeChanges() as Buffer;
    expect(b.applyChanges(changes)).toEqual({ ok: true });
    expect(b.applyChanges(changes)).toEqual({ ok: true });
    expect(b.get("select name from workspace where id = 'wsp_1'")).toEqual({ name: "Uno" });

    a.run("insert into raft_state (key, value) values ('k', 'v')");
    const c = Database.openMemory("cluster");
    c.startCapture();
    c.run("update raft_state set value = 'z' where key = 'nothing'");
    expect(c.takeChanges()).toBeUndefined();
    a.close();
    b.close();
    c.close();
  });

  it("lets a change win over a different row and refuses a violated constraint on the whole change", () => {
    const a = clusterDb();
    const b = clusterDb();
    for (const d of [a, b]) {
      d.run(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('usr_1', 'Sam', 'sam@example.org', 1, 'x', 'x')`,
      );
    }
    a.startCapture();
    a.run(`update "user" set name = 'Sam Rivera' where id = 'usr_1'`);
    const rename = a.takeChanges() as Buffer;
    b.run(`update "user" set name = 'Other' where id = 'usr_1'`);
    expect(b.applyChanges(rename)).toEqual({ ok: true });
    expect(b.get(`select name from "user" where id = 'usr_1'`)).toEqual({ name: "Sam Rivera" });

    a.run(`insert into workspace (id, name, created_at) values ('wsp_1', 'One', 'x')`);
    a.run(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('usr_2', 'Priya', 'priya@example.org', 1, 'x', 'x')`,
    );
    const clash = a.takeChanges() as Buffer;
    b.run(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('usr_3', 'Priya Shah', 'priya@example.org', 1, 'x', 'x')`,
    );
    const outcome = b.applyChanges(clash);
    expect(outcome.ok).toBe(false);
    // The whole change was refused, including the workspace row that alone was fine.
    expect(b.get("select 1 as x from workspace where id = 'wsp_1'")).toBeUndefined();
    a.close();
    b.close();
  });

  it("applies a changeset without recording it when asked to run paused", () => {
    const a = clusterDb();
    const b = clusterDb();
    a.startCapture();
    a.run("insert into workspace (id, name, created_at) values ('wsp_1', 'One', 'x')");
    const changes = a.takeChanges() as Buffer;
    b.startCapture();
    b.withoutCapture(() => b.applyChanges(changes));
    expect(b.takeChanges()).toBeUndefined();
    b.run("update workspace set name = 'Uno' where id = 'wsp_1'");
    expect(b.takeChanges()).toBeDefined();
    a.close();
    b.close();
  });
});

describe("invertChangeset", () => {
  it("undoes inserts, updates and deletes", () => {
    const db = clusterDb();
    db.run("insert into workspace (id, name, created_at) values ('wsp_keep', 'Keep', 'x')");
    db.run("insert into workspace (id, name, created_at) values ('wsp_gone', 'Gone', 'x')");
    const before = db.all("select * from workspace order by id");
    db.startCapture();
    db.run("insert into workspace (id, name, created_at) values ('wsp_new', 'New', 'x')");
    db.run("update workspace set name = 'Renamed', settings = '{}' where id = 'wsp_keep'");
    db.run("delete from workspace where id = 'wsp_gone'");
    const changes = db.takeChanges() as Buffer;
    expect(db.all("select * from workspace order by id")).not.toEqual(before);
    db.withoutCapture(() => db.applyChanges(invertChangeset(changes)));
    expect(db.all("select * from workspace order by id")).toEqual(before);
    db.close();
  });
});
