import type { serviceTools } from "@turnpanel/api";
import type { Database } from "../storage/database.js";

/** The `services` table (data-schemas.md §3): the definition and the supervisor's state. */
export interface ServiceRow {
  id: string;
  name: string;
  definition: string;
  authorization: string | null;
  pending_update: string | null;
  desired: "running" | "stopped";
  status: serviceTools.ServiceStatus;
  status_reason: string | null;
  proc_id: string | null;
  pid: number | null;
  started_at: string | null;
  restart_count: number;
  retries_in_a_row: number;
  last_exit_code: number | null;
  last_exit_signal: string | null;
  last_exit_at: string | null;
  /** JSON: who made it (`serviceTools.ServiceActor` without the name, which is looked up when shown). */
  created_by: string;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
}

type Patch = Partial<Omit<ServiceRow, "id" | "created_by" | "created_at">>;

export class ServiceStore {
  constructor(private readonly db: Database) {}

  get(id: string): ServiceRow | undefined {
    return this.db.get<ServiceRow>("select * from services where id = ?", [id]);
  }

  byName(name: string): ServiceRow | undefined {
    return this.db.get<ServiceRow>("select * from services where name = ?", [name]);
  }

  all(): ServiceRow[] {
    return this.db.all<ServiceRow>("select * from services order by name");
  }

  pendingReviews(personId: string) {
    return this.db.all<{ serviceId: string; proposalId: string }>(
      `select id as serviceId, json_extract(pending_update, '$.id') as proposalId
       from services where pending_update is not null and (authorization is null or authorization = ?)
       and json_extract(pending_update, '$.by.personId') = ? order by json_extract(pending_update, '$.proposedAt')`,
      [personId, personId],
    );
  }

  insert(row: ServiceRow): void {
    const keys = Object.keys(row) as (keyof ServiceRow)[];
    this.db.run(
      `insert into services (${keys.join(", ")}) values (${keys.map(() => "?").join(", ")})`,
      keys.map((k) => row[k]),
    );
  }

  update(id: string, patch: Patch): void {
    // A decision only covers the settings and consent under which it was requested.
    if ("definition" in patch || "authorization" in patch) patch = { ...patch, pending_update: null };
    const keys = Object.keys(patch) as (keyof Patch)[];
    if (keys.length === 0) return;
    this.db.run(`update services set ${keys.map((k) => `${k} = ?`).join(", ")} where id = ?`, [
      ...keys.map((k) => patch[k] ?? null),
      id,
    ]);
  }

  delete(id: string): void {
    this.db.run("delete from services where id = ?", [id]);
  }
}
