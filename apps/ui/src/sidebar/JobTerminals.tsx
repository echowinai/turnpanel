import { CommandLineIcon } from "@heroicons/react/24/outline";
import type { Job } from "@turnpanel/api";
import { Link } from "react-router";
import { useTool } from "../api/hooks";

export function useJobTerminals(job: Job) {
  const query = useTool(
    "terminal.list",
    {},
    { space: job.spaceId, enabled: !job.archivedAt, refetchInterval: 10_000 },
  );
  return {
    sessions: query.data?.items.filter((t) => t.jobId === job.id && t.running) ?? [],
    loading: query.isLoading,
  };
}

export function JobTerminals({ job }: { job: Job }) {
  const { sessions } = useJobTerminals(job);
  if (job.archivedAt || !sessions.length) return null;
  return (
    // A fieldset is min-content wide by default, so without min-w-0 a long title never truncates: the row outgrew
    // a narrow sidebar, its status wrapped ("Wai / inpu") and the list scrolled sideways.
    <fieldset
      className="ml-8 flex min-w-0 flex-col border-l border-edge pl-2"
      aria-label={`Terminals for ${job.title}`}
    >
      {sessions.map((s) => (
        <Link
          key={s.terminalId}
          to={`/spaces/${job.spaceId}/terminal?session=${encodeURIComponent(s.terminalId)}`}
          className="flex min-h-9 items-center gap-2 rounded-sm px-2 text-ui text-ink-muted hover:bg-wash hover:text-ink"
        >
          <CommandLineIcon aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{s.title ?? "Terminal"}</span>
          <span className="ml-auto shrink-0 whitespace-nowrap text-micro">
            {s.waiting ? "Waiting for input" : "Running"}
          </span>
          <span
            role="status"
            aria-label="Active terminal"
            className="size-1.5 shrink-0 rounded-full bg-accent"
          />
        </Link>
      ))}
    </fieldset>
  );
}
