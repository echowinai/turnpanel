import { ApiError, type appTools, type Principal } from "@turnpanel/api";
import type { ProgramState } from "../automations/state.js";
import type { Database } from "../storage/database.js";
import type { AppDatabase } from "./app-database.js";

type StorageScope = appTools.StorageScope;

export interface AppStorageSpace {
  db: Database;
  state: ProgramState;
  /** The app's own database; its key/value table backs the `app` scope. */
  appDatabase(appId: string): AppDatabase;
}

export interface StorageChange {
  appId: string;
  scope: StorageScope;
  key: string;
  /** Set for person scope: only that person's copy of the app hears about it. */
  personId?: string;
}

function appIdOf(principal: Principal): string {
  if (!principal.appId)
    throw new ApiError("forbidden", "Storage is for running apps. Open the app and call it from there.");
  return principal.appId;
}

function personOf(principal: Principal): string {
  if (!principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return principal.personId;
}

/**
 * The three stores behind `storage.*` (apps.md §6). The scope decides where a value lives and who sees it, and
 * the host enforces it from the credential: a person's values are keyed by the person on the app token, never by
 * anything the app sends, so one person's app can't read another's keys.
 */
export class AppStorage {
  constructor(
    private readonly space: (spaceId: string) => AppStorageSpace,
    private readonly changed: (spaceId: string, change: StorageChange) => void = () => {},
  ) {}

  async get(spaceId: string, principal: Principal, scope: StorageScope, key: string) {
    const appId = appIdOf(principal);
    const s = this.space(spaceId);
    if (scope === "app") return s.appDatabase(appId).kvGet(key);
    if (scope === "person") {
      const row = s.db.get<{ value: string; version: number }>(
        "select value, version from app_person_storage where app_id = ? and user_id = ? and key = ?",
        [appId, personOf(principal), key],
      );
      return row
        ? { found: true, value: JSON.parse(row.value) as unknown, version: row.version }
        : { found: false, version: null };
    }
    const r = s.state.get(scope, key);
    return r.found ? { found: true, value: r.value, version: null } : { found: false, version: null };
  }

  async set(
    spaceId: string,
    principal: Principal,
    scope: StorageScope,
    key: string,
    value: unknown,
  ): Promise<{ version: number }> {
    const appId = appIdOf(principal);
    const s = this.space(spaceId);
    let version: number;
    if (scope === "app") {
      version = await s.appDatabase(appId).kvSet(key, value);
    } else if (scope === "person") {
      const json = JSON.stringify(value === undefined ? null : value);
      if (Buffer.byteLength(json) > 64 * 1024) {
        throw new ApiError(
          "quota_exceeded",
          "A saved value can be at most 64 KiB. Put bigger data in a table with db.exec.",
        );
      }
      const userId = personOf(principal);
      s.db.run(
        `insert into app_person_storage (app_id, user_id, key, value, version) values (?, ?, ?, ?, 1)
         on conflict (app_id, user_id, key) do update set value = excluded.value, version = version + 1`,
        [appId, userId, key, json],
      );
      version = s.db.get<{ version: number }>(
        "select version from app_person_storage where app_id = ? and user_id = ? and key = ?",
        [appId, userId, key],
      )?.version as number;
    } else {
      s.state.set(scope, key, value, principal.personId ?? appId);
      version = 1;
    }
    this.changed(spaceId, {
      appId,
      scope,
      key,
      ...(scope === "person" ? { personId: personOf(principal) } : {}),
    });
    return { version };
  }

  async delete(
    spaceId: string,
    principal: Principal,
    scope: StorageScope,
    key: string,
  ): Promise<{ removed: boolean }> {
    const appId = appIdOf(principal);
    const s = this.space(spaceId);
    let removed: boolean;
    if (scope === "app") removed = await s.appDatabase(appId).kvDelete(key);
    else if (scope === "person") {
      removed =
        s.db.run("delete from app_person_storage where app_id = ? and user_id = ? and key = ?", [
          appId,
          personOf(principal),
          key,
        ]).changes > 0;
    } else removed = s.state.delete(scope, key);
    if (removed)
      this.changed(spaceId, {
        appId,
        scope,
        key,
        ...(scope === "person" ? { personId: personOf(principal) } : {}),
      });
    return { removed };
  }

  async list(
    spaceId: string,
    principal: Principal,
    scope: StorageScope,
    prefix: string,
    limit: number,
  ): Promise<{ keys: string[] }> {
    const appId = appIdOf(principal);
    const s = this.space(spaceId);
    if (scope === "app") return { keys: await s.appDatabase(appId).kvList(prefix, limit) };
    if (scope === "person") {
      const like = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const rows = s.db.all<{ key: string }>(
        "select key from app_person_storage where app_id = ? and user_id = ? and key like ? escape '\\' order by key limit ?",
        [appId, personOf(principal), like, limit],
      );
      return { keys: rows.map((r) => r.key) };
    }
    return { keys: s.state.list(scope, prefix, limit) };
  }
}
