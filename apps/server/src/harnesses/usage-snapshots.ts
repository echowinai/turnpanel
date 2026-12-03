import type { harnessTools } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

type Row = harnessTools.HarnessUsage;

/** Where one snapshot is kept: whose, which harness, which space for a sign-in kept per space, which account. */
export interface SnapshotKey {
  personId: string;
  harness: string;
  /** '' for a sign-in kept for the person, else the space's id. */
  scope: string;
  /** The saved account's id, or `signin:<signedInAt>`. */
  account: string;
}

/**
 * The last usage reading of each of a person's harness accounts, kept in the cluster database so it survives a
 * restart (harnesses.md §9, "Snapshots"). Only readings with numbers are kept; a failed refresh never replaces one.
 * Whose account a row is for, the burn projection and the sub-agent count are worked out when it is read, so they
 * are not kept.
 */
export class UsageSnapshots {
  /** What each key last wrote, so asking again for the same reading writes nothing. */
  private readonly written = new Map<string, string>();

  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get(key: SnapshotKey): Row | undefined {
    const raw = this.db.get<{ reading: string }>(
      "select reading from usage_snapshots where person_id = ? and harness = ? and scope = ? and account_key = ?",
      [key.personId, key.harness, key.scope, key.account],
    );
    if (!raw) return undefined;
    try {
      const row = JSON.parse(raw.reading) as Row;
      return row && Array.isArray(row.windows) && typeof row.checkedAt === "string" ? row : undefined;
    } catch {
      return undefined;
    }
  }

  /** Keeps `row` when it has numbers and is newer than what is kept. */
  put(key: SnapshotKey, row: Row): void {
    if (!row.checkedAt || row.windows.length === 0 || row.stale) return;
    const id = `${key.personId}/${key.harness}/${key.scope}/${key.account}`;
    if (this.written.get(id) === row.checkedAt) return;
    const kept: Row = {
      harness: row.harness,
      label: row.label,
      status: row.status,
      // Burn projections are worked out from the history at read time.
      windows: row.windows.map(({ id, label, usedPercent, resetsAt }) => ({
        id,
        label,
        usedPercent,
        resetsAt,
      })),
      checkedAt: row.checkedAt,
      stale: false,
      note: row.note,
    };
    this.db.run(
      `insert into usage_snapshots (person_id, harness, scope, account_key, reading, checked_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (person_id, harness, scope, account_key) do update set
         reading = excluded.reading, checked_at = excluded.checked_at, updated_at = excluded.updated_at
       where excluded.checked_at >= usage_snapshots.checked_at`,
      [
        key.personId,
        key.harness,
        key.scope,
        key.account,
        JSON.stringify(kept),
        row.checkedAt,
        this.clock().toISOString(),
      ],
    );
    this.written.set(id, row.checkedAt);
    // A harness whose accounts aren't listed has one sign-in at a time: an earlier one's reading is someone else's.
    if (key.account.startsWith("signin:"))
      this.db.run(
        "delete from usage_snapshots where person_id = ? and harness = ? and scope = ? and account_key like 'signin:%' and account_key <> ?",
        [key.personId, key.harness, key.scope, key.account],
      );
  }

  /** Forgets the snapshots of accounts the person no longer keeps with the harness. */
  prune(personId: string, harness: string, keep: string[]): void {
    const rows = this.db.all<{ account_key: string; scope: string }>(
      "select account_key, scope from usage_snapshots where person_id = ? and harness = ? and account_key not like 'signin:%'",
      [personId, harness],
    );
    for (const row of rows)
      if (!keep.includes(row.account_key)) {
        this.db.run(
          "delete from usage_snapshots where person_id = ? and harness = ? and scope = ? and account_key = ?",
          [personId, harness, row.scope, row.account_key],
        );
        this.written.delete(`${personId}/${harness}/${row.scope}/${row.account_key}`);
      }
  }
}
