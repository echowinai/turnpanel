import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface PersonSnapshot {
  id: string;
  displayName: string;
  email: string;
  /** ISO 8601. Defaults to now. */
  at?: string;
}

export interface ResolvedIdentity {
  personId: string;
  displayName: string;
  email: string;
  erased: boolean;
}

/**
 * Who a person was at a point in time. Events carry only ids; this table sits beside the hash
 * chain, so erasing a person never touches the log (audit.md section 6).
 */
export class AuditIdentities {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: () => Date,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_identities (
        person_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        erased INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS audit_identities_person ON audit_identities (person_id, valid_from);
    `);
  }

  /** Records the person's current name and email; does nothing when they have not changed. */
  snapshot(person: PersonSnapshot): void {
    const at = person.at ?? this.clock().toISOString();
    const open = this.db
      .prepare(
        "SELECT display_name, email, erased FROM audit_identities WHERE person_id = ? AND valid_to IS NULL",
      )
      .get(person.id);
    if (open && Number(open.erased) === 1) return; // erased people are not re-learned
    if (open && open.display_name === person.displayName && open.email === person.email) return;
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("UPDATE audit_identities SET valid_to = ? WHERE person_id = ? AND valid_to IS NULL")
        .run(at, person.id);
      this.db
        .prepare(
          "INSERT INTO audit_identities (person_id, display_name, email, valid_from) VALUES (?, ?, ?, ?)",
        )
        .run(person.id, person.displayName, person.email, at);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  resolve(personId: string, at: string | Date = this.clock()): ResolvedIdentity | null {
    const time = (at instanceof Date ? at : new Date(at)).toISOString();
    const row = this.db
      .prepare(
        `SELECT display_name, email, erased FROM audit_identities
         WHERE person_id = ? AND valid_from <= ? AND (valid_to IS NULL OR ? < valid_to)
         ORDER BY valid_from DESC LIMIT 1`,
      )
      .get(personId, time, time);
    if (!row) return null;
    return {
      personId,
      displayName: String(row.display_name),
      email: String(row.email),
      erased: Number(row.erased) === 1,
    };
  }

  /** Replaces every name and email held for the person with a pseudonym. Events are untouched. */
  erase(personId: string): void {
    const tag = createHash("sha256").update(personId).digest("hex").slice(0, 8);
    const displayName = `Erased person ${tag}`;
    // The reserved .invalid top-level domain can never be a real mailbox.
    const email = `erased-${tag}@example.invalid`;
    this.db.exec("BEGIN");
    try {
      const changed = this.db
        .prepare("UPDATE audit_identities SET display_name = ?, email = ?, erased = 1 WHERE person_id = ?")
        .run(displayName, email, personId);
      if (Number(changed.changes) === 0) {
        // Remember the erasure so a later snapshot cannot bring the person back.
        this.db
          .prepare(
            "INSERT INTO audit_identities (person_id, display_name, email, valid_from, erased) VALUES (?, ?, ?, ?, 1)",
          )
          .run(personId, displayName, email, this.clock().toISOString());
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
