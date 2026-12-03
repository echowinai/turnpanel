import {
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  CommandLineIcon,
  SignalIcon,
} from "@heroicons/react/24/outline";
import { useQueries } from "@tanstack/react-query";
import type { automationTools, Space } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useApi, useTool } from "../api/hooks";
import { isLive, jobPath, RUN_WORD, runWord, TRIGGER_WORD } from "../automations/words";
import { EmptyState, ErrorBlock, RowsSkeleton, Select } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";

type Run = automationTools.AutomationRunView;

/** One run in the feed, with what the person needs to read it: whose it was, what kind of work, in which space. */
export interface RunEntry {
  run: Run;
  spaceId: string;
  spaceName: string;
  automation: string;
  kind: "job" | "program" | "unknown";
}

/** What kind of work a run was: the label on its row. */
export const RUN_KIND_LABEL: Record<RunEntry["kind"], string> = {
  job: "Job run",
  program: "Program run",
  unknown: "Run",
};

export const ANY = "any";

/** Pure, so the filter is testable without React. */
export function filterRuns(entries: readonly RunEntry[], status: string): RunEntry[] {
  return status === ANY ? [...entries] : entries.filter((e) => e.run.status === status);
}

const STATUS_OPTIONS = [
  { value: ANY, label: "Any status" },
  ...Object.entries(RUN_WORD).map(([value, w]) => ({ value, label: w.word })),
];

function RunRow({ e, showSpace }: { e: RunEntry; showSpace: boolean }) {
  const w = runWord(e.run.status);
  const live = isLive(e.run.status);
  const Icon = e.kind === "program" ? CommandLineIcon : BoltIcon;
  return (
    <li
      data-run-id={e.run.id}
      data-run-status={e.run.status}
      className="flex min-h-14 items-center gap-3 rounded-sm px-3 py-2 hover:bg-wash"
    >
      <StatusDot look={w.dot} />
      <Icon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle" />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-ui">
          <span className="truncate font-medium text-ink">{e.automation}</span>
          <span className="text-micro text-ink-subtle">{RUN_KIND_LABEL[e.kind]}</span>
          <span
            className={`text-micro ${e.run.status === "failed" || e.run.status === "timed_out" ? "text-error-ink" : "text-ink-muted"}`}
          >
            {w.word}
          </span>
        </p>
        <p className="truncate text-micro text-ink-subtle">
          {TRIGGER_WORD[e.run.trigger ?? ""] ?? "Started"}
          {showSpace ? ` · ${e.spaceName}` : ""}
          {e.run.reason ? ` · ${e.run.reason}` : ""}
        </p>
      </div>
      <Time iso={e.run.endedAt ?? e.run.startedAt} className="w-24 shrink-0 text-right" />
      {e.run.jobId ? (
        <Link
          to={jobPath(e.spaceId, e.run.jobId)}
          className={buttonLinkClass("ghost", "sm")}
          title={live ? "Watch this run live" : "Open the job"}
        >
          {live ? (
            <SignalIcon aria-hidden="true" className="size-4" />
          ) : (
            <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
          )}
          <span className="max-sm:hidden">{live ? "Watch live" : "Open job"}</span>
        </Link>
      ) : null}
    </li>
  );
}

/**
 * Run activity (v1's Activity page): every run the space's automations started, newest first, with a status
 * filter and a scope: this space, or every space the person can see. A run that made a job opens it, or
 * watches it live while it is going.
 */
export function RunsFeed({ space }: { space: Space }) {
  const api = useApi();
  const [all, setAll] = useState(false);
  const [status, setStatus] = useState(ANY);
  const spaces = useTool("spaces.list", {}, { enabled: all });
  const scope: Space[] = all ? (spaces.data?.items ?? []) : [space];
  const results = useQueries({
    queries: scope.flatMap((s) => [
      {
        queryKey: ["tool", "automations.runs", s.id, "feed"],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          api.callTool("automations.runs", { includeOutput: false, limit: 50 }, { space: s.id, signal }),
      },
      {
        queryKey: ["tool", "automations.list", s.id, "feed"],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          api.callTool("automations.list", {}, { space: s.id, signal }),
      },
    ]),
  });
  const pending = (all && spaces.isPending) || results.some((r) => r.isPending);
  const entries: RunEntry[] = scope
    .flatMap((s, i) => {
      const runs = results[i * 2]?.data as { items: Run[] } | undefined;
      const autos = results[i * 2 + 1]?.data as { items: automationTools.AutomationView[] } | undefined;
      return (runs?.items ?? []).map((run): RunEntry => {
        const a = autos?.items.find((x) => x.id === run.automationId);
        return {
          run,
          spaceId: s.id,
          spaceName: s.name,
          automation: a?.name ?? "Deleted automation",
          kind: a?.actionType ?? "unknown",
        };
      });
    })
    .sort((x, y) => y.run.startedAt.localeCompare(x.run.startedAt));
  const visible = filterRuns(entries, status);
  const failed = results.filter((r) => r.isError).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          size="sm"
          width="w-44"
          label="Spaces"
          value={all ? "all" : "this"}
          onValueChange={(v) => setAll(v === "all")}
          options={[
            { value: "this", label: "This space" },
            { value: "all", label: "Show all" },
          ]}
        />
        <Select
          size="sm"
          width="w-44"
          label="Status"
          value={status}
          onValueChange={setStatus}
          options={STATUS_OPTIONS}
        />
        <span className="ml-auto font-mono text-micro text-ink-subtle">
          {visible.length}/{entries.length}
        </span>
      </div>
      {all && spaces.isError ? (
        <ErrorBlock error={spaces.error} onRetry={() => void spaces.refetch()} />
      ) : pending ? (
        <RowsSkeleton label="Loading runs" rows={5} />
      ) : (
        <>
          {failed > 0 ? (
            <p role="alert" className="text-ui text-warning-ink">
              {failed > 1 ? "Some runs couldn't be loaded." : "One list couldn't be loaded."} The rest is
              shown.
            </p>
          ) : null}
          {visible.length === 0 ? (
            <EmptyState title={entries.length === 0 ? "No runs yet" : "No runs with that status"}>
              {entries.length === 0
                ? "Runs of this space's automations show up here, with the job each one made."
                : "Choose another status to see the rest."}
            </EmptyState>
          ) : (
            <ul aria-label="Runs" className="flex flex-col">
              {visible.map((e) => (
                <RunRow key={`${e.spaceId}-${e.run.id}`} e={e} showSpace={all} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
