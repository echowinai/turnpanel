import { ClockIcon, CommandLineIcon, SignalIcon } from "@heroicons/react/24/outline";
import type { Job, JobTask } from "@turnpanel/api";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { type DotLook, StatusDot } from "../design/status-dot";

const WORD: Record<JobTask["status"], string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

const DOT: Record<JobTask["status"], DotLook> = {
  running: "running",
  done: "none",
  failed: "failed",
  stopped: "none",
};

/** Where a task opens: the job, scrolled to the call that started it when the harness said which. */
export function taskPath(jobPath: string, task: Pick<JobTask, "callId">): string {
  return task.callId ? `${jobPath}?call=${encodeURIComponent(task.callId)}` : jobPath;
}

/**
 * A job's background tasks (`Job.tasks`), live: the space's job list, which the space stream keeps current, else
 * what the job page loaded.
 */
export function useJobTasks(
  spaceId: string,
  jobId: string,
  loaded: Pick<Job, "tasks"> | null | undefined,
): JobTask[] {
  const list = useTool("jobs.list", {}, { space: spaceId });
  const listed = list.data?.items.find((j) => j.id === jobId);
  return (listed ? listed.tasks : loaded?.tasks) ?? [];
}

/**
 * The background processes a job's harness runs (a shell command, a monitor, an internal task), listed in the job's
 * own view and nowhere in the sidebar (screens.md, "Sub-jobs"). Each opens the job at the call that started it.
 */
export function BackgroundTasks({ jobPath, tasks }: { jobPath: string; tasks: readonly JobTask[] }) {
  if (tasks.length === 0) return null;
  return (
    <section aria-label="Background tasks" className="flex flex-col gap-1 rounded-md bg-well p-2">
      <h2 className="px-2 pt-1 text-micro font-semibold text-ink-subtle">Background tasks</h2>
      <ul>
        {tasks.map((task) => {
          const ended = task.status !== "running";
          const Icon =
            task.kind === "monitor" ? SignalIcon : task.kind === "wakeup" ? ClockIcon : CommandLineIcon;
          return (
            <li key={task.taskId}>
              <Link
                to={taskPath(jobPath, task)}
                title={task.callId ? "Open at the call that started it" : undefined}
                data-task-id={task.taskId}
                className={`flex min-h-9 items-center gap-2 rounded-sm px-2 text-ui hover:bg-wash coarse:min-h-11 ${ended ? "opacity-60" : ""}`}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                <span className="min-w-0 flex-1 truncate">{task.title}</span>
                <StatusDot look={DOT[task.status]} small />
                <span className="shrink-0 text-micro text-ink-subtle">{WORD[task.status]}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
