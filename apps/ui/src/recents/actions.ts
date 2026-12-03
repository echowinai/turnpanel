import { useQueryClient } from "@tanstack/react-query";
import type { Job } from "@turnpanel/api";
import { useMemo } from "react";
import { useApi } from "../api/hooks";
import { useJobArchive } from "../jobs/useJobArchive";

/** What the Recent card can do to a job it lists. Each is one registry tool, called in the job's own space. */
export interface JobActions {
  rename: (job: Pick<Job, "id" | "spaceId">, title: string) => Promise<void>;
  archive: (job: Pick<Job, "id" | "spaceId">, archived: boolean) => Promise<void>;
  archiveMany: (jobs: Pick<Job, "id" | "spaceId">[], restore: boolean) => Promise<void>;
  remove: (job: Pick<Job, "id" | "spaceId">) => Promise<void>;
  compact: (job: Pick<Job, "id" | "spaceId">) => Promise<void>;
}

/**
 * Recents spans spaces, so the space is passed per call rather than fixed at hook time (`useToolMutation`).
 * Every action refreshes the job lists the card and the space panel read.
 */
export function useJobActions(): JobActions {
  const api = useApi();
  const client = useQueryClient();
  const { mutateAsync: archiveJob } = useJobArchive();
  return useMemo(() => {
    const refresh = () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["tool", "jobs.list"] }),
        client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] }),
        // Archiving or deleting a job also takes it out of the pins.
        client.invalidateQueries({ queryKey: ["tool", "jobs.pins"] }),
      ]).then(() => undefined);
    return {
      rename: async (job, title) => {
        await api.callTool("jobs.rename", { jobId: job.id, title }, { space: job.spaceId });
        await refresh();
      },
      archive: async (job, archived) => {
        await archiveJob({ space: job.spaceId, jobId: job.id, restore: !archived });
      },
      archiveMany: async (jobs, restore) => {
        const first = jobs[0];
        if (!first) return;
        await archiveJob({ space: first.spaceId, jobIds: jobs.map((j) => j.id), restore });
      },
      remove: async (job) => {
        await api.callTool("jobs.delete", { jobId: job.id }, { space: job.spaceId });
        await refresh();
      },
      compact: async (job) => {
        await api.callTool("jobs.compact", { jobId: job.id }, { space: job.spaceId });
        await refresh();
      },
    };
  }, [api, client, archiveJob]);
}
