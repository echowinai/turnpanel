import { ApiError } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/** The most JSON one value may take (cli.md §2). */
export const MAX_STATE_BYTES = 64 * 1024;

/** The `program_state` table: `shared:<program>` values for programs in a space's `bin` folder. */
export class ProgramState {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get(namespace: string, key: string): { found: boolean; value?: unknown; updatedAt: string | null } {
    const row = this.db.get<{ value: string; updated_at: string }>(
      "select value, updated_at from program_state where namespace = ? and key = ?",
      [namespace, key],
    );
    if (!row) return { found: false, updatedAt: null };
    return { found: true, value: JSON.parse(row.value) as unknown, updatedAt: row.updated_at };
  }

  set(namespace: string, key: string, value: unknown, by: string | null): void {
    const json = JSON.stringify(value === undefined ? null : value);
    if (Buffer.byteLength(json) > MAX_STATE_BYTES) {
      throw new ApiError(
        "quota_exceeded",
        `A saved value can be at most ${MAX_STATE_BYTES / 1024} KiB. Keep big data in a file under /work and save its path here.`,
      );
    }
    this.db.run(
      `insert into program_state (namespace, key, value, updated_at, updated_by) values (?, ?, ?, ?, ?)
       on conflict (namespace, key) do update set value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      [namespace, key, json, this.clock().toISOString(), by],
    );
  }

  /** Keys in a namespace that start with `prefix`, in order; apps list a `shared:` namespace through this. */
  list(namespace: string, prefix: string, limit: number): string[] {
    const like = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db
      .all<{ key: string }>(
        "select key from program_state where namespace = ? and key like ? escape '\\' order by key limit ?",
        [namespace, like, limit],
      )
      .map((r) => r.key);
  }

  delete(namespace: string, key: string): boolean {
    return (
      this.db.run("delete from program_state where namespace = ? and key = ?", [namespace, key]).changes > 0
    );
  }
}
