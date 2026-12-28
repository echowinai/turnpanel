import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { ApiError, type AuditCategory, type AuditEvent } from "@turnpanel/api";
import { coreColumns } from "./columns.js";

export interface AuditFilter {
  /** Inclusive, ISO 8601. */
  from?: string;
  /** Inclusive, ISO 8601. */
  to?: string;
  /** Matches the actor id or the person behind it. */
  actor?: string;
  action?: string;
  category?: AuditCategory;
  outcome?: AuditEvent["outcome"];
  space?: string;
  /** A target id, or "type:id". */
  target?: string;
}

export interface AuditPage {
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
}

export interface IndexRow {
  seq: number;
  segment: string;
  offset: number;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/** The query index: a rebuildable copy of the core columns plus where each event sits on disk. */
export class AuditIndex {
  private readonly insertStmt: StatementSync;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        time TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_person TEXT,
        action TEXT NOT NULL,
        category TEXT NOT NULL,
        outcome TEXT NOT NULL,
        space TEXT,
        target_type TEXT,
        target_id TEXT,
        segment TEXT NOT NULL,
        "offset" INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_events_time ON audit_events (time);
      CREATE INDEX IF NOT EXISTS audit_events_actor ON audit_events (actor_id);
      CREATE INDEX IF NOT EXISTS audit_events_action ON audit_events (action);
      CREATE INDEX IF NOT EXISTS audit_events_space ON audit_events (space);
      CREATE INDEX IF NOT EXISTS audit_events_target ON audit_events (target_id);
    `);
    // A trigger inherits the outer statement's conflict policy. Test for the marker
    // before inserting so even INSERT OR REPLACE cannot overwrite a live repair token.
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_repair (dirty INTEGER PRIMARY KEY, token TEXT, head INTEGER);
      CREATE TRIGGER IF NOT EXISTS audit_live_head AFTER INSERT ON audit_events
      WHEN EXISTS(SELECT 1 FROM audit_repair WHERE head<NEW.seq)
      BEGIN UPDATE audit_repair SET head=NEW.seq; END;
      CREATE TRIGGER IF NOT EXISTS audit_deleted AFTER DELETE ON audit_events
      WHEN NOT EXISTS(SELECT 1 FROM audit_repair)
      BEGIN INSERT INTO audit_repair(dirty) VALUES(1); END;
      CREATE TRIGGER IF NOT EXISTS audit_updated AFTER UPDATE ON audit_events
      WHEN NOT EXISTS(SELECT 1 FROM audit_repair)
      BEGIN INSERT INTO audit_repair(dirty) VALUES(1); END;
      `);

    this.insertStmt = db.prepare(
      `INSERT OR REPLACE INTO audit_events
        (seq, id, time, actor_type, actor_id, actor_person, action, category, outcome, space,
         target_type, target_id, segment, "offset")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  insert(event: AuditEvent, segment: string, offset: number): void {
    const c = coreColumns(event);
    this.insertStmt.run(
      c.seq,
      c.id,
      c.time,
      c.actor_type,
      c.actor_id,
      c.actor_person,
      c.action,
      c.category,
      c.outcome,
      c.space,
      c.target_type,
      c.target_id,
      segment,
      offset,
    );
  }

  maxSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS m FROM audit_events").get();
    const m = row?.m;
    return typeof m === "number" ? m : 0;
  }

  find(filter: AuditFilter, page: AuditPage): { rows: IndexRow[]; nextCursor: string | null } {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.from !== undefined) {
      where.push("time >= ?");
      args.push(isoTime(filter.from, "from"));
    }
    if (filter.to !== undefined) {
      where.push("time <= ?");
      args.push(isoTime(filter.to, "to"));
    }
    if (filter.actor !== undefined) {
      where.push("(actor_id = ? OR actor_person = ?)");
      args.push(filter.actor, filter.actor);
    }
    if (filter.action !== undefined) {
      where.push("action = ?");
      args.push(filter.action);
    }
    if (filter.category !== undefined) {
      where.push("category = ?");
      args.push(filter.category);
    }
    if (filter.outcome !== undefined) {
      where.push("outcome = ?");
      args.push(filter.outcome);
    }
    if (filter.space !== undefined) {
      where.push("space = ?");
      args.push(filter.space);
    }
    if (filter.target !== undefined) {
      const sep = filter.target.indexOf(":");
      if (sep > 0) {
        where.push("(target_type = ? AND target_id = ?)");
        args.push(filter.target.slice(0, sep), filter.target.slice(sep + 1));
      } else {
        where.push("target_id = ?");
        args.push(filter.target);
      }
    }
    if (page.cursor !== undefined) {
      const before = Number(page.cursor);
      if (!Number.isInteger(before) || before < 1) {
        throw new ApiError("invalid_input", "The page cursor is not valid. Start again from the first page.");
      }
      where.push("seq < ?");
      args.push(before);
    }
    const limit = Math.min(Math.max(Math.trunc(page.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
    const sql = `SELECT seq, segment, "offset" AS off FROM audit_events
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`;
    // One extra row tells us whether another page exists without a second query.
    const found = this.db.prepare(sql).all(...args, limit + 1);
    const rows = found.slice(0, limit).map((r) => ({
      seq: Number(r.seq),
      segment: String(r.segment),
      offset: Number(r.off),
    }));
    const last = rows[rows.length - 1];
    return { rows, nextCursor: found.length > limit && last ? String(last.seq) : null };
  }
}

function isoTime(value: string, name: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new ApiError(
      "invalid_input",
      `"${name}" is not a valid date and time. Use ISO 8601, for example 2026-03-01T09:00:00Z.`,
    );
  }
  return d.toISOString();
}
