import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Database, DatabaseKind } from "./database.js";

/**
 * The one migration system (docs/specs/data-schemas.md section 1). Numbered SQL files per database
 * kind, applied in order inside one transaction and recorded in `schema_migrations`.
 */

export interface MigrationFile {
  version: number;
  name: string;
  sql: string;
}

/**
 * A file whose first line is this runs with foreign keys off, so it can rebuild a table other tables point at
 * (SQLite's own way to change a constraint: a new table, a copy, a drop and a rename). Every reference is checked
 * before the migrations commit, and foreign keys are on again afterwards.
 */
export const FOREIGN_KEYS_OFF = "-- foreign_keys: off";

// src/storage and dist/storage are the same depth below apps/server, so one relative path serves both.
const MIGRATIONS_ROOT = fileURLToPath(new URL("../../migrations/", import.meta.url));

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function loadMigrationFiles(kind: DatabaseKind, root: string = MIGRATIONS_ROOT): MigrationFile[] {
  const dir = `${root.replace(/[\\/]+$/, "")}/${kind}`;
  const files: MigrationFile[] = [];
  for (const entry of readdirSync(dir)) {
    const match = FILE_PATTERN.exec(entry);
    if (!match) continue;
    files.push({
      version: Number(match[1]),
      name: match[2] ?? "",
      sql: readFileSync(`${dir}/${entry}`, "utf8"),
    });
  }
  files.sort((a, b) => a.version - b.version);
  files.forEach((file, index) => {
    // A gap or duplicate would make "applied up to N" ambiguous, so refuse it at load time.
    if (file.version !== index + 1) {
      throw new Error(
        `The ${kind} migrations in ${dir} must be numbered 0001, 0002, ... without gaps; found ${String(file.version).padStart(4, "0")} at position ${index + 1}.`,
      );
    }
  });
  return files;
}

/** Brings the database up to the newest migration, or throws if it is newer than this build. */
export function migrate(db: Database, kind: DatabaseKind, root?: string): number {
  const files = loadMigrationFiles(kind, root);
  const newest = files.length;

  db.exec(
    "create table if not exists schema_migrations (version integer not null primary key, name text not null, applied_at text not null)",
  );
  const recorded =
    db.get<{ version: number | null }>("select max(version) as version from schema_migrations")?.version ?? 0;
  if (recorded > newest) {
    throw new Error(
      `This ${kind} database is at schema version ${recorded}, but this TurnPanel only knows versions up to ${newest}. It was written by a newer TurnPanel. Update TurnPanel to open it.`,
    );
  }

  const pending = files.filter((f) => f.version > recorded);
  // The pragma does nothing inside a transaction, so it is set around it.
  const keysOff = pending.some((f) => f.sql.trimStart().startsWith(FOREIGN_KEYS_OFF));
  if (keysOff) db.exec("pragma foreign_keys = off");
  try {
    db.transaction(() => {
      for (const file of pending) {
        db.exec(file.sql);
        db.run("insert into schema_migrations (version, name, applied_at) values (?, ?, ?)", [
          file.version,
          file.name,
          new Date().toISOString(),
        ]);
      }
      if (keysOff) {
        const broken = db.all<{ table: string; parent: string }>("pragma foreign_key_check");
        if (broken.length > 0) {
          const where = [...new Set(broken.map((b) => `${b.table} -> ${b.parent}`))].join(", ");
          throw new Error(
            `A ${kind} migration left rows pointing at nothing (${where}), so none was applied.`,
          );
        }
      }
    });
  } finally {
    if (keysOff) db.exec("pragma foreign_keys = on");
  }
  return newest;
}
