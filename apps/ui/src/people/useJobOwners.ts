import type { Job } from "@turnpanel/api";
import { useCallback, useMemo } from "react";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import type { JobOwner } from "../sidebar/JobRow";

/**
 * Whose job is it? Names and photos come from `people.inSpace`, which every member may read (the workspace
 * list is for admins only). Returns undefined until the people have loaded, so a row never flashes a wrong
 * name; a person who has since left shows as "A former member".
 */
export function useJobOwners(spaceId: string): (job: Pick<Job, "ownerId">) => JobOwner | undefined {
  const me = useSession().data;
  const people = useTool("people.inSpace", {}, { space: spaceId, staleTime: 60_000 });
  const byId = useMemo(() => new Map((people.data?.items ?? []).map((p) => [p.id, p])), [people.data]);
  const loaded = people.data !== undefined;
  return useCallback(
    (job) => {
      if (job.ownerId === "space") return { id: "space", name: "The space" };
      if (!loaded) return undefined;
      const person = byId.get(job.ownerId);
      return {
        id: job.ownerId,
        name: person?.name || "A former member",
        image: person?.image ?? null,
        you: job.ownerId === me?.id,
      };
    },
    [byId, loaded, me?.id],
  );
}
