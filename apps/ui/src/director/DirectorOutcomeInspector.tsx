import {
  ArrowPathIcon,
  ArrowTrendingUpIcon,
  CheckIcon,
  CommandLineIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { ErrorBlock, Outcome, RowsSkeleton } from "../design/kit";
import { Time } from "../design/time";
import {
  autonomyLabel,
  formatDelta,
  formatOutcomeNumber,
  measureModeLabel,
  OutcomeSparkline,
  outcomeProgressPct,
} from "./DirectorOutcomesStrip";
import { formatSpaceTitle, spaceEmoji } from "./topology-data";
import type { InspectTarget } from "./useDirectorData";

interface DirectorOutcomeInspectorProps {
  outcomeId: string;
  spaces: readonly Space[];
  paused: boolean;
  onSelect: (next: InspectTarget) => void;
  onAskDirector: (prompt: string) => void;
  onArchived?: (() => void) | undefined;
}

function formatCadence(minutes: number): string {
  if (minutes < 60) return `Every ${minutes}m`;
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? "Daily" : `Every ${days}d`;
  }
  if (minutes % 60 === 0) return `Every ${minutes / 60}h`;
  return `Every ${minutes}m`;
}

export function DirectorOutcomeInspector({
  outcomeId,
  spaces,
  paused,
  onSelect,
  onAskDirector,
  onArchived,
}: DirectorOutcomeInspectorProps) {
  const client = useQueryClient();
  const query = useTool("outcomes.get", { outcomeId }, { staleTime: 5_000, retry: false });
  const [loggingReading, setLoggingReading] = useState(false);
  const [readingValue, setReadingValue] = useState("");
  const [readingNote, setReadingNote] = useState("");

  const invalidate = () => {
    void client.invalidateQueries({ queryKey: ["tool", "outcomes.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "outcomes.get"] });
  };

  const update = useToolMutation("outcomes.update", { onSuccess: invalidate });
  const measure = useToolMutation("outcomes.measure", {
    onSuccess: () => {
      setLoggingReading(false);
      setReadingValue("");
      setReadingNote("");
      invalidate();
    },
  });
  const checkNow = useToolMutation("outcomes.checkNow", { onSuccess: invalidate });

  if (query.isPending) {
    return (
      <div className="p-4">
        <RowsSkeleton label="Loading outcome" rows={5} />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="p-4">
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }

  const outcome = query.data.outcome;
  const pct = outcomeProgressPct(outcome);
  const delta = formatDelta(outcome.currentValue, outcome.baselineValue);
  const goalDelta = formatDelta(outcome.targetValue, outcome.baselineValue);
  const isActive = outcome.status === "active";
  const isPaused = outcome.status === "paused";
  const spaceMap = new Map(spaces.map((s) => [s.id, s]));

  const submitReading = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Number(readingValue);
    if (!Number.isFinite(parsed)) return;
    measure.mutate({
      outcomeId: outcome.id,
      value: parsed,
      sourceKind: "manual",
      ...(readingNote.trim() ? { note: readingNote.trim() } : {}),
    });
  };

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-4 [scrollbar-gutter:stable]">
      {/* Progress hero */}
      <section className="space-y-3 rounded-md border border-line bg-well p-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-micro text-ink-muted">
              <span className="font-medium capitalize text-ink">{outcome.status}</span>
              <span aria-hidden="true">·</span>
              <span>{outcome.metricName}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{pct}%</span>
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-display text-xl font-semibold text-ink tabular-nums">
                {formatOutcomeNumber(outcome.currentValue)}
              </span>
              <span className="text-ui text-ink-muted">
                / {formatOutcomeNumber(outcome.targetValue)} {outcome.metricUnit}
              </span>
              <span className="font-mono text-micro text-accent-deep tabular-nums">
                ({delta} of {goalDelta})
              </span>
            </div>
          </div>
          <OutcomeSparkline measurements={outcome.recentMeasurements} className="h-8 w-24" />
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-wash">
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${
              outcome.status === "missed"
                ? "bg-danger"
                : outcome.status === "paused"
                  ? "bg-warning"
                  : "bg-accent"
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>

        <p className="text-ui text-ink-muted">{outcome.description}</p>

        {/* Action strip */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {isActive ? (
            <Button
              size="sm"
              variant="primary"
              disabled={paused || checkNow.isPending}
              onClick={() => checkNow.mutate({ outcomeId: outcome.id })}
            >
              <ArrowPathIcon aria-hidden="true" className="size-3.5" />
              {checkNow.isPending ? "Checking…" : "Check now"}
            </Button>
          ) : null}

          {isActive || isPaused ? (
            <Button
              size="sm"
              variant="neutral"
              disabled={update.isPending}
              onClick={() =>
                update.mutate({
                  outcomeId: outcome.id,
                  status: isActive ? "paused" : "active",
                })
              }
            >
              {isActive ? (
                <>
                  <PauseIcon aria-hidden="true" className="size-3.5" />
                  Pause
                </>
              ) : (
                <>
                  <PlayIcon aria-hidden="true" className="size-3.5" />
                  Resume
                </>
              )}
            </Button>
          ) : null}

          <Button
            size="sm"
            variant="neutral"
            onClick={() => {
              setReadingValue(String(outcome.currentValue));
              setLoggingReading((v) => !v);
            }}
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            Log reading
          </Button>

          {outcome.status !== "archived" ? (
            <button
              type="button"
              disabled={update.isPending}
              onClick={() =>
                update.mutate(
                  { outcomeId: outcome.id, status: "archived" },
                  { onSuccess: () => onArchived?.() },
                )
              }
              className="ml-auto text-micro text-ink-subtle transition-colors hover:text-ink disabled:opacity-40"
            >
              Archive
            </button>
          ) : null}
        </div>

        {checkNow.error ? <Outcome error={checkNow.error} /> : null}
        {update.error ? <Outcome error={update.error} /> : null}
        {measure.error ? <Outcome error={measure.error} /> : null}

        {loggingReading ? (
          <form onSubmit={submitReading} className="space-y-2 border-t border-line pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number"
                step="any"
                required
                aria-label={`Current ${outcome.metricName}`}
                placeholder={`Value (${outcome.metricUnit})`}
                value={readingValue}
                onChange={(e) => setReadingValue(e.target.value)}
                className={`${field} !h-8 w-36 font-mono tabular-nums`}
              />
              <input
                type="text"
                aria-label="Measurement note"
                placeholder="Note or source link (optional)"
                value={readingNote}
                onChange={(e) => setReadingNote(e.target.value)}
                className={`${field} !h-8 min-w-0 flex-1`}
              />
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="primary" type="submit" disabled={measure.isPending}>
                <CheckIcon aria-hidden="true" className="size-3.5" />
                {measure.isPending ? "Saving…" : "Save reading"}
              </Button>
              <Button size="sm" variant="neutral" type="button" onClick={() => setLoggingReading(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : null}
      </section>

      {/* Contract & Guardrails */}
      <section className="space-y-2.5 rounded-md border border-line bg-well p-3.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-micro font-semibold text-ink-muted">Contract & guardrails</h3>
          <button
            type="button"
            disabled={update.isPending}
            onClick={() =>
              update.mutate({
                outcomeId: outcome.id,
                autonomy: outcome.autonomy === "propose_each_cycle" ? "bounded_auto" : "propose_each_cycle",
              })
            }
            className="rounded-sm bg-wash px-2 py-0.5 text-micro font-medium text-ink transition-colors hover:bg-sheet disabled:opacity-40"
            title="Switch between asking before each experiment cycle and bounded autonomous execution"
          >
            {autonomyLabel(outcome.autonomy)}
          </button>
        </div>

        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-micro">
          <dt className="text-ink-subtle">Measurement</dt>
          <dd className="min-w-0 text-ink">
            <span className="font-medium">{measureModeLabel(outcome.measureMode)}</span>
            <span className="mx-1 text-ink-subtle">·</span>
            <span className="text-ink-muted">{outcome.measureSpec}</span>
          </dd>

          <dt className="text-ink-subtle">Cadence</dt>
          <dd className="text-ink-muted">
            {formatCadence(outcome.checkIntervalMinutes)}
            {outcome.nextCheckAt ? (
              <>
                {" · next "}
                <Time iso={outcome.nextCheckAt} />
              </>
            ) : null}
          </dd>

          <dt className="text-ink-subtle">Boundaries</dt>
          <dd className="text-ink-muted">{outcome.boundaries}</dd>

          {outcome.spaceIds.length > 0 ? (
            <>
              <dt className="text-ink-subtle">Spaces</dt>
              <dd className="flex flex-wrap gap-1.5">
                {outcome.spaceIds.map((id) => {
                  const sp = spaceMap.get(id);
                  const label = sp ? formatSpaceTitle(sp.name, spaceEmoji(sp)) : id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onSelect({ kind: "space", spaceId: id, spaceName: sp?.name ?? id })}
                      className="rounded-xs bg-wash px-1.5 py-0.5 text-micro text-ink hover:underline"
                    >
                      {label}
                    </button>
                  );
                })}
              </dd>
            </>
          ) : null}

          {outcome.deadlineAt ? (
            <>
              <dt className="text-ink-subtle">Deadline</dt>
              <dd className="text-ink-muted">
                <Time iso={outcome.deadlineAt} />
              </dd>
            </>
          ) : null}

          {outcome.budgetUsd !== null ? (
            <>
              <dt className="text-ink-subtle">Budget cap</dt>
              <dd className="font-mono text-ink-muted tabular-nums">${outcome.budgetUsd}</dd>
            </>
          ) : null}

          {outcome.context ? (
            <>
              <dt className="text-ink-subtle">Context</dt>
              <dd className="whitespace-pre-wrap text-ink-muted">{outcome.context}</dd>
            </>
          ) : null}
        </dl>
      </section>

      {/* Experiment Cycles */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-micro font-semibold text-ink-muted">
            Experiment cycles{" "}
            <span className="font-mono font-normal text-ink-subtle tabular-nums">
              {outcome.cycles.length}
            </span>
          </h3>
        </div>
        {outcome.cycles.length === 0 ? (
          <div className="rounded-md border border-line bg-well p-3 text-ui text-ink-muted">
            No experiment cycles logged yet. Ask Director to propose Cycle 1 or click Check now.
          </div>
        ) : (
          <div className="space-y-2">
            {outcome.cycles.map((c) => {
              const targetSpace = c.spaceId ? spaceMap.get(c.spaceId) : undefined;
              const impact =
                c.beforeValue !== null && c.afterValue !== null
                  ? formatDelta(c.afterValue, c.beforeValue)
                  : null;
              return (
                <div key={c.id} className="space-y-2 rounded-md border border-line bg-well p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-micro">
                      <ArrowTrendingUpIcon aria-hidden="true" className="size-3.5 text-accent" />
                      <span className="font-semibold text-ink">Cycle {c.cycleNumber}</span>
                      <span className="text-ink-subtle">·</span>
                      <span className="capitalize text-ink-muted">{c.status}</span>
                      {impact !== null ? (
                        <span className="font-mono text-accent-deep tabular-nums">
                          ({impact} {outcome.metricUnit})
                        </span>
                      ) : null}
                    </div>
                    <Time iso={c.createdAt} className="text-micro text-ink-subtle" />
                  </div>

                  <p className="text-ui font-medium text-ink">{c.hypothesis}</p>
                  <p className="whitespace-pre-wrap text-micro text-ink-muted">{c.plan}</p>

                  {c.learnings ? (
                    <p className="border-t border-line pt-2 text-micro text-ink">
                      <span className="font-medium text-ink-muted">Learnings: </span>
                      {c.learnings}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {c.status === "proposed" ? (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={paused}
                        onClick={() =>
                          onAskDirector(
                            `I approve Cycle ${c.cycleNumber} ("${c.hypothesis}") for outcome "${outcome.title}" (${outcome.id}). Go ahead and start the experiment, mark cycle ${c.id} active, and link any jobs you create.`,
                          )
                        }
                      >
                        <PlayIcon aria-hidden="true" className="size-3.5" />
                        Approve & start
                      </Button>
                    ) : null}

                    {c.jobIds.map((jobId) =>
                      c.spaceId ? (
                        <button
                          key={jobId}
                          type="button"
                          onClick={() =>
                            onSelect({
                              kind: "job",
                              spaceId: c.spaceId as string,
                              spaceName: targetSpace?.name ?? c.spaceId ?? undefined,
                              jobId,
                              title: `Cycle ${c.cycleNumber} job`,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-xs bg-wash px-2 py-0.5 font-mono text-micro text-ink hover:underline"
                        >
                          <CommandLineIcon aria-hidden="true" className="size-3" />
                          {jobId.slice(0, 12)}
                        </button>
                      ) : null,
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Measurement History */}
      <section className="space-y-2">
        <h3 className="px-0.5 text-micro font-semibold text-ink-muted">
          Measurements{" "}
          <span className="font-mono font-normal text-ink-subtle tabular-nums">
            {outcome.measurements.length}
          </span>
        </h3>
        <div className="divide-y divide-line rounded-md border border-line bg-well">
          {outcome.measurements.map((m) => (
            <div key={m.id} className="flex items-start justify-between gap-3 px-3 py-2 text-micro">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono font-medium text-ink tabular-nums">
                    {formatOutcomeNumber(m.value)} {outcome.metricUnit}
                  </span>
                  {m.delta !== 0 ? (
                    <span
                      className={`font-mono tabular-nums ${
                        m.delta > 0 ? "text-accent-deep" : "text-warning-ink"
                      }`}
                    >
                      ({m.delta > 0 ? "+" : ""}
                      {formatOutcomeNumber(m.delta)})
                    </span>
                  ) : null}
                  <span className="text-ink-subtle">{m.sourceKind}</span>
                </div>
                {m.note ? <p className="mt-0.5 text-ink-muted">{m.note}</p> : null}
              </div>
              <Time iso={m.recordedAt} className="shrink-0 text-ink-subtle" />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
