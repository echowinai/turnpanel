import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { LayoutDatabase } from "./layout.js";

/**
 * The databases of a run, copied consistently and at one moment (backups.md section 6, step 2).
 *
 * Every TurnPanel database is in WAL mode, where a reader sees the database as it was when its read transaction
 * began and writers carry on meanwhile. So each database gets its own read-only connection, and all of them begin
 * their read transaction in the same synchronous step (no other code of the server runs in between, so no write
 * lands between two of them); then SQLite's online backup API copies each one from its transaction into the
 * staging folder. Writes never wait. A database that isn't in WAL mode is copied on its own, consistent by itself,
 * and the manifest then says `consistentAt: "per-database"`. Each copy is checked with `PRAGMA quick_check`.
 */

export interface DatabaseCopy {
  source: string;
  /** Where the copy goes in the snapshot. */
  as: string;
  spaceId: string | null;
  /** The copy in the staging folder. */
  copy: string;
  bytes: number;
  sha256: string;
  quickCheck: string;
  schemaVersion: number | null;
}

export interface CopyResult {
  copies: DatabaseCopy[];
  /** The moment every copy shows, or "per-database". */
  consistentAt: string;
  /** Databases that couldn't be copied, with why (the run is then partial). */
  failed: { source: string; error: string }[];
}

export async function copyDatabases(
  databases: LayoutDatabase[],
  stagingDir: string,
  o: { now?: () => Date; signal?: AbortSignal } = {},
): Promise<CopyResult> {
  const now = o.now ?? (() => new Date());
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const open: { db: LayoutDatabase; conn: DatabaseSync; wal: boolean; copy: string }[] = [];
  const failed: CopyResult["failed"] = [];
  databases.forEach((db, i) => {
    try {
      const conn = new DatabaseSync(db.path, { readOnly: true });
      const mode = (conn.prepare("pragma journal_mode").get() as { journal_mode?: string } | undefined)
        ?.journal_mode;
      open.push({
        db,
        conn,
        wal: mode === "wal",
        copy: join(stagingDir, `${String(i).padStart(4, "0")}.db`),
      });
    } catch (e) {
      failed.push({ source: db.path, error: (e as Error).message });
    }
  });
  // The one moment: every WAL database's read transaction begins here, with nothing else running in between.
  const at = now();
  for (const o of open) {
    if (!o.wal) continue;
    try {
      o.conn.exec("begin");
      o.conn.prepare("select count(*) from sqlite_master").get();
    } catch (e) {
      o.wal = false;
      failed.push({ source: o.db.path, error: (e as Error).message });
    }
  }
  const copies: DatabaseCopy[] = [];
  let perDatabase = open.some((x) => !x.wal);
  try {
    for (const x of open) {
      if (o.signal?.aborted) throw new Error("cancelled");
      try {
        await backup(x.conn, x.copy, { rate: 1024 });
      } catch (e) {
        failed.push({ source: x.db.path, error: (e as Error).message });
        perDatabase = true;
        continue;
      }
      copies.push({
        source: x.db.path,
        as: x.db.as,
        spaceId: x.db.spaceId,
        copy: x.copy,
        ...inspect(x.copy),
        bytes: statSync(x.copy).size,
        sha256: await sha256(x.copy),
      });
    }
  } finally {
    for (const x of open) {
      try {
        if (x.conn.isTransaction) x.conn.exec("commit");
      } catch {
        // A read transaction has nothing to lose.
      }
      x.conn.close();
    }
  }
  return { copies, consistentAt: perDatabase ? "per-database" : at.toISOString(), failed };
}

/** `PRAGMA quick_check` and the schema version of a copy. */
function inspect(path: string): { quickCheck: string; schemaVersion: number | null } {
  // Read and write: a WAL copy needs its shared-memory file made beside it, which is the staging folder.
  const db = new DatabaseSync(path);
  try {
    const rows = db.prepare("pragma quick_check").all() as { quick_check?: string }[];
    const quickCheck = rows.map((r) => String(r.quick_check)).join("; ") || "ok";
    let schemaVersion: number | null = null;
    const hasMigrations = db
      .prepare("select 1 as one from sqlite_master where type = 'table' and name = 'schema_migrations'")
      .get();
    if (hasMigrations) {
      const v = db.prepare("select max(version) as v from schema_migrations").get() as { v: number | null };
      schemaVersion = v?.v ?? null;
    } else {
      const v = db.prepare("pragma user_version").get() as { user_version?: number } | undefined;
      schemaVersion = v?.user_version ? Number(v.user_version) : null;
    }
    return { quickCheck, schemaVersion };
  } catch (e) {
    return { quickCheck: (e as Error).message, schemaVersion: null };
  } finally {
    db.close();
  }
}

export function sha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => hash.update(c))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** `PRAGMA integrity_check` of a restored copy, for the weekly verification (backups.md section 6, step 6). */
export function integrityCheck(path: string): string {
  const db = new DatabaseSync(path);
  try {
    const rows = db.prepare("pragma integrity_check").all() as { integrity_check?: string }[];
    return rows.map((r) => String(r.integrity_check)).join("; ") || "ok";
  } catch (e) {
    return (e as Error).message;
  } finally {
    db.close();
  }
}
