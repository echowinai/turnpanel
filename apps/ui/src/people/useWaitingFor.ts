import { useQueries } from "@tanstack/react-query";
import type { Job, Space } from "@turnpanel/api";
import { useCallback, useMemo } from "react";
import { toolKey, useApi } from "../api/hooks";
import { useSession } from "../auth/session";
import { type Viewer, waitingFor } from "../jobs/status";

type WaitingJob = Pick<Job, "status" | "ownerId" | "spaceId">;

/**
 * For lists that span spaces (Recent jobs, the palette): who each waiting job waits for when it isn't the
 * signed-in person ("Nishan", "a space admin"), or undefined when it needs them. Names come from `people.inSpace`,
 * fetched only for spaces that have someone else's job waiting.
 */
export function useWaitingFor(
  spaces: readonly Pick<Space, "id" | "role">[],
  jobs: readonly WaitingJob[],
): (job: WaitingJob) => string | undefined {
  const me = useSession().data;
  const client = useApi();
  const orgAdmin = me?.role === "owner" || me?.role === "admin";
  const roleOf = useMemo(() => new Map(spaces.map((s) => [s.id, s.role])), [spaces]);
  const viewerFor = useCallback(
    (spaceId: string) => ({ personId: me?.id, spaceAdmin: orgAdmin || roleOf.get(spaceId) === "admin" }),
    [me?.id, orgAdmin, roleOf],
  );
  const needNames = useMemo(
    () =>
      [
        ...new Set(
          jobs
            .filter((j) => j.ownerId !== "space" && waitingFor(j, viewerFor(j.spaceId), undefined))
            .map((j) => j.spaceId),
        ),
      ].sort(),
    [jobs, viewerFor],
  );
  // Combined so the map only changes when the people do, keeping the returned function stable for memoized rows.
  const names = useQueries({
    queries: needNames.map((space) => ({
      queryKey: toolKey("people.inSpace", space, {}),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.callTool("people.inSpace", {}, { space, signal }),
      staleTime: 60_000,
    })),
    combine: (results) => {
      const out = new Map<string, string>();
      for (const q of results) for (const p of q.data?.items ?? []) out.set(p.id, p.name);
      return out;
    },
  });
  return useCallback(
    (job) => waitingFor(job, viewerFor(job.spaceId), names.get(job.ownerId)),
    [viewerFor, names],
  );
}

/** The signed-in person as a viewer of one space's jobs. */
export function useSpaceViewer(space: Pick<Space, "role">): Viewer {
  const me = useSession().data;
  const spaceAdmin = space.role === "admin" || me?.role === "owner" || me?.role === "admin";
  return useMemo(() => ({ personId: me?.id, spaceAdmin }), [me?.id, spaceAdmin]);
}
