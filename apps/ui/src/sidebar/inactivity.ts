import type { Job } from "@turnpanel/api";
import { useEffect } from "react";
import { useVisibleNow } from "../design/visibility";
import { personKey, usePersisted } from "../shell/persist";
import { isLive } from "./tree";

const JOB_INACTIVITY_MS = 5 * 24 * 60 * 60 * 1000;

export function useJobInactivity(personId: string, openJobId: string | undefined) {
  const [opened, setOpened] = usePersisted<Record<string, number>>(personKey(personId, "jobOpenTimes"), {});
  const now = useVisibleNow(true, 60_000);

  useEffect(() => {
    if (!openJobId) return;
    const at = Date.now();
    setOpened((prev) => ({
      ...Object.fromEntries(Object.entries(prev).filter(([, time]) => at - time < JOB_INACTIVITY_MS)),
      [openJobId]: at,
    }));
  }, [openJobId, setOpened]);

  return (job: Job) =>
    !job.archivedAt &&
    job.id !== openJobId &&
    !isLive(job) &&
    job.status !== "queued" &&
    job.status !== "paused_usage_limit" &&
    !job.tasks?.some((task) => task.status === "running") &&
    now - Math.max(Date.parse(job.updatedAt), opened[job.id] ?? 0) >= JOB_INACTIVITY_MS;
}
