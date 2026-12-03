import type { UsageBucket, UsageMetrics } from "@turnpanel/api";
import { useState } from "react";
import { money, number } from "./model";

// Existing theme tokens keep charts legible in both themes. Dash patterns and labels supplement colour.
const colors = [
  "var(--color-primary)",
  "var(--color-accent-deep)",
  "var(--color-warning-ink)",
  "var(--color-ink-muted)",
];
export type Metric = "cost" | "tokens" | "output" | "jobs";
export const metricValue = (m: UsageMetrics, metric: Metric) => m[metric];
export function TimeChart({
  rows,
  metric,
  onFilter,
}: {
  rows: UsageBucket[];
  metric: Metric;
  onFilter(key: string): void;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const days = [...new Set(rows.map((r) => r.key))].sort();
  const series = [...new Set(rows.map((r) => r.parent ?? "Total"))];
  const totals = days.map((day) =>
    rows.filter((r) => r.key === day).reduce((n, r) => n + metricValue(r.metrics, metric), 0),
  );
  const max = Math.max(Number.EPSILON, ...totals);
  const width = 900;
  const height = 210;
  const fmt = metric === "cost" ? money : number;
  const selected = hover ?? days.at(-1);
  return (
    <div className="flex flex-col gap-3">
      <svg
        viewBox={`0 0 ${width} ${height + 25}`}
        role="img"
        aria-label={`${metric} by day. ${days.length} days, ${series.length} series. Values are available in the daily data table.`}
        className="w-full min-w-0"
      >
        <title>Daily usage</title>
        {days.map((day, i) => {
          let bottom = height;
          const barWidth = width / Math.max(1, days.length);
          return (
            <g key={day}>
              {rows
                .filter((r) => r.key === day)
                .map((row) => {
                  const h = (metricValue(row.metrics, metric) / max) * (height - 10);
                  bottom -= h;
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: SVG chart marks need keyboard activation; HTML buttons cannot be children of an SVG.
                    <rect
                      key={row.parent}
                      x={i * barWidth + 2}
                      y={bottom}
                      width={Math.max(1, barWidth - 4)}
                      height={Math.max(0, h)}
                      fill={colors[series.indexOf(row.parent ?? "Total") % colors.length]}
                      stroke="var(--color-sheet)"
                      strokeWidth="1"
                      tabIndex={0}
                      role="button"
                      aria-label={`${day}, ${row.parent}: ${fmt(metricValue(row.metrics, metric))}`}
                      onMouseEnter={() => setHover(day)}
                      onFocus={() => setHover(day)}
                      onClick={() => onFilter(row.parent ?? "")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onFilter(row.parent ?? "");
                        }
                      }}
                    >
                      <title>
                        {day} · {row.parent}: {fmt(metricValue(row.metrics, metric))} · Total:{" "}
                        {fmt(totals[i] ?? 0)}
                      </title>
                    </rect>
                  );
                })}
              {(i === 0 || i === days.length - 1 || i === Math.floor(days.length / 2)) && (
                <text
                  x={i * barWidth + barWidth / 2}
                  y={height + 20}
                  textAnchor="middle"
                  fill="var(--color-ink-subtle)"
                  fontSize="12"
                >
                  {day.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="min-h-12 rounded-md bg-well px-3 py-2 text-micro" aria-live="polite">
        {selected ? (
          <>
            <strong>{selected}</strong> · Total {fmt(totals[days.indexOf(selected)] ?? 0)}
            <div className="flex flex-wrap gap-x-4">
              {rows
                .filter((r) => r.key === selected)
                .map((r) => (
                  <span key={r.parent}>
                    {r.parent}: {fmt(metricValue(r.metrics, metric))}
                  </span>
                ))}
            </div>
          </>
        ) : (
          "No recorded usage in this period."
        )}
      </div>
      <details>
        <summary className="cursor-pointer text-micro text-ink-muted">Daily data and cache hit rate</summary>
        <div className="max-h-64 overflow-auto">
          <table className="w-full text-left text-micro">
            <thead>
              <tr>
                <th>Day</th>
                <th>Series</th>
                <th>{metric}</th>
                <th>Cache hit %</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.key}-${r.parent}`}>
                  <td>{r.key}</td>
                  <td>{r.parent}</td>
                  <td>{fmt(metricValue(r.metrics, metric))}</td>
                  <td>{r.metrics.cacheHitRate.toFixed(1)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
export function CostBar({
  title,
  rows,
  onFilter,
}: {
  title: string;
  rows: UsageBucket[];
  onFilter?: (key: string) => void;
}) {
  const total = rows.reduce((n, r) => n + r.metrics.cost, 0);
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-lg bg-well p-4">
      <h2 className="text-ui font-semibold">{title}</h2>
      <div
        className="flex h-5 overflow-hidden rounded-sm"
        role="img"
        aria-label={rows.map((r) => `${r.name}: ${money(r.metrics.cost)}`).join(", ")}
      >
        {rows.map((r, i) => (
          <div
            key={r.key}
            style={{
              width: `${total ? (r.metrics.cost / total) * 100 : 0}%`,
              background: colors[i % colors.length],
            }}
            title={`${r.name}: ${money(r.metrics.cost)}`}
          />
        ))}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-micro">
        {rows
          .filter((r) => r.metrics.cost > 0)
          .map((r, i) => (
            <div key={r.key} className="flex flex-wrap justify-between gap-x-2">
              <dt>
                <button
                  type="button"
                  onClick={() => onFilter?.(r.key)}
                  disabled={!onFilter}
                  className="text-left"
                >
                  <span aria-hidden="true" style={{ color: colors[i % colors.length] }}>
                    ●{" "}
                  </span>
                  {r.name}
                </button>
              </dt>
              <dd className="font-mono">{money(r.metrics.cost)}</dd>
            </div>
          ))}
      </dl>
      {!total && <p className="text-micro text-ink-muted">No priced usage recorded.</p>}
    </section>
  );
}

export function CacheChart({ rows }: { rows: UsageBucket[] }) {
  const days = new Map<string, { input: number; read: number }>();
  for (const r of rows) {
    const old = days.get(r.key) ?? { input: 0, read: 0 };
    days.set(r.key, {
      input:
        old.input + r.metrics.input + r.metrics.cacheWrite + r.metrics.cacheWrite5m + r.metrics.cacheWrite1h,
      read: old.read + r.metrics.cacheRead,
    });
  }
  const rates = [...days]
    .sort()
    .map(([day, v]) => ({ day, rate: v.input + v.read ? (v.read / (v.input + v.read)) * 100 : 0 }));
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-ui font-medium">Cache hit rate over time</h3>
      <svg
        viewBox="0 0 900 90"
        role="img"
        className="h-24 w-full"
        aria-label={rates.map((r) => `${r.day}: ${r.rate.toFixed(1)}%`).join(", ") || "No cache readings"}
      >
        <title>Cache hit rate by day</title>
        <text x="0" y="12" fill="var(--color-ink-subtle)" fontSize="12">
          100%
        </text>
        <text x="0" y="84" fill="var(--color-ink-subtle)" fontSize="12">
          0%
        </text>
        <polyline
          fill="none"
          stroke="var(--color-accent-deep)"
          strokeWidth="2"
          points={rates
            .map((r, i) => [45 + (i / Math.max(1, rates.length - 1)) * 850, 80 - r.rate * 0.72].join(","))
            .join(" ")}
        />
        {rates.map((r, i) => (
          <circle
            key={r.day}
            cx={45 + (i / Math.max(1, rates.length - 1)) * 850}
            cy={80 - r.rate * 0.72}
            r="3"
            fill="var(--color-accent-deep)"
          >
            <title>
              {r.day}: {r.rate.toFixed(1)}%
            </title>
          </circle>
        ))}
      </svg>
    </section>
  );
}
