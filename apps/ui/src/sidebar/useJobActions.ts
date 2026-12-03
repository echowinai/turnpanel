import { useQueryClient } from "@tanstack/react-query";
import type { Job } from "@turnpanel/api";
import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useToolMutation } from "../api/hooks";
import { toast } from "../design/toast";
import { useJobArchive } from "../jobs/useJobArchive";
import { spacePath } from "../spaces/sections";

type JobList = { items: Job[]; next?: string | null };

/**
 * The job row's actions, each one a tool call (`jobs.rename`, `jobs.archive`, `jobs.delete`, `jobs.compact`).
 * Rename and archive show at once and settle on the server's answer (v1's optimistic sidebar actions); a
 * refusal puts the row back, tints its status dot with the reason for a few seconds, and says it in a toast.
 */
export function useJobActions(spaceId: string, openJobId?: string) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const refresh = useCallback(() => {
    void client.invalidateQueries({ queryKey: ["tool", "jobs.list", spaceId] });
    void client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] });
    // Archiving or deleting a job takes it out of everyone's pins on the server.
    void client.invalidateQueries({ queryKey: ["tool", "jobs.pins", spaceId] });
  }, [client, spaceId]);

  const patch = useCallback(
    (jobId: string, change: (job: Job) => Job | null) => {
      client.setQueriesData<JobList | { pages: JobList[]; pageParams: unknown[] }>(
        { queryKey: ["tool", "jobs.list", spaceId] },
        (data) => {
          if (!data) return data;
          const apply = (page: JobList): JobList => ({
            ...page,
            items: page.items.flatMap((j) => {
              if (j.id !== jobId) return [j];
              const next = change(j);
              return next ? [next] : [];
            }),
          });
          return "pages" in data ? { ...data, pages: data.pages.map(apply) } : apply(data);
        },
      );
    },
    [client, spaceId],
  );

  const fail = useCallback((jobId: string, message: string, title: string) => {
    setErrors((prev) => ({ ...prev, [jobId]: message }));
    const old = timers.current.get(jobId);
    if (old) clearTimeout(old);
    timers.current.set(
      jobId,
      setTimeout(() => {
        timers.current.delete(jobId);
        setErrors(({ [jobId]: _gone, ...rest }) => rest);
      }, 4000),
    );
    toast({ title, body: message, tone: "error" });
  }, []);

  const renameTool = useToolMutation("jobs.rename", { space: spaceId });
  const archiveTool = useJobArchive();
  const deleteTool = useToolMutation("jobs.delete", { space: spaceId });
  const compactTool = useToolMutation("jobs.compact", { space: spaceId });

  const rename = useCallback(
    (job: Job, title: string) => {
      patch(job.id, (j) => ({ ...j, title }));
      renameTool.mutate(
        { jobId: job.id, title },
        {
          onSuccess: refresh,
          onError: (e) => {
            refresh();
            fail(job.id, e.message, "Couldn't rename the job");
          },
        },
      );
    },
    [patch, refresh, renameTool, fail],
  );

  const archive = useCallback(
    async function archive(job: Job, restore: boolean) {
      try {
        const saved = await archiveTool.mutateAsync({ space: spaceId, jobId: job.id, restore });
        if (!restore)
          toast({ title: "Job archived", action: { label: "Undo", run: () => archive(saved, true) } });
      } catch (e) {
        fail(job.id, (e as Error).message, restore ? "Couldn't restore the job" : "Couldn't archive the job");
      }
    },
    [archiveTool, fail, spaceId],
  );

  const remove = useCallback(
    (job: Job) => {
      deleteTool.mutate(
        { jobId: job.id },
        {
          onSuccess: () => {
            patch(job.id, () => null);
            refresh();
            if (job.id === openJobId) navigate(spacePath(spaceId));
          },
          onError: (e) => fail(job.id, e.message, "Couldn't delete the job"),
        },
      );
    },
    [deleteTool, patch, refresh, fail, navigate, openJobId, spaceId],
  );

  const compact = useCallback(
    (job: Job) => {
      compactTool.mutate(
        { jobId: job.id },
        { onError: (e) => fail(job.id, e.message, "Couldn't compact the job") },
      );
    },
    [compactTool, fail],
  );

  return { rename, archive, remove, compact, errors };
}
