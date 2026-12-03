import type { UsageBucket } from "@turnpanel/api";
import { Fragment, useState } from "react";
import { Link } from "react-router";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { dimensionNames, money, number } from "./model";

export function Breakdown({
  rows,
  details,
  total,
  group,
  second,
  drill,
}: {
  rows: UsageBucket[];
  details: UsageBucket[];
  total: number;
  group: string;
  second: string;
  drill(v: string, dimension?: string): void;
}) {
  const [sort, setSort] = useState<"cost" | "tokens" | "jobs" | "name">("cost");
  const [ascending, setAscending] = useState(false);
  const [expanded, setExpanded] = useState(new Set<string>());
  const sorted = [...rows].sort(
    (a, b) =>
      (sort === "name" ? a.name.localeCompare(b.name) : a.metrics[sort] - b.metrics[sort]) *
      (ascending ? 1 : -1),
  );
  const sortBy = (key: typeof sort) => {
    setAscending(key === sort ? !ascending : key === "name");
    setSort(key);
  };
  const toggle = (key: string) =>
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-ui">
        <caption className="sr-only">Usage by {group}. Costs are API estimates.</caption>
        <thead>
          <tr className="text-micro text-ink-muted">
            <th className="p-2">Rank</th>
            {(["name", "cost"] as const).map((k) => (
              <th key={k} aria-sort={sort === k ? (ascending ? "ascending" : "descending") : "none"}>
                <button type="button" onClick={() => sortBy(k)} className="p-2">
                  {k === "name" ? dimensionNames[group as keyof typeof dimensionNames] : "Cost"}
                </button>
              </th>
            ))}
            <th className="p-2">Share</th>
            {(["tokens", "jobs"] as const).map((k) => (
              <th key={k} aria-sort={sort === k ? (ascending ? "ascending" : "descending") : "none"}>
                <button type="button" className="p-2" onClick={() => sortBy(k)}>
                  {k === "tokens" ? "Tokens" : "Jobs"}
                </button>
              </th>
            ))}
            <th className="p-2">Avg / job</th>
            <th className="p-2">Trend</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <Fragment key={r.key}>
              <tr className={i % 2 ? "bg-well" : ""}>
                <td className="p-2 font-mono text-ink-subtle">{i + 1}</td>
                <td className="max-w-64 p-2">
                  <div className="flex items-center gap-2">
                    {second && (
                      <button
                        type="button"
                        aria-expanded={expanded.has(r.key)}
                        aria-label={`${expanded.has(r.key) ? "Collapse" : "Expand"} ${r.name}`}
                        onClick={() => toggle(r.key)}
                        className="size-7 shrink-0 rounded-sm hover:bg-wash coarse:size-11"
                      >
                        {expanded.has(r.key) ? "▾" : "▸"}
                      </button>
                    )}
                    {group === "harness" || (group === "model" && r.harness) ? (
                      <HarnessLogo
                        id={group === "model" ? (r.harness ?? r.key) : r.key}
                        label={r.name}
                        className="size-5"
                      />
                    ) : (
                      <span
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-wash text-micro"
                        aria-hidden="true"
                      >
                        {group === "user" ? r.name.slice(0, 1) : group === "space" ? "◈" : "▧"}
                      </span>
                    )}
                    {group === "job" && r.space ? (
                      <Link to={`/spaces/${r.space}/jobs/${r.key}`} className="text-splash-ink underline">
                        {r.name}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className="break-all text-left hover:underline"
                        onClick={() => drill(r.key)}
                      >
                        {r.name}
                      </button>
                    )}
                  </div>
                </td>
                <td className="p-2 font-mono">{money(r.metrics.cost)}</td>
                <td className="p-2">
                  <span className="font-mono text-micro">
                    {total ? ((r.metrics.cost / total) * 100).toFixed(1) : 0}%
                  </span>
                  <div className="mt-1 h-1 w-20 rounded-sm bg-wash">
                    <div
                      className="h-1 rounded-sm bg-splash"
                      style={{ width: `${total ? (r.metrics.cost / total) * 100 : 0}%` }}
                    />
                  </div>
                </td>
                <td className="p-2 font-mono">{number(r.metrics.tokens)}</td>
                <td className="p-2 font-mono">{number(r.metrics.jobs)}</td>
                <td className="p-2 font-mono">
                  {money(r.metrics.jobs ? r.metrics.cost / r.metrics.jobs : 0)}
                </td>
                <td className="p-2">
                  <Sparkline row={r} />
                </td>
              </tr>
              {second && expanded.has(r.key) && (
                <tr>
                  <td colSpan={8} className="bg-well px-8 py-3">
                    <table className="w-full text-micro">
                      <caption className="text-left font-semibold">
                        {dimensionNames[second as keyof typeof dimensionNames]} within {r.name}
                      </caption>
                      <thead>
                        <tr>
                          <th className="py-2 text-left">Name</th>
                          <th>Cost</th>
                          <th>Tokens</th>
                          <th>Jobs</th>
                        </tr>
                      </thead>
                      <tbody>
                        {details
                          .filter((child) => child.parent === r.key)
                          .map((child) => (
                            <tr key={child.key}>
                              <td className="py-2">
                                <button
                                  type="button"
                                  className="text-left hover:underline"
                                  onClick={() => drill(child.key, second)}
                                >
                                  {child.name}
                                </button>
                              </td>
                              <td className="text-center font-mono">{money(child.metrics.cost)}</td>
                              <td className="text-center font-mono">{number(child.metrics.tokens)}</td>
                              <td className="text-center font-mono">{number(child.metrics.jobs)}</td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={8} className="p-8 text-center text-ink-muted">
                No recorded usage matches these filters.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
function Sparkline({ row }: { row: UsageBucket }) {
  const max = Math.max(Number.EPSILON, ...row.trend.map((t) => t.cost));
  return (
    <svg
      viewBox="0 0 90 24"
      className="h-6 w-24"
      role="img"
      aria-label={
        row.trend.length ? row.trend.map((t) => `${t.day}: ${money(t.cost)}`).join(", ") : "No trend"
      }
    >
      <polyline
        fill="none"
        stroke="var(--color-primary)"
        strokeWidth="2"
        points={row.trend
          .map((t, i) => [(i / Math.max(1, row.trend.length - 1)) * 90, 23 - (t.cost / max) * 22].join(","))
          .join(" ")}
      />
    </svg>
  );
}
