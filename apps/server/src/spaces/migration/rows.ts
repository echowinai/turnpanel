import { DatabaseSync } from "node:sqlite";
import { open, seal } from "../../secrets/cipher.js";
import { secretAad } from "../../secrets/store.js";
import type { Database } from "../../storage/database.js";

/**
 * The rows of a space's database a migration copies (space-migration.md §1.1). Each copy is idempotent, so a
 * migration that carries on after a restart can run it again.
 */

/** Settings that are state, not settings: rebuilt, tied to the old space, or a migration's or restore's own record. */
const SETTINGS_LEFT_OUT = new Set([
  "memory_embedder",
  "browser.session",
  "migrated_from",
  "migrated_to",
  "restored_from",
  "restore_set_aside",
]);

/** Description, default harness and model, sub-agents, idle timeout, job limit, browser settings and the rest. */
export function copySettings(from: Database, to: Database): number {
  const rows = from
    .all<{ key: string; value: string }>("select key, value from space_settings")
    .filter((r) => !SETTINGS_LEFT_OUT.has(r.key));
  to.transaction(() => {
    for (const r of rows)
      to.run(
        "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
        [r.key, r.value],
      );
  });
  return rows.length;
}

/** The browser and web search settings: which search provider, with which key (the key is a copied secret). */
export function copyWebSettings(from: Database, to: Database): number {
  const rows = from.all<{ provider: string; secret_id: string | null }>(
    "select provider, secret_id from web_settings",
  );
  to.transaction(() => {
    for (const r of rows)
      to.run(
        "insert into web_settings (provider, secret_id) values (?, ?) on conflict (provider) do update set secret_id = excluded.secret_id",
        [r.provider, r.secret_id],
      );
  });
  return rows.length;
}

/**
 * The space's and each person's secrets and variables. Secrets are opened and sealed again under the new space's
 * associated data in memory only: a value never leaves ciphertext anywhere it is kept (secrets.md §4).
 */
export function copySecrets(
  from: Database,
  to: Database,
  ids: { from: string; to: string },
  nodeKey: Buffer,
): { secrets: number; variables: number } {
  const secrets = from.all<{
    id: string;
    name: string;
    scope: string;
    user_id: string | null;
    mode: string;
    binding: string;
    ciphertext: Uint8Array;
    nonce: Uint8Array;
    created_by: string | null;
    created_at: string;
    updated_at: string;
  }>("select * from secrets");
  const vars = from.all<{ name: string; value: string; scope: string; user_id: string | null }>(
    "select name, value, scope, user_id from env_vars",
  );
  to.transaction(() => {
    for (const s of secrets) {
      const plain = open(Buffer.from(s.ciphertext), Buffer.from(s.nonce), nodeKey, secretAad(ids.from, s.id));
      const sealed = seal(plain, nodeKey, secretAad(ids.to, s.id));
      to.run(
        `insert into secrets (id, name, scope, user_id, mode, binding, ciphertext, nonce, created_by, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (id) do update set ciphertext = excluded.ciphertext, nonce = excluded.nonce, binding = excluded.binding`,
        [
          s.id,
          s.name,
          s.scope,
          s.user_id,
          s.mode,
          s.binding,
          sealed.ciphertext,
          sealed.nonce,
          s.created_by,
          s.created_at,
          s.updated_at,
        ],
      );
    }
    for (const v of vars) {
      to.run("delete from env_vars where name = ? and scope = ? and coalesce(user_id, '') = ?", [
        v.name,
        v.scope,
        v.user_id ?? "",
      ]);
      to.run("insert into env_vars (name, value, scope, user_id) values (?, ?, ?, ?)", [
        v.name,
        v.value,
        v.scope,
        v.user_id,
      ]);
    }
  });
  return { secrets: secrets.length, variables: vars.length };
}

/**
 * Skill revisions with their status, so a proposed revision is still proposed. The skills table itself is rebuilt
 * from the files; a skill's row is matched by name, as the skill store does.
 */
export function copySkillRevisions(from: Database, to: Database): number {
  const skills = from.all<{
    id: string;
    name: string;
    path: string;
    current_revision: number;
    review_policy: string;
  }>("select * from skills");
  let count = 0;
  to.transaction(() => {
    for (const s of skills) {
      const existing = to.get<{ id: string }>("select id from skills where name = ?", [s.name]);
      const id = existing?.id ?? s.id;
      if (existing)
        to.run("update skills set current_revision = ?, review_policy = ? where id = ?", [
          s.current_revision,
          s.review_policy,
          id,
        ]);
      else
        to.run(
          "insert into skills (id, name, path, current_revision, review_policy) values (?, ?, ?, ?, ?)",
          [id, s.name, s.path, s.current_revision, s.review_policy],
        );
      for (const r of from.all<{
        id: string;
        revision: number;
        status: string;
        author: string;
        created_at: string;
        patch: string;
      }>("select id, revision, status, author, created_at, patch from skill_revisions where skill_id = ?", [
        s.id,
      ])) {
        to.run(
          `insert into skill_revisions (id, skill_id, revision, status, author, created_at, patch) values (?, ?, ?, ?, ?, ?, ?)
           on conflict do nothing`,
          [r.id, id, r.revision, r.status, r.author, r.created_at, r.patch],
        );
        count += 1;
      }
    }
  });
  return count;
}

/** What the space's programs and apps keep with `state.get` and `state.set`. */
export function copyProgramState(from: Database, to: Database): number {
  const rows = from.all<{
    namespace: string;
    key: string;
    value: string;
    updated_at: string;
    updated_by: string | null;
  }>("select namespace, key, value, updated_at, updated_by from program_state");
  to.transaction(() => {
    for (const r of rows)
      to.run(
        `insert into program_state (namespace, key, value, updated_at, updated_by) values (?, ?, ?, ?, ?)
         on conflict (namespace, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
        [r.namespace, r.key, r.value, r.updated_at, r.updated_by],
      );
  });
  return rows.length;
}

/** Each person's saved values of one app, once the app is installed in the new space. */
export function copyAppPersonStorage(from: Database, to: Database, appId: string): number {
  const rows = from.all<{ user_id: string; key: string; value: string; version: number }>(
    "select user_id, key, value, version from app_person_storage where app_id = ?",
    [appId],
  );
  to.transaction(() => {
    for (const r of rows)
      to.run(
        `insert into app_person_storage (app_id, user_id, key, value, version) values (?, ?, ?, ?, ?)
         on conflict (app_id, user_id, key) do update set value = excluded.value, version = excluded.version`,
        [appId, r.user_id, r.key, r.value, r.version],
      );
  });
  return rows.length;
}

/** The people who made the app their Home app, once it is installed in the new space (apps.md section 3a). */
export function copyAppHomes(from: Database, to: Database, appId: string): number {
  const rows = from.all<{ user_id: string; set_at: string }>(
    "select user_id, set_at from app_home where app_id = ?",
    [appId],
  );
  to.transaction(() => {
    for (const r of rows)
      to.run(
        `insert into app_home (user_id, app_id, set_at) values (?, ?, ?)
         on conflict (user_id) do update set app_id = excluded.app_id, set_at = excluded.set_at`,
        [r.user_id, appId, r.set_at],
      );
  });
  return rows.length;
}

export interface IntegrationRow {
  id: string;
  target: string;
  route: string;
  kind: string;
  owner: string;
  settings: string;
  state: string;
  created_by: string | null;
  created_at: string;
}

/**
 * The connections with their settings, turned off (their secrets came with the space's secrets, named after the
 * connection's id). Answers each with the state it had in the old space.
 */
export function copyIntegrations(from: Database, to: Database): IntegrationRow[] {
  const rows = from.all<IntegrationRow>(
    "select id, target, route, kind, owner, settings, state, created_by, created_at from integrations",
  );
  to.transaction(() => {
    for (const r of rows)
      to.run(
        `insert into integrations (id, target, route, kind, owner, settings, state, created_by, created_at)
         values (?, ?, ?, ?, ?, ?, 'disabled', ?, ?) on conflict (id) do nothing`,
        [r.id, r.target, r.route, r.kind, r.owner, r.settings, r.created_by, r.created_at],
      );
  });
  return rows;
}

/** Copies an app's SQLite database consistently (never its -wal and -shm files). */
export function copyDatabaseFile(fromPath: string, toPath: string): void {
  const db = new DatabaseSync(fromPath, { readOnly: true });
  try {
    db.exec(`vacuum into '${toPath.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}
