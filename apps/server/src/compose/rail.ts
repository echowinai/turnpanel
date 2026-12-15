import type { Broker } from "../broker/broker.js";
import { SPACE_OWNER } from "../jobs/space-owner.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { RailMarkers } from "../stream/rail.js";

/**
 * How many open requests in a space this person may answer (jobs.md §4): those for them, those on their own
 * jobs, and, for a space admin, those on jobs that run as the space. Another person's job never counts, even
 * for an admin, since only its owner can answer it.
 */
export function openRequestsFor(db: Database, personId: string, spaceAdmin: boolean): number {
  return (
    db.get<{ n: number }>(
      `select count(*) as n from pending_requests r join jobs j on j.id = r.job_id
       where r.resolved_at is null and j.archived_at is null
         and (r.for_person = ? or (r.for_person is null and (j.owner_id = ? or (j.owner_id = ? and ? = 1))))`,
      [personId, personId, SPACE_OWNER, spaceAdmin ? 1 : 0],
    )?.n ?? 0
  );
}

/** The rail's markers (screens.md §1), answered from the directory and each local space's database. */
export function composeRail(o: {
  hub: Hub;
  broker: Broker;
  cluster: Database;
  store: SpaceStore;
  nodeId: string;
  space(spaceId: string): { db: Database };
  /** The VM's state for a space homed here. */
  vmStatus(spaceId: string): string;
}): RailMarkers {
  const local = (spaceId: string) => o.store.get(spaceId)?.homeNodeId === o.nodeId;
  const offlineSince = new Map<string, string>();

  return new RailMarkers(o.hub, {
    // A Director space has no rail tile of its own: the Director tile reads director.get (director.md §11).
    spaces: () =>
      o.store
        .all({ includeArchived: false })
        .filter((s) => s.kind !== "director")
        .map((s) => s.id),
    people: (spaceId) =>
      o.cluster
        .all<{ user_id: string }>(
          `select user_id from people where removed_at is null and role in ('owner', 'admin')
           union select m.user_id from space_members m join people p on p.user_id = m.user_id
             where m.space_id = ? and p.removed_at is null`,
          [spaceId],
        )
        .map((r) => r.user_id)
        .filter((id) => o.broker.effectiveSpaceRole(id, spaceId) !== undefined),
    attention: (spaceId, personId) => {
      if (!local(spaceId)) return 0;
      const admin = o.broker.effectiveSpaceRole(personId, spaceId) === "admin";
      return openRequestsFor(o.space(spaceId).db, personId, admin);
    },
    running: (spaceId) =>
      local(spaceId) &&
      o
        .space(spaceId)
        .db.get(
          "select 1 as x from jobs where status in ('starting', 'running') and archived_at is null limit 1",
        ) !== undefined,
    offline: (spaceId) => {
      const space = o.store.get(spaceId);
      const down =
        space !== undefined &&
        !space.archivedAt &&
        space.kind === "regular" &&
        local(spaceId) &&
        ["crashed", "unavailable"].includes(o.vmStatus(spaceId));
      if (!down) {
        offlineSince.delete(spaceId);
        return undefined;
      }
      let since = offlineSince.get(spaceId);
      if (!since) {
        since = new Date().toISOString();
        offlineSince.set(spaceId, since);
      }
      return { since };
    },
  });
}
