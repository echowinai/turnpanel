import { SPACE_OWNER } from "../jobs/space-owner.js";

/** Keep the rail count and review destinations on the same assignment and ownership rules. */
export function personalRequests(personId: string, spaceAdmin: boolean) {
  return {
    from: `from pending_requests r join jobs j on j.id = r.job_id
       where r.resolved_at is null and j.archived_at is null
         and (r.for_person = ? or (r.for_person is null and (j.owner_id = ? or (j.owner_id = ? and ? = 1))))`,
    params: [personId, personId, SPACE_OWNER, spaceAdmin ? 1 : 0],
  };
}
