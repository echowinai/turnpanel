import type { RestoredMark, RestoreMarks } from "./restore.js";

/** `space_settings.restored_from` (data-schemas.md section 3, backups.md section 7.3). */
export const RESTORED_FROM_KEY = "restored_from";

interface SettingsDb {
  get<T = Record<string, unknown>>(sql: string, params?: readonly (string | number | null)[]): T | undefined;
  run(sql: string, params?: readonly (string | number | null)[]): unknown;
}

export function readRestoredMark(db: SettingsDb): RestoredMark | undefined {
  const row = db.get<{ value: string }>("select value from space_settings where key = ?", [
    RESTORED_FROM_KEY,
  ]);
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as RestoredMark;
  } catch {
    return undefined;
  }
}

/** While a restored space hasn't been started, its automations don't run and its jobs aren't resumed. */
export function restorePaused(db: SettingsDb): boolean {
  return readRestoredMark(db)?.paused === true;
}

/** The marks kept in each space's own database. */
export class SpaceDbRestoreMarks implements RestoreMarks {
  constructor(
    private readonly spaceDb: (spaceId: string) => SettingsDb | undefined,
    private readonly spaceIds: () => string[],
  ) {}

  set(spaceId: string, mark: RestoredMark): void {
    this.spaceDb(spaceId)?.run(
      "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      [RESTORED_FROM_KEY, JSON.stringify(mark)],
    );
  }

  resume(spaceId: string): boolean {
    const db = this.spaceDb(spaceId);
    const mark = db ? readRestoredMark(db) : undefined;
    if (!db || !mark?.paused) return false;
    this.set(spaceId, { ...mark, paused: false });
    return true;
  }

  paused(): string[] {
    return this.spaceIds().filter((id) => {
      const db = this.spaceDb(id);
      return db ? restorePaused(db) : false;
    });
  }
}
