import {
  ArrowTrendingUpIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  PauseCircleIcon,
} from "@heroicons/react/24/outline";
import type { OutcomeMeasurement, OutcomeSummary } from "@turnpanel/api";
import { useState } from "react";
import type { InspectTarget } from "./useDirectorData";

interface DirectorOutcomesStripProps {
  outcomes: readonly OutcomeSummary[];
  loading?: boolean | undefined;
  wide?: boolean | undefined;
  onInspect: (target: InspectTarget) => void;
}

export function outcomeProgressPct(
  o: Pick<OutcomeSummary, "baselineValue" | "currentValue" | "targetValue">,
): number {
  const span = o.targetValue - o.baselineValue;
  if (Math.abs(span) < 1e-9) return o.currentValue === o.targetValue ? 100 : 0;
  const pct = ((o.currentValue - o.baselineValue) / span) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function formatOutcomeNumber(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString();
  return Number(n.toFixed(2)).toLocaleString();
}

export function formatDelta(current: number, baseline: number): string {
  const diff = Number((current - baseline).toFixed(2));
  if (diff === 0) return "0";
  return `${diff > 0 ? "+" : ""}${formatOutcomeNumber(diff)}`;
}

export function measureModeLabel(mode: OutcomeSummary["measureMode"]): string {
  if (mode === "automation") return "Automation";
  if (mode === "manual") return "Manual check";
  return "Auto check";
}

export function autonomyLabel(autonomy: OutcomeSummary["autonomy"]): string {
  return autonomy === "bounded_auto" ? "Bounded auto" : "Ask per cycle";
}

function formatNextCheck(iso: string | null): string | null {
  if (!iso) return null;
  const diffMs = Date.parse(iso) - Date.now();
  if (Number.isNaN(diffMs)) return null;
  if (diffMs <= 60_000) return "due now";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `in ${hrs}h`;
  return `in ${Math.round(hrs / 24)}d`;
}

export function OutcomeSparkline({
  measurements,
  className = "h-5 w-16",
}: {
  measurements: readonly OutcomeMeasurement[];
  className?: string;
}) {
  if (measurements.length < 2) return null;
  const values = measurements.map((m) => m.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const w = 64;
  const h = 20;
  const pad = 2;
  const pts = values
    .map((v, i) => {
      const x = pad + (i / (values.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - min) / span) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const last = values[values.length - 1] ?? 0;
  const lastY = h - pad - ((last - min) / span) * (h - pad * 2);
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${w} ${h}`} className={`shrink-0 ${className}`}>
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
        className="text-accent"
      />
      <circle cx={w - pad} cy={lastY} r="2" className="fill-accent" />
    </svg>
  );
}

function outcomeStatusTone(status: OutcomeSummary["status"]): {
  label: string;
  tile: string;
  badge: string;
  bar: string;
  Icon: typeof ArrowTrendingUpIcon;
} {
  if (status === "achieved") {
    return {
      label: "Achieved",
      tile: "bg-accent/15 text-accent-deep",
      badge: "text-accent-deep",
      bar: "bg-accent",
      Icon: CheckCircleIcon,
    };
  }
  if (status === "paused") {
    return {
      label: "Paused",
      tile: "bg-warning/15 text-warning-ink",
      badge: "text-warning-ink",
      bar: "bg-warning",
      Icon: PauseCircleIcon,
    };
  }
  if (status === "missed") {
    return {
      label: "Missed",
      tile: "bg-danger/15 text-danger",
      badge: "text-danger",
      bar: "bg-danger",
      Icon: ExclamationTriangleIcon,
    };
  }
  return {
    label: "Active",
    tile: "bg-sky/15 text-sky",
    badge: "text-sky",
    bar: "bg-accent",
    Icon: ArrowTrendingUpIcon,
  };
}

/**
 * Compact Outcomes section mounted at the top of Director's Work tab once outcomes exist.
 * Uses flat Prism Substrate `bg-well` cards on `bg-sheet` with zero nested dark boxes.
 */
export function DirectorOutcomesStrip({
  outcomes,
  loading = false,
  wide = false,
  onInspect,
}: DirectorOutcomesStripProps) {
  const [collapsed, setCollapsed] = useState(false);

  if (loading || outcomes.length === 0) return null;

  const activeCount = outcomes.filter((o) => o.status === "active").length;

  return (
    <section aria-label="Outcomes" className="space-y-2">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
          className="inline-flex items-center gap-1.5 text-micro font-semibold text-ink-muted transition-colors hover:text-ink"
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={`size-3.5 text-ink-subtle transition-transform duration-[140ms] ${
              collapsed ? "-rotate-90" : ""
            }`}
          />
          <span>Outcomes</span>
          <span className="font-mono text-micro font-normal text-ink-subtle tabular-nums">
            {activeCount > 0 ? `${activeCount} active` : outcomes.length}
          </span>
        </button>
      </div>

      {!collapsed ? (
        <div className={wide ? "grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3" : "space-y-2"}>
          {outcomes.map((o) => {
            const tone = outcomeStatusTone(o.status);
            const StatusIcon = tone.Icon;
            const pct = outcomeProgressPct(o);
            const nextCheck = o.status === "active" ? formatNextCheck(o.nextCheckAt) : null;
            const delta = formatDelta(o.currentValue, o.baselineValue);
            const goalDelta = formatDelta(o.targetValue, o.baselineValue);
            return (
              <button
                key={o.id}
                type="button"
                onClick={() => onInspect({ kind: "outcome", outcomeId: o.id, title: o.title })}
                className="group flex w-full flex-col gap-2 rounded-md border border-line bg-well p-3 text-left transition-colors duration-[140ms] hover:border-line-strong hover:bg-wash"
              >
                <div className="flex items-start gap-2.5">
                  <span
                    className={`mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-sm ${tone.tile}`}
                  >
                    <StatusIcon aria-hidden="true" className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-ui font-medium text-ink">{o.title}</span>
                      <OutcomeSparkline measurements={o.recentMeasurements} />
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 whitespace-nowrap text-micro text-ink-muted">
                      <span className={`font-medium ${tone.badge}`}>{tone.label}</span>
                      <span aria-hidden="true" className="text-ink-subtle">
                        ·
                      </span>
                      <span className="font-mono text-ink tabular-nums">
                        {formatOutcomeNumber(o.currentValue)} / {formatOutcomeNumber(o.targetValue)}{" "}
                        {o.metricUnit}
                      </span>
                      <span className="font-mono text-ink-subtle tabular-nums">
                        ({delta} of {goalDelta})
                      </span>
                    </div>
                  </div>
                </div>

                {/* Flat 4px progress track */}
                <div className="h-1 w-full overflow-hidden rounded-full bg-wash">
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${tone.bar}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                {/* Single-line compact footer metadata */}
                <div className="flex items-center justify-between gap-2 text-micro text-ink-subtle">
                  <span className="min-w-0 truncate">
                    {o.latestCycle ? (
                      <>
                        <span className="font-medium text-ink-muted">Cycle {o.latestCycle.cycleNumber}</span>
                        <span className="mx-1">·</span>
                        <span>{o.latestCycle.status}</span>
                        <span className="mx-1">·</span>
                        <span>{o.latestCycle.hypothesis}</span>
                      </>
                    ) : (
                      <span>
                        {measureModeLabel(o.measureMode)} · {autonomyLabel(o.autonomy)}
                      </span>
                    )}
                  </span>
                  {nextCheck ? (
                    <span className="inline-flex shrink-0 items-center gap-1 font-mono tabular-nums">
                      <ClockIcon aria-hidden="true" className="size-3" />
                      {nextCheck}
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
