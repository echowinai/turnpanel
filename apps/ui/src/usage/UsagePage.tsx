import { InformationCircleIcon } from "@heroicons/react/16/solid";
import { type UsageMetrics, type UsageResult, usageDimensions } from "@turnpanel/api";
import { useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { useTool } from "../api/hooks";
import { Button } from "../design/button";
import { Labeled as Field, Page, Loaded as QueryState, Select } from "../design/kit";
import { DirectorUsageSummary } from "../director/DirectorUsage";
import { HarnessLogo } from "../harnesses/HarnessLogo";
import { Breakdown } from "./Breakdown";
import { CacheChart, CostBar, type Metric, TimeChart } from "./Charts";
import {
  dimensionNames,
  exportUsage,
  filterDimensions,
  money,
  number,
  presetRange,
  queryFromUrl,
} from "./model";

const inputClass =
  "min-h-9 min-w-0 rounded-sm bg-well px-3 py-2 text-ui text-ink focus-visible:outline-2 focus-visible:outline-splash";
const typeNames: Record<string, string> = {
  input: "Uncached input",
  cacheRead: "Cache read",
  cacheWrite: "Cache write",
  cacheWrite5m: "Cache write (5 min)",
  cacheWrite1h: "Cache write (1 hour)",
  output: "Output",
  toolCalls: "Tool calls",
  webSearchCalls: "Web searches",
  reported: "Reported cost (type unknown)",
};

export function UsagePage() {
  const { spaceId } = useParams();
  const [params, setParams] = useSearchParams();
  const parsed = useMemo(() => {
    try {
      return { input: queryFromUrl(params, spaceId), error: null };
    } catch {
      return {
        input: null,
        error: "Choose complete UTC hours, a range of at most 366 days and a supported breakdown.",
      };
    }
  }, [params, spaceId]);
  const query = useTool("usage.query", parsed.input ?? queryFromUrl(new URLSearchParams(), spaceId), {
    enabled: !!parsed.input,
    refetchInterval: (q) => (q.state.data?.backfillPending ? 2000 : 60000),
  });
  const update = (values: Record<string, string>) =>
    setParams((old) => {
      const next = new URLSearchParams(old);
      for (const [k, v] of Object.entries(values))
        if (v) next.set(k, v);
        else next.delete(k);
      if (!next.has("from")) {
        const range = presetRange("30d");
        next.set("from", range.from);
        next.set("to", range.to);
      }
      return next;
    });
  const group = parsed.input?.groupBy ?? "model";
  const drill = (key: string, dimension: string = group) => {
    if (["day", "week", "month"].includes(dimension)) {
      const from = new Date(dimension === "month" ? key + "-01T00:00:00.000Z" : key + "T00:00:00.000Z");
      if (!Number.isFinite(from.getTime())) return;
      const to = new Date(from);
      if (dimension === "month") to.setUTCMonth(to.getUTCMonth() + 1);
      else to.setUTCDate(to.getUTCDate() + (dimension === "week" ? 7 : 1));
      update({ from: from.toISOString(), to: to.toISOString(), period: "custom" });
      return;
    }
    if (key === "__other__" || ["day", "week", "month", "tokenType"].includes(dimension)) return;
    update({ [dimension]: key });
  };
  return (
    <Page
      title="Usage observability"
      description="Token usage and estimated API cost. Members see their own usage; organization admins see all members."
    >
      {!spaceId && (
        <DirectorUsageSummary
          filter={params.get("space") ?? undefined}
          onFilter={(space) => update({ space })}
        />
      )}
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Period">
          <Select
            label="Period"
            value={params.get("period") ?? "30d"}
            onValueChange={(p) => update({ ...presetRange(p), period: p })}
            options={[
              { value: "24h", label: "Last 24 hours" },
              { value: "7d", label: "Last 7 days" },
              { value: "30d", label: "Last 30 days" },
              { value: "90d", label: "Last 90 days" },
              { value: "month", label: "This month" },
              { value: "custom", label: "Custom" },
            ]}
          />
        </Field>
        <Field label="From (UTC)">
          <input
            className={inputClass}
            type="datetime-local"
            step="3600"
            value={(parsed.input?.from ?? params.get("from") ?? "").slice(0, 16)}
            onChange={(e) => {
              if (e.target.value)
                update({ from: new Date(`${e.target.value}:00.000Z`).toISOString(), period: "custom" });
            }}
          />
        </Field>
        <Field label="To (UTC)">
          <input
            className={inputClass}
            type="datetime-local"
            step="3600"
            value={(parsed.input?.to ?? params.get("to") ?? "").slice(0, 16)}
            onChange={(e) => {
              if (e.target.value)
                update({ to: new Date(`${e.target.value}:00.000Z`).toISOString(), period: "custom" });
            }}
          />
        </Field>
        <Button onClick={() => void query.refetch()} disabled={query.isFetching}>
          Refresh
        </Button>
      </div>
      <details className="rounded-lg bg-well p-4">
        <summary className="cursor-pointer text-ui font-medium">
          Filters{" "}
          {Object.keys(parsed.input?.filters ?? {}).length
            ? `(${Object.keys(parsed.input?.filters ?? {}).length})`
            : ""}
        </summary>
        <form
          className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            update(Object.fromEntries(filterDimensions.map((d) => [d, String(data.get(d) ?? "")])));
          }}
        >
          {filterDimensions.map((d) => (
            <Field key={d} label={dimensionNames[d]}>
              <input
                name={d}
                defaultValue={(parsed.input?.filters as Record<string, string> | undefined)?.[d] ?? ""}
                key={params.get(d) ?? ""}
                disabled={d === "space" && !!spaceId}
                className={inputClass}
                placeholder="Any"
              />
            </Field>
          ))}
          <Button type="submit">Apply filters</Button>
          <Button
            type="button"
            onClick={() =>
              update(
                Object.fromEntries(
                  filterDimensions.filter((d) => !(d === "space" && spaceId)).map((d) => [d, ""]),
                ),
              )
            }
          >
            Clear filters
          </Button>
        </form>
      </details>
      {parsed.error ? (
        <p role="alert">{parsed.error}</p>
      ) : (
        <QueryState query={query} label="Usage">
          {() => null}
        </QueryState>
      )}
      {query.data && !parsed.error && (
        <Dashboard
          data={query.data}
          group={group}
          second={params.get("secondDimension") ?? ""}
          onGroup={(groupBy) => update({ groupBy, secondDimension: "" })}
          onSecond={(secondDimension) => update({ secondDimension })}
          drill={drill}
          onSpeed={(speed) => update({ speed })}
          stackBy={parsed.input?.stackBy ?? "harness"}
          onStack={(stackBy) => update({ stackBy })}
          chartDrill={(key) => drill(key, parsed.input?.stackBy ?? "harness")}
        />
      )}
    </Page>
  );
}

function Dashboard({
  data,
  group,
  second,
  onGroup,
  onSecond,
  drill,
  onSpeed,
  stackBy,
  onStack,
  chartDrill,
}: {
  data: UsageResult;
  group: string;
  second: string;
  onGroup(v: string): void;
  onSecond(v: string): void;
  drill(v: string, dimension?: string): void;
  onSpeed(v: string): void;
  stackBy: string;
  onStack(v: string): void;
  chartDrill(v: string): void;
}) {
  const [metric, setMetric] = useState<Metric>("cost");
  const exportFile = (format: "csv" | "json") => {
    const url = URL.createObjectURL(
      new Blob([exportUsage(data, format)], {
        type: format === "csv" ? "text/csv;charset=utf-8" : "application/json",
      }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `usage-${data.from.slice(0, 10)}.${format}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const cards: { label: string; key: keyof UsageMetrics; format?: (n: number) => string }[] = [
    { label: "Jobs", key: "jobs" },
    { label: "Processed tokens", key: "tokens" },
    { label: "Cached input", key: "cacheRead" },
    { label: "Uncached input", key: "input" },
    { label: "Output", key: "output" },
    { label: "Reasoning", key: "reasoning" },
    { label: "Cache savings", key: "savings", format: money },
    { label: "Cache hit rate", key: "cacheHitRate", format: (n) => `${n.toFixed(1)}%` },
  ];
  return (
    <>
      <section className="flex flex-col gap-5 rounded-lg bg-well p-5 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-micro text-ink-muted">Total estimated cost</p>
            <p className="font-display text-display font-semibold tabular-nums">{money(data.totals.cost)}</p>
            <p className="text-ui text-ink-muted">
              {number(data.totals.jobs)} jobs ·{" "}
              <abbr
                title="Subscription accounts are estimated at API list prices. Actual billing may differ. Unknown prices and missing usage are excluded from cost totals. Prices are frozen when usage is recorded."
                className="cursor-help no-underline"
              >
                API estimate <InformationCircleIcon aria-hidden="true" className="inline size-3.5" />
              </abbr>
            </p>
            <p className="mt-2 text-micro text-ink-subtle">
              {comparison(data.totals.cost, data.previous.cost)}
            </p>
          </div>
          <div className="flex gap-2">
            <Button onClick={() => exportFile("csv")}>CSV</Button>
            <Button onClick={() => exportFile("json")}>JSON</Button>
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {data.harnesses.map((r) => (
            <div key={r.key} className="flex items-start gap-3">
              <HarnessLogo
                id={group === "model" ? (r.harness ?? r.key) : r.key}
                label={r.name}
                className="mt-1 size-6"
              />
              <div>
                <p className="text-ui font-semibold">{r.name}</p>
                <p className="font-mono text-h3">{money(r.metrics.cost)}</p>
                <p className="text-micro text-ink-muted">
                  {number(r.metrics.jobs)} jobs ·{" "}
                  {data.totals.cost ? ((r.metrics.cost / data.totals.cost) * 100).toFixed(1) : 0}% ·{" "}
                  {number(r.metrics.tokens)} tokens
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>
      <div className="min-h-5 text-micro text-warning-ink" role="status">
        {data.incompleteSpaces.length > 0
          ? `${data.incompleteSpaces.length} spaces unavailable. Totals are partial. `
          : ""}
        {data.backfillPending ? "Historical backfill is in progress. " : ""}
        {data.totals.unpriced ? `${number(data.totals.unpriced)} calls have missing prices. ` : ""}
        {data.totals.gaps ? `${number(data.totals.gaps)} turns have missing token usage.` : ""}
      </div>
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-display text-h3">Usage over time</h2>
          <Select
            width="w-40"
            label="Chart metric"
            value={metric}
            onValueChange={setMetric}
            options={[
              { value: "cost", label: "Cost" },
              { value: "tokens", label: "Processed tokens" },
              { value: "output", label: "Output tokens" },
              { value: "jobs", label: "Jobs" },
            ]}
          />
          <Select
            width="w-40"
            label="Chart series"
            value={stackBy}
            onValueChange={onStack}
            options={usageDimensions
              .filter((d) => d !== "tokenType")
              .map((d) => ({ value: d, label: dimensionNames[d] }))}
          />
        </div>
        <TimeChart rows={data.timeline} metric={metric} onFilter={chartDrill} />
        <CacheChart rows={data.timeline} />
      </section>
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map((c) => (
          <div key={c.key} className="rounded-md bg-well p-4">
            <dt className="text-micro text-ink-muted">{c.label}</dt>
            <dd className="mt-1 font-mono text-h3">{(c.format ?? number)(data.totals[c.key])}</dd>
            <dd className="mt-1 text-micro text-ink-subtle">
              {comparison(data.totals[c.key], data.previous[c.key])}
            </dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-4 lg:grid-cols-2">
        <CostBar
          title="Cost by token type"
          rows={data.types.map((r) => ({ ...r, name: typeNames[r.key] ?? r.name }))}
        />
        <CostBar title="Cost by speed" rows={data.speeds} onFilter={onSpeed} />
      </div>
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 className="font-display text-h3">Breakdown</h2>
          <div className="flex flex-wrap gap-2">
            <Select
              label="Group by"
              value={group}
              onValueChange={onGroup}
              options={usageDimensions.map((d) => ({ value: d, label: dimensionNames[d] }))}
            />
            <Select
              label="Second dimension"
              value={second}
              onValueChange={onSecond}
              options={[
                { value: "", label: "No second dimension" },
                ...usageDimensions
                  .filter((d) => d !== group)
                  .map((d) => ({ value: d, label: dimensionNames[d] })),
              ]}
            />
          </div>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => onGroup("model")} aria-pressed={group === "model"}>
            Model
          </Button>
          <Button onClick={() => onGroup("day")} aria-pressed={group === "day"}>
            Day
          </Button>
        </div>
        <Breakdown
          rows={data.breakdown}
          details={data.details}
          total={data.totals.cost}
          group={group}
          second={second}
          drill={drill}
        />
        {data.truncated && (
          <p className="text-micro text-ink-muted">
            Top 100 rows. Remaining cost is included in Other. Narrow the filters for more detail.
          </p>
        )}
        <p className="text-micro text-ink-subtle">
          UTC, hourly rollups. Reasoning tokens are included in output. Cache savings compare cache reads with
          uncached input at the recorded price.
        </p>
      </section>
    </>
  );
}
function comparison(current: number, previous: number) {
  if (!previous) return current ? "No previous-period baseline" : "No change from previous period";
  const delta = ((current - previous) / previous) * 100;
  return `${delta >= 0 ? "▲" : "▼"} ${Math.abs(delta).toFixed(1)}% vs previous period`;
}
