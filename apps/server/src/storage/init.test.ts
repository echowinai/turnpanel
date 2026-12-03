import { afterEach, describe, expect, it } from "vitest";
import { Database } from "./database.js";

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function memory(kind: "cluster" | "space"): Database {
  const db = Database.openMemory(kind);
  open.push(db);
  return db;
}

function tables(db: Database): string[] {
  return db.all<{ name: string }>("select name from sqlite_master where type = 'table'").map((r) => r.name);
}

// Every table named in docs/specs/data-schemas.md section 2.
const CLUSTER_TABLES = [
  "workspace",
  "workspace_settings_managed",
  "account_connection",
  "nodes",
  "node_keys",
  "people",
  "identities",
  "space_members",
  "api_key_scopes",
  "rail_layouts",
  "person_preferences",
  "notifications",
  "notification_preferences",
  "push_subscriptions",
  "integration_templates",
  "extension_catalog",
  "spaces",
  "space_moves",
  "models",
  "workspace_secrets",
  "harness_accounts",
  "person_secrets",
  "github_accounts",
  "workspace_logo",
  "saved_accounts",
  "account_rotation",
  "usage_snapshots",
  "provider_usage",
  "backup_targets",
  "backup_plans",
  "backup_runs",
  "backup_snapshots",
  "backup_restores",
];
const BETTER_AUTH_TABLES = ["user", "session", "account", "verification", "passkey", "apikey", "deviceCode"];
const IDENTITY_TABLES = ["invitations", "setup_links"];

// Every table named in section 3 (memory_vectors is a virtual table).
const SPACE_TABLES = [
  "space_settings",
  "linux_users",
  "jobs",
  "job_events",
  "job_blobs",
  "job_pins",
  "pending_requests",
  "secrets",
  "env_vars",
  "memory_index",
  "memory_vectors",
  "skills",
  "skill_revisions",
  "automations",
  "automation_runs",
  "apps",
  "app_person_storage",
  "app_home",
  "harness_installs",
  "host_folders",
  "integrations",
  "extensions_installed",
  "web_settings",
];

describe("cluster 0001_init", () => {
  it("creates every table in the spec, Better Auth's tables and the identity tables", () => {
    const names = tables(memory("cluster"));
    for (const name of [...CLUSTER_TABLES, ...BETTER_AUTH_TABLES, ...IDENTITY_TABLES]) {
      expect(names, name).toContain(name);
    }
    // Consensus state is created by the cluster migration and owned by the Raft implementation.
    expect(names).toContain("raft_log");
    expect(names).toContain("raft_state");
    expect(names).not.toContain("organization");
  });

  it("allows exactly one owner", () => {
    const db = memory("cluster");
    const now = "2026-01-01T00:00:00Z";
    for (const id of ["usr_a", "usr_b"]) {
      db.run(
        'insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, ?, ?)',
        [id, id, `${id}@example.test`, now, now],
      );
    }
    db.run("insert into people (user_id, role, short_id, created_at) values ('usr_a', 'owner', 'a', ?)", [
      now,
    ]);
    expect(() =>
      db.run("insert into people (user_id, role, short_id, created_at) values ('usr_b', 'owner', 'b', ?)", [
        now,
      ]),
    ).toThrow(/UNIQUE/);
  });
});

describe("space 0001_init", () => {
  it("creates every table in the spec", () => {
    const names = tables(memory("space"));
    for (const name of SPACE_TABLES) expect(names, name).toContain(name);
  });

  it("keys job events by job and sequence", () => {
    const db = memory("space");
    const now = "2026-01-01T00:00:00Z";
    db.run(
      "insert into jobs (id, harness, owner_id, created_by, status, created_at, updated_at) values ('job_1', 'claude', 'usr_a', '{}', 'running', ?, ?)",
      [now, now],
    );
    const insert =
      "insert into job_events (job_id, seq, id, at, kind, data) values ('job_1', ?, ?, ?, 'message', '{}')";
    db.run(insert, [1, "evt_1", now]);
    expect(() => db.run(insert, [1, "evt_2", now])).toThrow(/UNIQUE/);
  });

  it("answers a nearest-neighbour query on memory_vectors", () => {
    const db = memory("space");
    const vector = (hot: number) => {
      const v = new Float32Array(384);
      v[hot] = 1;
      return new Uint8Array(v.buffer);
    };
    const notes: [string, number][] = [
      ["notes/a.md", 0],
      ["notes/b.md", 1],
      ["notes/c.md", 2],
    ];
    for (const [path, hot] of notes) {
      db.run("insert into memory_vectors (path, embedding) values (?, ?)", [path, vector(hot)]);
    }
    const rows = db.all<{ path: string; distance: number }>(
      "select path, distance from memory_vectors where embedding match ? and k = 2 order by distance",
      [vector(1)],
    );
    expect(rows[0]).toEqual({ path: "notes/b.md", distance: 0 });
    expect(rows).toHaveLength(2);
  });

  it("does not load sqlite-vec into the cluster database", () => {
    expect(() => memory("cluster").get("select vec_version()")).toThrow();
  });
});
