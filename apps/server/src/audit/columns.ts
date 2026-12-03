import type { AuditEvent } from "@turnpanel/api";

/** The core columns shared by the query index and the CSV export, so the two never drift apart. */
export const CORE_COLUMNS = [
  "seq",
  "id",
  "time",
  "actor_type",
  "actor_id",
  "actor_person",
  "action",
  "category",
  "outcome",
  "space",
  "target_type",
  "target_id",
] as const;
export type CoreColumn = (typeof CORE_COLUMNS)[number];

export function coreColumns(e: AuditEvent): Record<CoreColumn, string | number | null> {
  return {
    seq: e.seq,
    id: e.id,
    time: e.time,
    actor_type: e.actor.type,
    actor_id: e.actor.id,
    actor_person: e.actor.person ?? null,
    action: e.action,
    category: e.category,
    outcome: e.outcome,
    space: e.context?.space ?? e.target?.space ?? null,
    target_type: e.target?.type ?? null,
    target_id: e.target?.id ?? null,
  };
}
