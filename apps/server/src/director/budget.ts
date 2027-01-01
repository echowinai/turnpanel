import type { Database } from "../storage/database.js";

/** A space on this node whose usage may count towards a Director's budget. */
export interface BudgetSpace {
  id: string;
  kind: string;
  ownerPersonId: string | null;
  db: Database;
}

/**
 * What a person's Director has cost since `periodStart` (director.md section 8): the estimated cost (usage.md) of
 * every job in their Director space, and of every job their Director started anywhere on this node with all the jobs
 * under it (the usage ledger's `root` dimension is the job at the top). Spaces on other nodes aren't counted yet.
 */
export function directorSpentUsd(
  spaces: readonly BudgetSpace[],
  personId: string,
  periodStart: Date,
): number {
  const since = periodStart.toISOString();
  let total = 0;
  for (const space of spaces) {
    try {
      const row =
        space.kind === "director"
          ? space.ownerPersonId === personId
            ? space.db.get<{ cost: number | null }>(
                "select sum(cost) as cost from usage_records where at >= ?",
                [since],
              )
            : undefined
          : space.db.get<{ cost: number | null }>(
              `select sum(r.cost) as cost from usage_records r
                where r.at >= ?
                  and json_extract(r.dimensions, '$.root') in (
                    select id from jobs where owner_id = ? and json_extract(origin, '$.kind') = 'director')`,
              [since, personId],
            );
      total += row?.cost ?? 0;
    } catch {
      // A space whose database can't be read (moving, being deleted) counts nothing this time.
    }
  }
  return Math.round(total * 10_000) / 10_000;
}
