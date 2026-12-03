import {
  ChevronDownIcon,
  ClockIcon,
  CommandLineIcon,
  CpuChipIcon,
  SignalIcon,
  Squares2X2Icon,
  StopCircleIcon,
} from "@heroicons/react/24/outline";
import { USAGE_WAIT_TASK } from "@turnpanel/api";
import { type ComponentType, type SVGProps, useId, useState } from "react";
import { Button } from "../design/button";
import { useVisibleNow } from "../design/visibility";
import { type BackgroundItem, dueIn, formatWait, itemKindWord, waitedFor, waitLabel } from "./background";

const ICON: Record<BackgroundItem["kind"], ComponentType<SVGProps<SVGSVGElement>>> = {
  shell: CommandLineIcon,
  monitor: SignalIcon,
  wakeup: ClockIcon,
  agent: CpuChipIcon,
  other: Squares2X2Icon,
};

/**
 * The chat's line for a job waiting in the background (jobs.md section 3, "Waiting in the background"), in the
 * heartbeat's place: a hollow aqua ring sending out a slow ripple, what the job waits for, and how long once the
 * wait is long. It opens into the list of what runs, each with a way to its call or job and Stop where the
 * harness can.
 */
export function BackgroundWait({
  items,
  open: openAt,
  onStop,
}: {
  items: readonly BackgroundItem[];
  /** Opens where an item started: its call in this chat, or a sub-agent's own job. */
  open?: ((item: BackgroundItem) => void) | undefined;
  /** Stops a task; absent where the person may not. */
  onStop?: ((item: BackgroundItem) => Promise<void>) | undefined;
}) {
  const now = useVisibleNow(true, 1000);
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const listId = useId();
  const label = waitLabel(items);
  const waited = waitedFor(items, now);
  const stop = (item: BackgroundItem) => {
    if (!onStop) return;
    setError(null);
    setStopping((s) => new Set(s).add(item.id));
    onStop(item).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "That task couldn't be stopped.");
      setStopping((s) => {
        const next = new Set(s);
        next.delete(item.id);
        return next;
      });
    });
  };
  return (
    <div className="min-w-0" role="status" aria-label={`${label}${waited ? `, for ${waited}` : ""}`}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((v) => !v)}
        className="flex h-7 max-w-full min-w-0 items-center gap-2 rounded-sm text-left text-ui text-ink-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-splash coarse:h-11"
      >
        <span aria-hidden="true" className="inline-flex size-5 shrink-0 items-center justify-center">
          <span className="background-wait-ring size-2.5 rounded-full" />
        </span>
        <span className="min-w-0 truncate" title={label}>
          {label}
        </span>
        {waited ? <span className="shrink-0 tabular-nums text-ink-subtle">· {waited}</span> : null}
        <ChevronDownIcon
          aria-hidden="true"
          className={`size-3.5 shrink-0 transition-transform duration-150 ${expanded ? "rotate-180" : ""}`}
        />
      </button>
      {expanded ? (
        <ul id={listId} aria-label="What this job is waiting for" className="mt-1 flex flex-col gap-1 pl-7">
          {items.map((item) => {
            const Icon = ICON[item.kind];
            const when =
              item.kind === "wakeup" && item.dueAt
                ? item.id === USAGE_WAIT_TASK
                  ? `Checks for usage ${dueIn(item.dueAt, now).replace("due now", "now")}`
                  : `Wakes ${dueIn(item.dueAt, now)}`
                : `Running for ${formatWait(now - Date.parse(item.since))}`;
            const busy = stopping.has(item.id);
            return (
              <li
                key={item.id}
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-sm bg-well px-2 py-1.5"
              >
                <Icon aria-hidden="true" className="size-4 shrink-0 text-ink-muted" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-ui text-ink" title={item.title}>
                    <span className="sr-only">{itemKindWord(item)}: </span>
                    {item.title}
                  </div>
                  {item.command && item.command !== item.title ? (
                    <div className="truncate font-mono text-micro text-ink-muted" title={item.command}>
                      {item.command}
                    </div>
                  ) : null}
                  <div className="text-micro tabular-nums text-ink-subtle">{when}</div>
                </div>
                <span className="flex shrink-0 items-center gap-1">
                  {openAt && (item.callId || item.jobId) ? (
                    <Button size="sm" variant="ghost" onClick={() => openAt(item)}>
                      {item.jobId ? "Open" : "Show call"}
                    </Button>
                  ) : null}
                  {onStop && item.stoppable ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={`Stop ${item.title}`}
                      onClick={() => stop(item)}
                    >
                      <StopCircleIcon aria-hidden="true" className="size-4" />
                      {busy ? "Stopping" : "Stop"}
                    </Button>
                  ) : null}
                </span>
              </li>
            );
          })}
          {error ? (
            <li role="alert" className="text-ui text-error-ink">
              {error}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
