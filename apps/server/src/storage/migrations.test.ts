import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionStore } from "../integrations/store.js";
import { SecretStore } from "../secrets/store.js";
import { Database } from "./database.js";
import { loadMigrationFiles } from "./migrations.js";

const REAL_MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));

const dirs: string[] = [];
const open: Database[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "tp-migrate-"));
  dirs.push(dir);
  return dir;
}

function migrationsRoot(files: Record<string, string>): string {
  const root = scratch();
  mkdirSync(join(root, "cluster"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(root, "cluster", name), sql);
  return root;
}

afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const versions = (db: Database) =>
  db.all<{ version: number }>("select version from schema_migrations order by version").map((r) => r.version);

it("upgrades existing knowledge data without resetting agent, history or pending maintenance", () => {
  const root = scratch();
  cpSync(REAL_MIGRATIONS, root, { recursive: true });
  const dir = join(root, "space");
  for (const file of readdirSync(dir)) if (Number(file.slice(0, 4)) >= 33) rmSync(join(dir, file));
  const path = join(scratch(), "existing.db");
  const before = Database.open(path, { kind: "space", migrationsRoot: root });
  try {
    const choices = { harness: "codex", model: null, personId: "usr_example" };
    before.run("insert into space_settings values ('background_agent', ?)", [JSON.stringify(choices)]);
    before.run(
      "insert into jobs (id, harness, owner_id, created_by, status, created_at, updated_at) values ('job_existing', 'pi', 'usr_example', '{}', 'done', '2026-11-01', '2026-11-01')",
    );
    before.run(
      "insert into memory_maintenance (job_id, seq, created_at, next_attempt_at, status, prompt, reply) values ('job_existing', 1, 10, 10, 'done', 'Past prompt', 'Past reply'), ('job_existing', 2, 20, 20, 'pending', null, null)",
    );
    before.run(
      "insert into memory_revisions (name, content_hash, saved_at, content) values ('checklist', 'hash-example', '2026-11-01', 'Existing memory')",
    );
  } finally {
    before.close();
  }
  const after = Database.open(path, { kind: "space" });
  open.push(after);
  expect(versions(after)).toContain(33);
  expect(after.get("select value from space_settings where key = 'background_agent'")).toMatchObject({
    value: '{"harness":"codex","model":null,"personId":"usr_example"}',
  });
  expect(after.all("select status, prompt, reply from memory_maintenance order by seq")).toMatchObject([
    { status: "done", prompt: "Past prompt", reply: "Past reply" },
    { status: "pending", prompt: null, reply: null },
  ]);
  expect(after.get("select content from memory_revisions where name = 'checklist'")).toMatchObject({
    content: "Existing memory",
  });
});

it("releases budget-deferred reviews without disturbing other retries", () => {
  const root = scratch();
  cpSync(REAL_MIGRATIONS, root, { recursive: true });
  // Stop before 0034, the migration under test, and everything after it.
  for (const f of readdirSync(join(root, "space")).filter((f) => f >= "0034")) rmSync(join(root, "space", f));
  const path = join(scratch(), "budget.db");
  const before = Database.open(path, { kind: "space", migrationsRoot: root });
  try {
    before.run("insert into space_settings values ('memory.daily_budget', '20000')");
    before.run(
      "insert into memory_maintenance (seq, created_at, next_attempt_at, reason) values (1, 10, 999, 'budget'), (2, 10, 500, 'candidate')",
    );
  } finally {
    before.close();
  }
  const after = Database.open(path, { kind: "space" });
  open.push(after);
  expect(after.all("select next_attempt_at, reason from memory_maintenance order by seq")).toEqual([
    { next_attempt_at: 0, reason: "candidate" },
    { next_attempt_at: 500, reason: "candidate" },
  ]);
  expect(after.get("select value from space_settings where key = 'memory.daily_budget'")).toBeUndefined();
});

describe("the GitHub accounts table", () => {
  const columns = (db: Database) =>
    db.all<{ name: string }>("pragma table_info(github_accounts)").map((c) => c.name);

  it("loses the stale method column a database made from 0013's first draft has, keeping its rows", () => {
    // That draft's github_accounts, then the real migrations from 0015 on.
    const root = scratch();
    cpSync(REAL_MIGRATIONS, root, { recursive: true });
    const dir = join(root, "cluster");
    const later = readdirSync(dir).filter((f) => Number(f.slice(0, 4)) >= 15);
    const held = scratch();
    for (const f of later) cpSync(join(dir, f), join(held, f));
    for (const f of later) rmSync(join(dir, f));
    writeFileSync(
      join(dir, "0013_github_accounts.sql"),
      `create table github_accounts (
        person_id text not null primary key references people (user_id) on delete cascade,
        secret_id text not null, github_id integer not null, login text not null, name text,
        method text not null check (method in ('device', 'token')), signed_in_at text not null);`,
    );
    const path = join(scratch(), "x.db");
    const old = Database.open(path, { kind: "cluster", migrationsRoot: root });
    expect(columns(old)).toContain("method");
    const now = "2026-10-31T12:00:00Z";
    old.run(
      'insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, ?, ?)',
      ["usr_sam", "Sam Rivera", "sam@example.test", now, now],
    );
    old.run(
      "insert into people (user_id, role, short_id, created_at) values ('usr_sam', 'member', 'sam', ?)",
      [now],
    );
    old.run(
      "insert into github_accounts (person_id, secret_id, github_id, login, name, method, signed_in_at) values ('usr_sam', 'sec_1', 7, 'samrivera', 'Sam Rivera', 'token', '2026-10-31T12:00:00Z')",
    );
    old.close();

    for (const f of later) cpSync(join(held, f), join(dir, f));
    const fixed = Database.open(path, { kind: "cluster", migrationsRoot: root });
    open.push(fixed);
    expect(columns(fixed)).not.toContain("method");
    expect(fixed.get("select login, secret_id from github_accounts where person_id = 'usr_sam'")).toEqual({
      login: "samrivera",
      secret_id: "sec_1",
    });
  });

  it("is the same on a new database", () => {
    const db = Database.openMemory("cluster");
    open.push(db);
    expect(columns(db)).toEqual([
      "person_id",
      "secret_id",
      "github_id",
      "login",
      "name",
      "signed_in_at",
      "scopes",
      "expires_at",
      "metadata",
    ]);
  });
});

describe("shared linked spaces", () => {
  it("promotes existing personal links and their keys without changing credentials or other integrations", () => {
    const root = scratch();
    cpSync(REAL_MIGRATIONS, root, { recursive: true });
    for (const file of readdirSync(join(root, "space"))) {
      if (Number(file.slice(0, 4)) >= 25) rmSync(join(root, "space", file));
    }
    const path = join(scratch(), "links.db");
    const key = Buffer.alloc(32, 7);
    const old = Database.open(path, { kind: "space", migrationsRoot: root });
    const connections = new ConnectionStore(old);
    const link = connections.insert({
      target: "turnpanel_space",
      route: "space",
      kind: "remote_mcp",
      owner: "usr_sam",
      settings: { name: "notes", spaceId: "spc_notes", keyId: "key_link" },
      createdBy: "usr_sam",
    });
    const personal = connections.insert({
      target: "custom",
      route: "remote",
      kind: "remote_mcp",
      owner: "usr_sam",
      settings: { name: "mail", url: "https://mail.example.org/mcp" },
      createdBy: "usr_sam",
    });
    // Plain SQL: the store writes columns added after this schema version.
    old.run("update integrations set state = 'connected' where id = ?", [link.id]);
    const secrets = new SecretStore("spc_source", old, key);
    const credential = secrets.put({
      name: `integration.${link.id}.key`,
      scope: "person",
      userId: "usr_sam",
      binding: { mode: "broker" },
      value: "fictional-link-key",
      by: "usr_sam",
    }).row;
    secrets.put({
      name: `integration.${personal.id}.key`,
      scope: "person",
      userId: "usr_sam",
      binding: { mode: "broker" },
      value: "fictional-mail-key",
      by: "usr_sam",
    });
    const encrypted = old.get("select ciphertext, nonce from secrets where id = ?", [credential.id]);
    old.close();
    const upgraded = Database.open(path, { kind: "space" });
    open.push(upgraded);
    expect(new ConnectionStore(upgraded).get(link.id)).toMatchObject({
      owner: "space",
      state: "connected",
      createdBy: "usr_sam",
      settings: { keyId: "key_link" },
    });
    const upgradedSecrets = new SecretStore("spc_source", upgraded, key);
    expect(upgradedSecrets.get(credential.id)).toMatchObject({ scope: "space", userId: null });
    expect(upgradedSecrets.reveal(credential.id)).toBe("fictional-link-key");
    expect(upgraded.get("select ciphertext, nonce from secrets where id = ?", [credential.id])).toEqual(
      encrypted,
    );
    expect(new ConnectionStore(upgraded).get(personal.id)?.owner).toBe("usr_sam");
    expect(upgradedSecrets.list().find((s) => s.name === `integration.${personal.id}.key`)).toMatchObject({
      scope: "person",
      userId: "usr_sam",
    });
  });
});

describe("migrations", () => {
  it("applies once and is idempotent on reopen", () => {
    const root = migrationsRoot({
      "0001_one.sql": "create table a (id integer primary key);",
      "0002_two.sql": "create table b (id integer primary key);",
    });
    const path = join(scratch(), "x.db");
    const first = Database.open(path, { kind: "cluster", migrationsRoot: root });
    expect(versions(first)).toEqual([1, 2]);
    const appliedAt = first.get<{ applied_at: string }>(
      "select applied_at from schema_migrations where version = 1",
    )?.applied_at;
    first.close();

    const second = Database.open(path, { kind: "cluster", migrationsRoot: root });
    open.push(second);
    expect(versions(second)).toEqual([1, 2]);
    expect(
      second.get<{ applied_at: string }>("select applied_at from schema_migrations where version = 1")
        ?.applied_at,
    ).toBe(appliedAt);
  });

  it("applies only the new files when more are added later", () => {
    const root = migrationsRoot({ "0001_one.sql": "create table a (id integer primary key);" });
    const path = join(scratch(), "x.db");
    Database.open(path, { kind: "cluster", migrationsRoot: root }).close();
    writeFileSync(join(root, "cluster", "0002_two.sql"), "create table b (id integer primary key);");
    const db = Database.open(path, { kind: "cluster", migrationsRoot: root });
    open.push(db);
    expect(versions(db)).toEqual([1, 2]);
  });

  it("refuses a database written by a newer TurnPanel", () => {
    const newer = migrationsRoot({
      "0001_one.sql": "create table a (id integer primary key);",
      "0002_two.sql": "create table b (id integer primary key);",
    });
    const older = migrationsRoot({ "0001_one.sql": "create table a (id integer primary key);" });
    const path = join(scratch(), "x.db");
    Database.open(path, { kind: "cluster", migrationsRoot: newer }).close();
    expect(() => Database.open(path, { kind: "cluster", migrationsRoot: older })).toThrow(/Update TurnPanel/);
  });

  it("rolls back a failing migration and records nothing from it", () => {
    const root = migrationsRoot({
      "0001_one.sql": "create table a (id integer primary key);",
      "0002_bad.sql": "create table b (id integer primary key); insert into missing values (1);",
    });
    const path = join(scratch(), "x.db");
    expect(() => Database.open(path, { kind: "cluster", migrationsRoot: root })).toThrow(/missing/);
    const reopened = Database.open(path, {
      kind: "cluster",
      migrationsRoot: migrationsRoot({ "0001_one.sql": "select 1;" }),
    });
    open.push(reopened);
    expect(versions(reopened)).toEqual([1]);
    expect(reopened.get("select name from sqlite_master where name = 'a'")).toBeUndefined();
  });

  it("rejects gaps in the numbering", () => {
    const root = migrationsRoot({ "0001_one.sql": "select 1;", "0003_three.sql": "select 1;" });
    expect(() => loadMigrationFiles("cluster", root)).toThrow(/without gaps/);
  });

  it("rebuilds a table other tables point at with foreign keys off, keeping the rows that point at it", () => {
    const base = {
      "0001_one.sql":
        "create table p (id text primary key, kind text check (kind in ('a'))); create table c (pid text references p (id) on delete cascade);",
    };
    const path = join(scratch(), "x.db");
    const first = Database.open(path, { kind: "cluster", migrationsRoot: migrationsRoot(base) });
    first.run("insert into p values ('x', 'a')");
    first.run("insert into c values ('x')");
    first.close();
    const root = migrationsRoot({
      ...base,
      "0002_widen.sql":
        "-- foreign_keys: off\ncreate table p_new (id text primary key, kind text check (kind in ('a', 'b'))); insert into p_new select * from p; drop table p; alter table p_new rename to p;",
    });
    const db = Database.open(path, { kind: "cluster", migrationsRoot: root });
    open.push(db);
    expect(db.all("select pid from c")).toEqual([{ pid: "x" }]);
    db.run("insert into p values ('y', 'b')");
    // Foreign keys are on again afterwards.
    expect(() => db.run("insert into c values ('nobody')")).toThrow(/FOREIGN KEY/);
  });

  it("refuses a foreign-keys-off migration that leaves rows pointing at nothing", () => {
    const root = migrationsRoot({
      "0001_one.sql": "create table p (id text primary key); create table c (pid text references p (id));",
      "0002_orphan.sql": "-- foreign_keys: off\ninsert into c values ('nobody');",
    });
    expect(() => Database.open(join(scratch(), "x.db"), { kind: "cluster", migrationsRoot: root })).toThrow(
      /pointing at nothing/,
    );
  });

  it("lets the directory hold local spaces and keeps members of spaces made before they existed", () => {
    // The cluster migrations up to 0006, then the real 0007 on top of a space with a member.
    const before = scratch();
    mkdirSync(join(before, "cluster"));
    for (const f of readdirSync(join(REAL_MIGRATIONS, "cluster")).filter((f) => f < "0007"))
      cpSync(join(REAL_MIGRATIONS, "cluster", f), join(before, "cluster", f));
    const path = join(scratch(), "x.db");
    const old = Database.open(path, { kind: "cluster", migrationsRoot: before });
    old.run(
      "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values ('node_a', 'a', 'k', 'f', 'linux', 'x64', '2026-01-01T00:00:00Z')",
    );
    old.run(
      `insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values ('usr_a', 'Ana Lima', 'ana@example.org', 1, '2026-01-01', '2026-01-01')`,
    );
    old.run(
      "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_a', 'Field notes', 'regular', 'node_a', '2026-01-01T00:00:00Z')",
    );
    old.run(
      "insert into space_members (space_id, user_id, role, added_at) values ('spc_a', 'usr_a', 'admin', '2026-01-01T00:00:00Z')",
    );
    expect(() =>
      old.run(
        "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_b', 'Lab', 'local', 'node_a', '2026-01-01T00:00:00Z')",
      ),
    ).toThrow(/CHECK/);
    old.close();

    const db = Database.open(path, { kind: "cluster" });
    open.push(db);
    db.run(
      "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_b', 'Lab', 'local', 'node_a', '2026-01-01T00:00:00Z')",
    );
    expect(db.all("select space_id from space_members")).toEqual([{ space_id: "spc_a" }]);
    expect(() =>
      db.run(
        "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_c', 'X', 'other', 'node_a', '2026-01-01T00:00:00Z')",
      ),
    ).toThrow(/CHECK/);
    // Deleting a space still takes its memberships with it.
    db.run("delete from spaces where id = 'spc_a'");
    expect(db.all("select space_id from space_members")).toEqual([]);
  });

  it("adds Director spaces, one per person, and keeps every space, its sandbox and its members", () => {
    // The cluster migrations up to 0033, then the real 0034 on top of a container space with a member.
    const before = scratch();
    mkdirSync(join(before, "cluster"));
    for (const f of readdirSync(join(REAL_MIGRATIONS, "cluster")).filter((f) => f < "0034"))
      cpSync(join(REAL_MIGRATIONS, "cluster", f), join(before, "cluster", f));
    const path = join(scratch(), "x.db");
    const old = Database.open(path, { kind: "cluster", migrationsRoot: before });
    old.run(
      "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values ('node_a', 'a', 'k', 'f', 'linux', 'x64', '2026-01-01T00:00:00Z')",
    );
    old.run(
      `insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values ('usr_a', 'Ana Lima', 'ana@example.org', 1, '2026-01-01', '2026-01-01')`,
    );
    old.run(
      "insert into spaces (id, name, kind, sandbox, home_node_id, created_at) values ('spc_a', 'Field notes', 'regular', 'container', 'node_a', '2026-01-01T00:00:00Z')",
    );
    old.run(
      "insert into space_members (space_id, user_id, role, added_at) values ('spc_a', 'usr_a', 'admin', '2026-01-01T00:00:00Z')",
    );
    old.close();

    const db = Database.open(path, { kind: "cluster" });
    open.push(db);
    expect(db.all("select id, sandbox, owner_person_id, created_via from spaces")).toEqual([
      { id: "spc_a", sandbox: "container", owner_person_id: null, created_via: null },
    ]);
    expect(db.all("select space_id from space_members")).toEqual([{ space_id: "spc_a" }]);
    const director = (id: string) =>
      db.run(
        `insert into spaces (id, name, kind, home_node_id, created_at, owner_person_id) values ('${id}', 'Director', 'director', 'node_a', '2026-01-01T00:00:00Z', 'usr_a')`,
      );
    director("spc_d");
    expect(() => director("spc_e")).toThrow(/UNIQUE/);
    db.run(
      "insert into director_settings (person_id, space_id, created_at, updated_at) values ('usr_a', 'spc_d', '2026-01-01', '2026-01-01')",
    );
    expect(
      db.get("select harness, heartbeat_minutes, answer_after_minutes, enabled from director_settings"),
    ).toEqual({ harness: "pi", heartbeat_minutes: 60, answer_after_minutes: 10, enabled: 0 });
  });

  it("renames the importer's turnpanel identities to turnpanel-v1 and keeps one real link per person", () => {
    // The cluster migrations up to 0008, with identities as the v1 importer wrote them, then the real 0009.
    const before = scratch();
    mkdirSync(join(before, "cluster"));
    for (const f of readdirSync(join(REAL_MIGRATIONS, "cluster")).filter((f) => f < "0009"))
      cpSync(join(REAL_MIGRATIONS, "cluster", f), join(before, "cluster", f));
    const path = join(scratch(), "x.db");
    const old = Database.open(path, { kind: "cluster", migrationsRoot: before });
    for (const id of ["usr_a", "usr_b"])
      old.run(
        `insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, '2026-01-01', '2026-01-01')`,
        [id, id, `${id}@example.org`],
      );
    old.run("insert into identities (user_id, provider, subject) values ('usr_a', 'local', 'usr_a')");
    old.run(
      "insert into identities (user_id, provider, subject) values ('usr_a', 'turnpanel', 'acct_ana01')",
    );
    old.run("insert into identities (user_id, provider, subject) values ('usr_b', 'turnpanel', 'acct_bo02')");
    old.close();

    const db = Database.open(path, { kind: "cluster" });
    open.push(db);
    expect(
      db.all(
        "select user_id, provider, subject, label, linked_at from identities order by user_id, provider",
      ),
    ).toEqual([
      { user_id: "usr_a", provider: "local", subject: "usr_a", label: null, linked_at: null },
      { user_id: "usr_a", provider: "turnpanel-v1", subject: "acct_ana01", label: null, linked_at: null },
      { user_id: "usr_b", provider: "turnpanel-v1", subject: "acct_bo02", label: null, linked_at: null },
    ]);
    // `turnpanel` is free for real links: one per person, and one account for one person.
    db.run("insert into identities (user_id, provider, subject) values ('usr_a', 'turnpanel', 'tpu_1')");
    expect(() =>
      db.run("insert into identities (user_id, provider, subject) values ('usr_a', 'turnpanel', 'tpu_2')"),
    ).toThrow(/UNIQUE/);
    expect(() =>
      db.run("insert into identities (user_id, provider, subject) values ('usr_b', 'turnpanel', 'tpu_1')"),
    ).toThrow(/UNIQUE/);
  });
});

describe("notification kinds (0031)", () => {
  it("gives old notifications a kind and priority, and turns choices made per group into rules per kind", () => {
    const root = scratch();
    cpSync(REAL_MIGRATIONS, root, { recursive: true });
    const dir = join(root, "cluster");
    const later = readdirSync(dir).filter((f) => Number(f.slice(0, 4)) >= 31);
    const held = scratch();
    for (const f of later) cpSync(join(dir, f), join(held, f));
    for (const f of later) rmSync(join(dir, f));
    const path = join(scratch(), "x.db");
    const old = Database.open(path, { kind: "cluster", migrationsRoot: root });
    const now = "2026-11-01T12:00:00Z";
    old.run(
      'insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, ?, ?)',
      ["usr_priya", "Priya Shah", "priya@example.test", now, now],
    );
    old.run(
      "insert into notifications (id, user_id, type, title, created_at) values ('ntf_1', 'usr_priya', 'automation_failed', 'Weekly report failed', ?)",
      [now],
    );
    old.run(
      "insert into notification_preferences (user_id, type, push, app, email) values ('usr_priya', 'automation_failed', 0, 1, 1)",
    );
    old.run(
      'insert into notification_preferences (user_id, type, quiet_hours) values (\'usr_priya\', \'*\', \'{"start":"21:00","end":"07:00","timeZone":"UTC"}\')',
    );
    old.close();

    for (const f of later) cpSync(join(held, f), join(dir, f));
    const db = Database.open(path, { kind: "cluster", migrationsRoot: root });
    open.push(db);
    expect(db.get("select kind, priority from notifications where id = 'ntf_1'")).toEqual({
      kind: "automation.failed",
      priority: "important",
    });
    expect(db.all("select kind, priority, enabled, push, email from notification_rules")).toEqual([
      { kind: "automation.failed", priority: "*", enabled: 1, push: 0, email: 1 },
    ]);
    // Quiet hours stay on the person's own row.
    expect(db.all("select type from notification_preferences")).toEqual([{ type: "*" }]);
  });
});

it("clears retired job completion rules and queued deliveries while keeping the inbox history", () => {
  const root = scratch();
  const dir = join(root, "cluster");
  mkdirSync(dir);
  for (const file of readdirSync(join(REAL_MIGRATIONS, "cluster")).filter((f) => f < "0032")) {
    cpSync(join(REAL_MIGRATIONS, "cluster", file), join(dir, file));
  }
  const path = join(scratch(), "notifications.db");
  const old = Database.open(path, { kind: "cluster", migrationsRoot: root });
  const now = "2026-11-21T12:00:00Z";
  old.run(
    'insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, ?, ?)',
    ["usr_priya", "Priya Shah", "priya@example.test", now, now],
  );
  for (const [kind, title] of [
    ["job.finished", "A job finished"],
    ["job.failed", "A job failed"],
  ] as const) {
    old.run(
      "insert into notifications (id, user_id, type, kind, title, created_at) values (?, 'usr_priya', 'job_finished', ?, ?, ?)",
      [kind, kind, title, now],
    );
    old.run(
      "insert into notification_rules (user_id, kind, priority, enabled, push, email) values ('usr_priya', ?, '*', 1, 1, 1)",
      [kind],
    );
    old.run("insert into notification_deliveries (notification_id, channel, due_at) values (?, 'push', ?)", [
      kind,
      now,
    ]);
  }
  // Before 0031, failure notices also used the job_finished group.
  old.run(
    "insert into notifications (id, user_id, type, kind, title, created_at) values ('ntf_legacy_failure', 'usr_priya', 'job_finished', 'job.finished', 'A job failed', ?)",
    [now],
  );
  old.run(
    "insert into notification_deliveries (notification_id, channel, due_at) values ('ntf_legacy_failure', 'push', ?)",
    [now],
  );
  old.close();

  const upgraded = Database.open(path, { kind: "cluster" });
  open.push(upgraded);
  expect(upgraded.all("select kind from notification_rules")).toEqual([{ kind: "job.failed" }]);
  expect(
    upgraded.all("select notification_id from notification_deliveries order by notification_id"),
  ).toEqual([{ notification_id: "job.failed" }, { notification_id: "ntf_legacy_failure" }]);
  expect(upgraded.all("select kind from notifications order by kind")).toEqual([
    { kind: "job.failed" },
    { kind: "job.finished" },
    { kind: "job.finished" },
  ]);
});
