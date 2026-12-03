import type { ApiError } from "@turnpanel/api";

export type OutputMode = "human" | "json" | "jsonl";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const scalar = (v: unknown): boolean => v === null || ["string", "number", "boolean"].includes(typeof v);

function cell(v: unknown): string {
  if (v === null || v === undefined) return "-";
  const text = typeof v === "string" ? v : JSON.stringify(v);
  const oneLine = text.replace(/\s+/g, " ");
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

const bold = (text: string, color: boolean) => (color ? `\u001b[1m${text}\u001b[0m` : text);

export function table(rows: Record<string, unknown>[], columns: string[], color: boolean): string {
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  const header = line(columns.map((c) => c.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toUpperCase()));
  return [bold(header, color), ...rows.map((r) => line(columns.map((c) => cell(r[c]))))].join("\n");
}

function human(value: unknown, color: boolean): string {
  if (value === null || value === undefined) return "Done.";
  if (typeof value === "string") return value;
  if (!isRecord(value) && !Array.isArray(value)) return String(value);
  const items = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.items)
      ? value.items
      : undefined;
  if (items) {
    const rows = items.filter(isRecord);
    if (items.length === 0) return "Nothing to show.";
    if (rows.length === items.length) {
      const first = rows[0] ?? {};
      const columns = Object.keys(first)
        .filter((k) => rows.every((r) => scalar(r[k]) || r[k] === undefined))
        .slice(0, 6);
      const next =
        isRecord(value) && typeof value.next === "string" ? `\nMore results: add --cursor ${value.next}` : "";
      return `${table(rows, columns, color)}${next}`;
    }
    return items.map((i) => cell(i)).join("\n");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const width = Math.max(0, ...entries.map(([k]) => k.length));
  return entries
    .map(([k, v]) => `${bold(k.padEnd(width), color)}  ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

/** Renders a tool's output. `--json` prints it exactly; `--jsonl` prints one line per item of a list. */
export function renderOutput(
  value: unknown,
  mode: OutputMode,
  opts: { color: boolean; pretty: boolean },
): string {
  if (mode === "json") return JSON.stringify(value ?? null, null, opts.pretty ? 2 : undefined);
  if (mode === "jsonl") {
    const items = Array.isArray(value)
      ? value
      : isRecord(value) && Array.isArray(value.items)
        ? value.items
        : [value ?? null];
    return items.map((i) => JSON.stringify(i)).join("\n");
  }
  return human(value, opts.color);
}

/** An error for stderr: as JSON with --json, otherwise one plain line plus the next step the message gives. */
export function renderError(
  err: Pick<ApiError, "code" | "message" | "details" | "toJSON">,
  mode: OutputMode,
): string {
  if (mode !== "human") return JSON.stringify(err.toJSON());
  const retry =
    typeof err.details?.retryAfter === "number" ? ` Try again in ${err.details.retryAfter} seconds.` : "";
  return `Error (${err.code}): ${err.message}${retry}`;
}
