import type { Job, Space } from "@turnpanel/api";
import { useMemo } from "react";
import { useTool } from "../api/hooks";
import { usePendingJobArchives } from "./useJobArchive";

export interface JobInSpace {
  job: Job;
  space: Space;
}

/**
 * Recent jobs across every space the person can reach, newest activity first: one `jobs.recent` call, whose
 * access the broker decides. A space stream event invalidates it (hooks.tsx), the interval covers the rest.
 */
export function useRecentJobs(limit: number, enabled = true) {
  const recent = useTool("jobs.recent", { limit }, { enabled, refetchInterval: 30_000 });
  const pending = usePendingJobArchives();
  const data = useMemo(() => {
    if (!recent.data || !pending.size) return recent.data;
    return { ...recent.data, items: recent.data.items.filter((job) => !pending.get(job.id)) };
  }, [recent.data, pending]);
  return { ...recent, data };
}

export function useAllJobs(spaces: readonly Space[], enabled = true, limit = 30) {
  const recent = useRecentJobs(limit, enabled);
  const items = useMemo(() => {
    const out: JobInSpace[] = [];
    for (const job of recent.data?.items ?? []) {
      const space = spaces.find((s) => s.id === job.spaceId);
      if (space && !job.archivedAt) out.push({ job, space });
    }
    return out;
  }, [recent.data, spaces]);
  return { items, pending: recent.isPending && enabled, error: recent.error, refetch: recent.refetch };
}
