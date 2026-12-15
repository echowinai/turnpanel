import {
  type UsageBucket,
  type UsageMetrics,
  type UsageQuery,
  type UsageResult,
  usageTokenTypes,
} from "@turnpanel/api";
import type { Database, Params } from "../storage/database.js";
import { dimensions, tokenColumns } from "./ledger.js";

export function emptyMetrics(): UsageMetrics {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    output: 0,
    reasoning: 0,
    toolCalls: 0,
    webSearchCalls: 0,
    cost: 0,
    savings: 0,
    tokens: 0,
    jobs: 0,
    calls: 0,
    unpriced: 0,
    gaps: 0,
    cacheHitRate: 0,
  };
}
export function finish(m: UsageMetrics): UsageMetrics {
  m.tokens = m.input + m.cacheRead + m.cacheWrite + m.cacheWrite5m + m.cacheWrite1h + m.output;
  const allInput = m.input + m.cacheRead + m.cacheWrite + m.cacheWrite5m + m.cacheWrite1h;
  m.cacheHitRate = allInput > 0 ? (m.cacheRead / allInput) * 100 : 0;
  return m;
}
export function addMetrics(a: UsageMetrics, b: UsageMetrics): UsageMetrics {
  for (const k of Object.keys(a) as (keyof UsageMetrics)[])
    if (k !== "cacheHitRate" && k !== "tokens") a[k] += b[k];
  return finish(a);
}
function expression(d: UsageQuery["groupBy"]): string {
  if (d === "day") return "substr(hour,1,10)";
  if (d === "month") return "substr(hour,1,7)";
  if (d === "week") return "date(hour, '-' || ((cast(strftime('%w',hour) as integer)+6)%7) || ' days')";
  if (d === "tokenType") return "'All token types'";
  return d;
}
const sums = [...tokenColumns, "cost", "savings", "calls", "unpriced", "gaps"]
  .map((c) => `coalesce(sum(${c}),0) as ${c}`)
  .join(",");

function backfillPending(db: Database): boolean {
  return db.get<{ complete: number }>("select complete from usage_backfill where id=1")?.complete !== 1;
}

/** Include the current hour and earlier chats, even when the active job has changed. */
export function spaceTokenTotals(db: Database, monthStart: Date) {
  const rows = db.all<UsageMetrics & { currentMonth: number }>(
    `select hour >= ? as currentMonth, ${sums} from usage_rollups group by currentMonth`,
    [monthStart.toISOString()],
  );
  let totalTokens = 0;
  let monthTokens = 0;
  for (const row of rows) {
    const { tokens } = finish(row);
    totalTokens += tokens;
    if (row.currentMonth) monthTokens += tokens;
  }
  return { totalTokens, monthTokens, partial: rows.some((row) => row.gaps > 0) || backfillPending(db) };
}

/** All reads use hourly projections, never scan the event log or recalculate historical prices. */
export function queryUsage(db: Database, input: UsageQuery, person?: string): UsageResult {
  const args: (string | number)[] = [input.from, input.to];
  const where = ["hour>=?", "hour<?"];
  for (const d of dimensions) {
    const value = d === "user" && person ? person : input.filters[d];
    if (value !== undefined) {
      where.push(`${d}=?`);
      args.push(value);
    }
  }
  // A member asking for someone else gets an empty result, never a silently widened filter.
  if (person && input.filters.user && input.filters.user !== person) where.push("0");
  const clause = where.join(" and ");
  function select(group?: string, second?: string, from = input.from, to = input.to): UsageBucket[] {
    const params: Params = [from, to, ...args.slice(2)];
    return db
      .all<{ key: string; parent?: string; space: string; harness: string; metrics?: never } & UsageMetrics>(
        `select ${group ?? "'Total'"} as key${second ? `,${second} as parent` : ""},${sums},min(space) as space,min(harness) as harness,count(distinct case when calls>0 then job end) as jobs from usage_rollups where ${clause}${group ? ` group by ${group}${second ? `,${second}` : ""}` : ""}`,
        params,
      )
      .map((row) => {
        const { key, parent, space, harness, ...metrics } = row;
        return {
          key,
          name: key,
          space,
          harness,
          ...(parent !== undefined ? { parent } : {}),
          metrics: finish({ ...emptyMetrics(), ...metrics }),
          trend: [],
        };
      });
  }
  const totals = select()[0]?.metrics ?? emptyMetrics();
  const span = Date.parse(input.to) - Date.parse(input.from);
  const previous =
    select(undefined, undefined, new Date(Date.parse(input.from) - span).toISOString(), input.from)[0]
      ?.metrics ?? emptyMetrics();
  const group = expression(input.groupBy);
  const timeline = select("substr(hour,1,10)", expression(input.stackBy));
  const trends = input.stackBy === input.groupBy ? timeline : select("substr(hour,1,10)", group);
  const breakdown = select(group);
  for (const row of breakdown)
    row.trend = trends.filter((p) => p.parent === row.key).map((p) => ({ day: p.key, cost: p.metrics.cost }));
  const billableTypes = [...usageTokenTypes.filter((t) => t !== "reasoning"), "reported"] as const;
  function selectType(type: (typeof billableTypes)[number], by?: string): UsageBucket[] {
    const quantity = type === "reported" ? "0" : type;
    const cost = `coalesce(json_extract(costs, '$.${type}'),0)`;
    const active = `(${quantity}>0 or ${cost}>0)`;
    const tokenSums = tokenColumns
      .map(
        (c) =>
          `${c === type || (type === "output" && c === "reasoning") ? `coalesce(sum(${c}),0)` : "0"} as ${c}`,
      )
      .join(",");
    return db
      .all<{ key: string; space: string | null; harness: string | null } & UsageMetrics>(
        "select " +
          (by ?? `'${type}'`) +
          " as key," +
          tokenSums +
          ",coalesce(sum(" +
          cost +
          "),0) as cost," +
          (type === "cacheRead" ? "coalesce(sum(savings),0)" : "0") +
          " as savings," +
          "count(distinct job) as jobs,coalesce(sum(calls),0) as calls,coalesce(sum(unpriced),0) as unpriced,coalesce(sum(gaps),0) as gaps,min(space) as space,min(harness) as harness " +
          "from usage_rollups where " +
          clause +
          " and " +
          active +
          (by ? ` group by ${by}` : ""),
        args,
      )
      .map((row) => {
        const { key, space, harness, ...metrics } = row;
        return {
          key,
          name: key,
          ...(space ? { space } : {}),
          ...(harness ? { harness } : {}),
          metrics: finish({ ...emptyMetrics(), ...metrics }),
          trend: [],
        };
      });
  }
  const usableTypes = billableTypes
    .map((type) => selectType(type)[0])
    .filter((row): row is UsageBucket => !!row);
  let details: UsageBucket[] = [];
  const secondary = input.secondDimension;
  if (input.secondDimension === "tokenType" && input.groupBy !== "tokenType") {
    details = billableTypes.flatMap((type) =>
      selectType(type, group).map((row) => ({ ...row, key: type, name: type, parent: row.key })),
    );
  } else if (input.groupBy === "tokenType" && secondary) {
    details = billableTypes.flatMap((type) =>
      selectType(type, expression(secondary)).map((row) => ({ ...row, parent: type })),
    );
  } else if (input.secondDimension) details = select(expression(input.secondDimension), group);
  if (input.groupBy === "tokenType")
    for (const row of usableTypes) {
      row.trend = selectType(row.key as (typeof billableTypes)[number], "substr(hour,1,10)").map((day) => ({
        day: day.key,
        cost: day.metrics.cost,
      }));
    }
  return {
    label: "API estimate",
    from: input.from,
    to: input.to,
    totals,
    previous,
    breakdown: input.groupBy === "tokenType" ? usableTypes : breakdown,
    details,
    timeline,
    harnesses: select("harness"),
    types: usableTypes,
    speeds: select("speed"),
    truncated: false,
    incompleteSpaces: [],
    backfillPending: backfillPending(db),
  };
}

/** Space IDs and job IDs are globally unique; counts from different spaces can be added. */
export function mergeUsage(
  results: UsageResult[],
  input: UsageQuery,
  incompleteSpaces: string[],
): UsageResult {
  const mergeRows = (field: "breakdown" | "details" | "timeline" | "harnesses" | "types" | "speeds") => {
    const rows = new Map<string, UsageBucket>();
    for (const result of results)
      for (const row of result[field]) {
        const id = JSON.stringify([row.key, row.parent]);
        const prior = rows.get(id);
        if (!prior) rows.set(id, structuredClone(row));
        else {
          addMetrics(prior.metrics, row.metrics);
          const days = new Map(prior.trend.map((t) => [t.day, t.cost]));
          for (const t of row.trend) days.set(t.day, (days.get(t.day) ?? 0) + t.cost);
          prior.trend = [...days].sort().map(([day, cost]) => ({ day, cost }));
        }
      }
    return [...rows.values()];
  };
  const breakdown = mergeRows("breakdown").sort(
    (a, b) => b.metrics.cost - a.metrics.cost || a.key.localeCompare(b.key),
  );
  const truncated = breakdown.length > input.limit;
  const shown = breakdown.slice(0, input.limit);
  if (truncated) {
    const metrics = breakdown.slice(input.limit).reduce((m, r) => addMetrics(m, r.metrics), emptyMetrics());
    shown.push({ key: "__other__", name: "Other", metrics, trend: [] });
  }
  return {
    label: "API estimate",
    from: input.from,
    to: input.to,
    totals: results.reduce((m, r) => addMetrics(m, r.totals), emptyMetrics()),
    previous: results.reduce((m, r) => addMetrics(m, r.previous), emptyMetrics()),
    breakdown: shown,
    details: mergeRows("details"),
    timeline: mergeRows("timeline").sort((a, b) => a.key.localeCompare(b.key)),
    harnesses: mergeRows("harnesses"),
    types: mergeRows("types"),
    speeds: mergeRows("speeds"),
    truncated,
    incompleteSpaces,
    backfillPending: results.some((r) => r.backfillPending),
  };
}
