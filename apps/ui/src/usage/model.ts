import { type UsageQuery, type UsageResult, type usageDimensions, usageQueryInput } from "@turnpanel/api";
export const dimensionNames: Record<(typeof usageDimensions)[number], string> = {
  org: "Organization",
  space: "Space",
  harness: "Harness",
  model: "Model",
  account: "Harness account",
  user: "User",
  automation: "Automation",
  app: "App",
  job: "Job",
  root: "Root job",
  subagent: "Sub-agent",
  speed: "Speed",
  status: "Job status",
  day: "Day",
  week: "Week",
  month: "Month",
  tokenType: "Token type",
};
export const filterDimensions = [
  "org",
  "space",
  "harness",
  "model",
  "account",
  "user",
  "automation",
  "app",
  "job",
  "root",
  "subagent",
  "speed",
  "status",
] as const;
export const money = (n: number) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: n > 0 && n < 0.01 ? 6 : 2,
  }).format(n);
export const number = (n: number) =>
  new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
export function presetRange(preset: string, now = new Date()) {
  const end = new Date(now);
  end.setUTCMinutes(0, 0, 0);
  const start = new Date(end);
  if (preset === "month") {
    start.setUTCDate(1);
    start.setUTCHours(0);
  } else
    start.setTime(
      end.getTime() - (preset === "24h" ? 1 : preset === "7d" ? 7 : preset === "90d" ? 90 : 30) * 86400000,
    );
  return { from: start.toISOString(), to: end.toISOString() };
}
export function queryFromUrl(params: URLSearchParams, space?: string): UsageQuery {
  const filters = Object.fromEntries(
    filterDimensions.flatMap((d) => (params.get(d) ? [[d, params.get(d)]] : [])),
  );
  if (space) filters.space = space;
  return usageQueryInput.parse({
    ...presetRange("30d"),
    from: params.get("from") ?? presetRange("30d").from,
    to: params.get("to") ?? presetRange("30d").to,
    groupBy: params.get("groupBy") ?? "model",
    stackBy: params.get("stackBy") ?? "harness",
    secondDimension: params.get("secondDimension") || undefined,
    filters,
    limit: 100,
  });
}
/** Spreadsheet cells are text even if a model name begins with a formula marker. */
const csvCell = (value: unknown) =>
  `"${String(value)
    .replace(/^\s*[=+@-]|^[\t\r\n]/, "'$&")
    .replaceAll('"', '""')}"`;
export function exportUsage(result: UsageResult, format: "csv" | "json"): string {
  if (format === "json") return JSON.stringify(result, null, 2);
  const header = [
    "Name",
    "Second dimension",
    "Cost USD (API estimate)",
    "Share %",
    "Processed tokens",
    "Jobs",
    "Average cost USD",
    "Unpriced calls",
    "Coverage gaps",
  ];
  return [
    header,
    ...result.breakdown.map((row) => [
      row.name,
      row.parent ?? "",
      row.metrics.cost,
      result.totals.cost ? (row.metrics.cost / result.totals.cost) * 100 : 0,
      row.metrics.tokens,
      row.metrics.jobs,
      row.metrics.jobs ? row.metrics.cost / row.metrics.jobs : 0,
      row.metrics.unpriced,
      row.metrics.gaps,
    ]),
  ]
    .map((row) => row.map(csvCell).join(","))
    .join("\r\n");
}
