import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, ClipboardDocumentIcon } from "@heroicons/react/20/solid";
import { useMemo, useState } from "react";
import { Button, field } from "../design/button";
import { Switch } from "../design/controls";
import { Sparkline } from "./Charts";
import { useSurface } from "./context";
import { SurfaceIcon } from "./icons";

type Props = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const SEG_BTN =
  "h-7 rounded-xs px-2.5 text-micro font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:bg-sheet data-[active=true]:font-semibold data-[active=true]:text-ink";

// =====================================================================
// INTERACTIVE TABLE UNIT
// =====================================================================
interface TableColumn {
  key: string;
  label: string;
  align?: string;
  mono?: boolean;
  badge?: boolean;
}

export function TableUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const columns = (props.columns as TableColumn[]) ?? [];
  const rows = (props.rows as Record<string, string | number | boolean | null>[]) ?? [];
  const filterKey = typeof props.filterKey === "string" ? props.filterKey : undefined;
  const detailKey = typeof props.detailKey === "string" ? props.detailKey : undefined;
  const action = typeof props.action === "string" ? props.action : undefined;
  const actionLabel = str(props.actionLabel) || "Select";
  const showSearch = props.searchable === true || (props.searchable !== false && rows.length >= 4);
  const sortable = props.sortable !== false;
  const selectable = props.selectable === true;
  const exportable = props.exportable === true || (props.exportable !== false && rows.length >= 4);

  const [query, setQuery] = useState("");
  const [filterVal, setFilterVal] = useState("All");
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [selectedIdx, setSelectedIdx] = useState<Set<number>>(() => new Set());
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);

  const filterValues = useMemo(() => {
    if (!filterKey) return [];
    const vals = [...new Set(rows.map((r) => String(r[filterKey] ?? "")).filter(Boolean))];
    return vals.length > 1 ? ["All", ...vals] : [];
  }, [rows, filterKey]);

  const indexed = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => {
        if (filterKey && filterVal !== "All" && String(row[filterKey] ?? "") !== filterVal) return false;
        if (!q) return true;
        return Object.values(row).some((v) =>
          String(v ?? "")
            .toLowerCase()
            .includes(q),
        );
      });
    if (!sortKey) return list;
    return [...list].sort((a, b) => {
      const av = a.row[sortKey];
      const bv = b.row[sortKey];
      const cmp =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av ?? "").localeCompare(String(bv ?? ""));
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [rows, query, filterKey, filterVal, sortKey, sortDir]);

  const onSort = (key: string) => {
    if (!sortable) return;
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const exportCsv = () => {
    const header = columns.map((c) => `"${c.label.replace(/"/g, '""')}"`).join(",");
    const body = indexed.map(({ row }) =>
      columns.map((c) => `"${String(row[c.key] ?? "").replace(/"/g, '""')}"`).join(","),
    );
    const blob = new Blob([[header, ...body].join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "table-export.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const showToolbar = showSearch || filterValues.length > 0 || exportable;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {showToolbar ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {showSearch ? (
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search rows..."
                aria-label="Search table rows"
                className={`${field} !h-8 max-w-60 text-micro`}
              />
            ) : null}
            {filterValues.map((val) => (
              <button
                key={val}
                type="button"
                onClick={() => setFilterVal(val)}
                className={`min-h-8 max-w-full rounded-sm px-2.5 py-1 text-micro font-medium transition-colors ${
                  filterVal === val
                    ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
                    : "text-ink-muted hover:bg-wash hover:text-ink"
                }`}
              >
                {val}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-micro text-ink-subtle tabular-nums">
              {indexed.length} of {rows.length}
            </span>
            {exportable ? (
              <Button size="sm" variant="neutral" onClick={exportCsv}>
                Export CSV
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {selectable && selectedIdx.size > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-well px-3 py-2 text-micro">
          <span className="font-mono text-ink">{selectedIdx.size} selected</span>
          <div className="flex items-center gap-1.5">
            {action ? (
              <Button
                size="sm"
                variant="tonal"
                disabled={surface.disabled || surface.pending}
                onClick={() =>
                  surface.send({
                    kind: "action",
                    action,
                    value: [...selectedIdx]
                      .map((i) => String(rows[i]?.[columns[0]?.key ?? ""] ?? i))
                      .join(","),
                  })
                }
              >
                {actionLabel}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => setSelectedIdx(new Set())}>
              Clear
            </Button>
          </div>
        </div>
      ) : null}

      <section
        aria-label="Table data"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the table.
        tabIndex={0}
        className="min-w-0 overflow-x-auto overscroll-x-contain rounded-md border border-line bg-well focus-visible:outline-2 focus-visible:outline-splash"
      >
        <table className="w-full text-left text-ui">
          {props.caption ? (
            <caption className="px-3 pt-3 text-left text-micro text-ink-subtle">{str(props.caption)}</caption>
          ) : null}
          <thead>
            <tr className="border-b border-line">
              {selectable ? (
                <th scope="col" className="w-9 px-3 py-2.5">
                  <input
                    type="checkbox"
                    aria-label="Select all rows"
                    checked={indexed.length > 0 && indexed.every(({ index }) => selectedIdx.has(index))}
                    onChange={(e) => {
                      if (e.target.checked) setSelectedIdx(new Set(indexed.map(({ index }) => index)));
                      else setSelectedIdx(new Set());
                    }}
                  />
                </th>
              ) : null}
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  onClick={() => onSort(c.key)}
                  className={`px-3 py-2.5 text-micro font-semibold text-ink-subtle ${c.align === "end" ? "text-right" : ""} ${sortable ? "cursor-pointer select-none hover:text-ink" : ""}`}
                >
                  <span className="inline-block max-w-[20ch] wrap-break-word">{c.label}</span>
                  {sortKey === c.key ? (
                    <span aria-hidden="true" className="ml-1">
                      {sortDir === "asc" ? "▲" : "▼"}
                    </span>
                  ) : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {indexed.map(({ row, index }) => {
              const isSelected = selectedIdx.has(index);
              const isExpanded = Boolean(detailKey && expandedIdx === index);
              return [
                <tr
                  key={`row-${index}`}
                  onClick={detailKey ? () => setExpandedIdx(isExpanded ? null : index) : undefined}
                  className={`border-b border-line/60 last:border-b-0 hover:bg-wash ${detailKey ? "cursor-pointer" : ""} ${isSelected ? "bg-[color-mix(in_oklab,var(--color-splash)_10%,var(--color-sheet))]" : ""}`}
                >
                  {selectable ? (
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        aria-label={`Select row ${index + 1}`}
                        checked={isSelected}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          setSelectedIdx((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(index);
                            else next.delete(index);
                            return next;
                          });
                        }}
                      />
                    </td>
                  ) : null}
                  {columns.map((c) => {
                    const val = String(row[c.key] ?? "");
                    return (
                      <td
                        key={c.key}
                        className={`px-3 py-2 align-top ${c.align === "end" ? "text-right" : ""} ${c.mono ? "font-mono tabular-nums" : ""}`}
                      >
                        {c.badge && val ? (
                          <span className="inline-block min-h-6 max-w-[24ch] rounded-full wrap-break-word bg-sheet px-2.5 py-1 text-micro font-medium text-ink">
                            {val}
                          </span>
                        ) : c.mono ? (
                          <span
                            className={
                              val.length <= 24
                                ? "whitespace-nowrap"
                                : "inline-block max-w-[24ch] wrap-break-word"
                            }
                          >
                            {val}
                          </span>
                        ) : (
                          <div className="min-w-20">{val}</div>
                        )}
                      </td>
                    );
                  })}
                </tr>,
                isExpanded && detailKey ? (
                  <tr key={`detail-${index}`} className="border-b border-line/60 bg-sheet">
                    <td
                      colSpan={columns.length + (selectable ? 1 : 0)}
                      className="px-4 py-3 text-ui text-ink-muted"
                    >
                      {String(row[detailKey] ?? "")}
                    </td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

// =====================================================================
// COMPARISON MATRIX UNIT
// =====================================================================
interface CompareOption {
  id: string;
  name: string;
  icon?: string;
  price?: string;
  tag?: string;
  recommended?: boolean;
  specs: Record<string, string>;
}

/** Narrow cards stack each spec's label above its value; wider cards put them side by side. */
const SPEC_ROW =
  "flex flex-col gap-0.5 py-1.5 @[17rem]/compare-card:flex-row @[17rem]/compare-card:items-baseline @[17rem]/compare-card:justify-between @[17rem]/compare-card:gap-3";
const SPEC_LABEL =
  "text-micro text-ink-subtle wrap-break-word @[17rem]/compare-card:max-w-[55%] @[17rem]/compare-card:shrink-0";
const SPEC_VALUE =
  "min-w-0 font-mono text-micro font-medium text-ink wrap-anywhere @[17rem]/compare-card:flex-1 @[17rem]/compare-card:text-right";

/**
 * Compare columns follow the unit's own width (the chat column or surface
 * pane), never the browser window: one card below 34rem, two from 34rem,
 * three from 52rem, with each row filling the available width.
 */
export function CompareUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const options = (props.options as CompareOption[]) ?? [];
  const action = typeof props.action === "string" ? props.action : undefined;
  const [diffOnly, setDiffOnly] = useState(false);
  const [chosenId, setChosenId] = useState<string | null>(
    typeof props.selected === "string" ? props.selected : null,
  );

  const specKeys = useMemo(() => {
    const keys: string[] = [];
    for (const o of options) {
      for (const k of Object.keys(o.specs)) if (!keys.includes(k)) keys.push(k);
    }
    return keys;
  }, [options]);

  const sameKeys = useMemo(
    () => new Set(specKeys.filter((k) => new Set(options.map((o) => o.specs[k] ?? "")).size <= 1)),
    [specKeys, options],
  );

  return (
    <div className="@container/compare flex w-full min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-micro text-ink-subtle">Compare options side by side</span>
        <div className="inline-flex items-center gap-2 text-micro text-ink-muted">
          <Switch checked={diffOnly} onCheckedChange={setDiffOnly} label="Show differences only" />
          <span>Differences only</span>
        </div>
      </div>

      <div
        data-compare-options
        className="flex flex-wrap gap-3 [--cols:1] @[34rem]/compare:[--cols:2] @[52rem]/compare:[--cols:3] [&>*]:min-w-0 [&>*]:grow [&>*]:basis-[calc((100%_+_3*var(--spacing))/var(--cols)_-_3*var(--spacing)_-_1px)]"
      >
        {options.map((opt) => {
          const picked = chosenId === opt.id;
          return (
            <div
              key={opt.id}
              data-compare-card
              className={`@container/compare-card relative flex min-w-0 flex-col gap-3 rounded-md border p-4 ${
                opt.recommended
                  ? "border-[color-mix(in_oklab,var(--color-splash)_42%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_8%,var(--color-sheet))]"
                  : "border-line bg-well"
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1.5">
                <div className="min-w-0 flex-[1_1_9rem]">
                  <div className="flex items-start gap-1.5 font-display text-body font-semibold text-ink">
                    {opt.icon ? (
                      <span className="inline-flex h-[1lh] shrink-0 items-center">
                        <SurfaceIcon name={opt.icon} className="size-4" />
                      </span>
                    ) : null}
                    <span className="min-w-0 wrap-break-word">{opt.name}</span>
                  </div>
                  {opt.price ? (
                    <div className="mt-0.5 font-mono text-ui font-semibold text-ink">{opt.price}</div>
                  ) : null}
                </div>
                {opt.tag ? (
                  <span
                    title={opt.tag}
                    className={`max-w-full shrink-0 truncate whitespace-nowrap rounded-full px-2.5 py-0.5 text-micro font-medium ${
                      opt.recommended
                        ? "bg-[color-mix(in_oklab,var(--color-splash)_16%,var(--color-sheet))] text-splash-ink"
                        : "bg-sheet text-ink-muted"
                    }`}
                  >
                    {opt.tag}
                  </span>
                ) : null}
              </div>

              <dl className="flex flex-1 flex-col divide-y divide-line/60 text-ui">
                {specKeys.map((k) => {
                  if (diffOnly && sameKeys.has(k)) return null;
                  return (
                    <div key={k} className={SPEC_ROW}>
                      <dt className={SPEC_LABEL}>{k}</dt>
                      <dd className={SPEC_VALUE}>{opt.specs[k] ?? ""}</dd>
                    </div>
                  );
                })}
              </dl>

              {action ? (
                <Button
                  variant={picked || opt.recommended ? "primary" : "neutral"}
                  disabled={surface.disabled || surface.pending}
                  onClick={() => {
                    setChosenId(opt.id);
                    surface.send({ kind: "action", action, value: opt.id });
                  }}
                >
                  {picked ? "Selected" : `Choose ${opt.name}`}
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// =====================================================================
// INTERACTIVE TASK BOARD (KANBAN & CHECKLIST)
// =====================================================================
interface BoardTask {
  id: string;
  title: string;
  status: "todo" | "in_progress" | "done";
  priority?: "Low" | "Medium" | "High";
}

const BOARD_COLS: { key: BoardTask["status"]; label: string }[] = [
  { key: "todo", label: "To do" },
  { key: "in_progress", label: "In progress" },
  { key: "done", label: "Done" },
];

export function BoardUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const initial = (props.items as BoardTask[]) ?? [];
  const allowAdd = props.allowAdd !== false;
  const action = typeof props.action === "string" ? props.action : undefined;
  const [tasks, setTasks] = useState<BoardTask[]>(initial);
  const [view, setView] = useState<"kanban" | "checklist">(
    props.defaultView === "checklist" ? "checklist" : "kanban",
  );
  const [draft, setDraft] = useState("");

  const doneCount = tasks.filter((t) => t.status === "done").length;
  const pct = tasks.length > 0 ? Math.round((doneCount / tasks.length) * 100) : 0;

  const move = (id: string, nextStatus: BoardTask["status"]) => {
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, status: nextStatus } : t)));
    if (action && !surface.disabled) {
      surface.send({ kind: "action", action, value: `${id}:${nextStatus}` });
    }
  };

  const addTask = () => {
    const title = draft.trim();
    if (!title) return;
    const id = `t_${tasks.length + 1}`;
    setTasks((prev) => [...prev, { id, title, status: "todo", priority: "Medium" }]);
    setDraft("");
    if (action && !surface.disabled) {
      surface.send({ kind: "action", action, value: `add:${title}` });
    }
  };

  const prioCls = (p?: BoardTask["priority"]) =>
    p === "High"
      ? "bg-[color-mix(in_oklab,var(--color-warning)_15%,var(--color-sheet))] text-warning-ink"
      : p === "Medium"
        ? "bg-[color-mix(in_oklab,var(--color-sky)_14%,var(--color-sheet))] text-rail-active"
        : "bg-well text-ink-subtle";

  return (
    <div className="@container/board flex w-full min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="inline-flex gap-0.5 rounded-sm border border-line bg-well p-0.5">
            <button
              type="button"
              data-active={view === "kanban"}
              onClick={() => setView("kanban")}
              className={SEG_BTN}
            >
              Kanban
            </button>
            <button
              type="button"
              data-active={view === "checklist"}
              onClick={() => setView("checklist")}
              className={SEG_BTN}
            >
              Checklist
            </button>
          </div>
          <span className="font-mono text-micro text-ink-subtle tabular-nums">
            {doneCount}/{tasks.length} complete ({pct}%)
          </span>
        </div>

        {allowAdd && !surface.disabled ? (
          <form
            className="flex min-w-0 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              addTask();
            }}
          >
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Add task..."
              aria-label="New task title"
              className={`${field} !h-8 w-44 min-w-0 text-micro`}
            />
            <Button type="submit" size="sm" variant="tonal" className="shrink-0 whitespace-nowrap">
              Add
            </Button>
          </form>
        ) : null}
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
        <div
          className="h-full rounded-full bg-accent transition-[width] duration-300"
          style={{ width: `${pct}%` }}
        />
      </div>

      {view === "checklist" ? (
        <ul className="flex flex-col gap-1.5">
          {tasks.map((t) => {
            const done = t.status === "done";
            return (
              <li
                key={t.id}
                className="flex items-center justify-between gap-3 rounded-sm border border-line bg-well px-3 py-2"
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={done}
                    disabled={surface.disabled}
                    onChange={() => move(t.id, done ? "todo" : "done")}
                  />
                  <span className={`min-w-0 text-ui ${done ? "text-ink-subtle line-through" : "text-ink"}`}>
                    {t.title}
                  </span>
                </label>
                {t.priority ? (
                  <span className={`rounded-full px-2 py-0.5 text-micro font-medium ${prioCls(t.priority)}`}>
                    {t.priority}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <div data-board-grid className="grid grid-cols-1 gap-3 @[36rem]/board:grid-cols-3">
          {BOARD_COLS.map((col, ci) => {
            const colItems = tasks.filter((t) => t.status === col.key);
            return (
              <div key={col.key} className="flex flex-col gap-2 rounded-md border border-line bg-well p-3">
                <div className="flex items-center justify-between">
                  <span className="text-micro font-semibold text-ink-muted">{col.label}</span>
                  <span className="font-mono text-micro text-ink-subtle">{colItems.length}</span>
                </div>
                {colItems.map((t) => (
                  <div
                    key={t.id}
                    className="flex flex-col gap-2 rounded-sm border border-line bg-sheet p-2.5"
                  >
                    <span
                      className={`text-ui font-medium ${t.status === "done" ? "opacity-70" : "text-ink"}`}
                    >
                      {t.title}
                    </span>
                    <div className="flex items-center justify-between gap-2">
                      {t.priority ? (
                        <span
                          className={`rounded-full px-2 py-0.5 text-micro font-medium ${prioCls(t.priority)}`}
                        >
                          {t.priority}
                        </span>
                      ) : (
                        <span />
                      )}
                      {!surface.disabled ? (
                        <div className="flex items-center gap-1">
                          {ci > 0 ? (
                            <button
                              type="button"
                              aria-label={`Move ${t.title} left`}
                              onClick={() => {
                                const prevCol = BOARD_COLS[ci - 1];
                                if (prevCol) move(t.id, prevCol.key);
                              }}
                              className="inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
                            >
                              <ArrowLeftIcon className="size-3.5" />
                            </button>
                          ) : null}
                          {ci < BOARD_COLS.length - 1 ? (
                            <button
                              type="button"
                              aria-label={`Move ${t.title} right`}
                              onClick={() => {
                                const nextCol = BOARD_COLS[ci + 1];
                                if (nextCol) move(t.id, nextCol.key);
                              }}
                              className="inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
                            >
                              <ArrowRightIcon className="size-3.5" />
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// =====================================================================
// CALENDAR & TIME SLOT PICKER UNIT
// =====================================================================
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function CalendarUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const year = Number(props.year) || 2026;
  const month = Math.max(1, Math.min(12, Number(props.month) || 1));
  const timezone = str(props.timezone);
  const events =
    (props.events as { day: number; time: string; title: string; who?: string }[] | undefined) ?? [];
  const slots = (props.slots as string[] | undefined) ?? [];
  const action = typeof props.action === "string" ? props.action : undefined;
  const confirmLabel = str(props.confirmLabel) || "Confirm slot";

  const daysInMonth = new Date(year, month, 0).getDate();
  const firstDow = new Date(year, month - 1, 1).getDay();
  const [selectedDay, setSelectedDay] = useState(
    typeof props.selectedDay === "number" ? Math.min(daysInMonth, Math.max(1, props.selectedDay)) : 1,
  );
  const [selectedSlot, setSelectedSlot] = useState(slots[0] ?? "");

  const eventsByDay = useMemo(() => {
    const map = new Map<number, typeof events>();
    for (const ev of events) {
      const list = map.get(ev.day) ?? [];
      list.push(ev);
      map.set(ev.day, list);
    }
    return map;
  }, [events]);

  const dayEvents = eventsByDay.get(selectedDay) ?? [];
  const monthName = MONTH_NAMES[month - 1] ?? `Month ${month}`;
  const isoDate = `${year}-${String(month).padStart(2, "0")}-${String(selectedDay).padStart(2, "0")}`;

  return (
    <div className="@container">
      <div className="grid grid-cols-1 gap-4 @[32rem]:grid-cols-[1.15fr_1fr]">
        <div className="rounded-md border border-line bg-well p-3.5">
          <div className="mb-2.5 flex items-baseline justify-between gap-2">
            <strong className="font-display text-ui font-semibold text-ink">
              {monthName} {year}
            </strong>
            {timezone ? <span className="font-mono text-micro text-ink-subtle">{timezone}</span> : null}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => (
              <div key={d} className="py-1 text-center text-micro font-semibold text-ink-subtle">
                {d}
              </div>
            ))}
            {Array.from({ length: firstDow }, (_, i) => (
              <div key={`pad-${i}`} className="h-9" />
            ))}
            {Array.from({ length: daysInMonth }, (_, i) => {
              const day = i + 1;
              const evs = eventsByDay.get(day) ?? [];
              const active = selectedDay === day;
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedDay(day)}
                  className={`flex h-9 flex-col items-center justify-center gap-0.5 rounded-sm border font-mono text-micro transition-colors ${
                    active
                      ? "border-[color-mix(in_oklab,var(--color-splash)_48%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_16%,var(--color-sheet))] font-semibold text-splash-ink"
                      : "border-transparent text-ink hover:bg-wash"
                  }`}
                >
                  <span>{day}</span>
                  <span className="flex h-1 gap-0.5">
                    {evs.slice(0, 3).map((_, ei) => (
                      <span key={ei} className="size-1 rounded-full bg-accent" />
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-md border border-line bg-well p-3.5">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <strong className="font-display text-ui font-semibold text-ink">
                {monthName.slice(0, 3)} {selectedDay}, {year}
              </strong>
              <span className="rounded-full bg-sheet px-2.5 py-0.5 text-micro text-ink-muted">
                {dayEvents.length} scheduled
              </span>
            </div>
            {dayEvents.length === 0 ? (
              <p className="py-2 text-micro text-ink-subtle">No conflicts on this day.</p>
            ) : (
              dayEvents.map((ev, i) => (
                <div key={i} className="rounded-sm border border-line bg-sheet px-3 py-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-ui font-semibold text-ink">{ev.title}</span>
                    <span className="font-mono text-micro text-ink-subtle">{ev.time}</span>
                  </div>
                  {ev.who ? <p className="text-micro text-ink-subtle">{ev.who}</p> : null}
                </div>
              ))
            )}
          </div>

          {slots.length > 0 ? (
            <div className="flex flex-col gap-2.5 border-t border-line pt-3">
              <span className="text-micro font-semibold text-ink-subtle">Available slots</span>
              <div className="flex flex-wrap gap-1.5">
                {slots.map((slot) => (
                  <button
                    key={slot}
                    type="button"
                    onClick={() => setSelectedSlot(slot)}
                    className={`h-8 rounded-sm border px-2.5 font-mono text-micro font-medium transition-colors ${
                      selectedSlot === slot
                        ? "border-[color-mix(in_oklab,var(--color-splash)_35%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
                        : "border-line bg-sheet text-ink hover:bg-wash"
                    }`}
                  >
                    {slot}
                  </button>
                ))}
              </div>
              {action ? (
                <Button
                  variant="primary"
                  disabled={surface.disabled || surface.pending || !selectedSlot}
                  onClick={() =>
                    surface.send({ kind: "action", action, value: `${isoDate} ${selectedSlot}` })
                  }
                >
                  {confirmLabel}: {monthName.slice(0, 3)} {selectedDay} at {selectedSlot}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// WHAT-IF SIMULATOR UNIT (SAFE DECLARATIVE LINEAR FORMULAS)
// =====================================================================
interface SimControl {
  name: string;
  label: string;
  kind: "slider" | "toggle";
  min?: number;
  max?: number;
  step?: number;
  value: number | boolean;
  unit?: string;
  hint?: string;
}

interface SimOutput {
  label: string;
  base?: number;
  terms: { control: string; multiplier: number; when?: boolean }[];
  prefix?: string;
  unit?: string;
  primary?: boolean;
}

export function SimulatorUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const controls = (props.controls as SimControl[]) ?? [];
  const outputs = (props.outputs as SimOutput[]) ?? [];
  const action = typeof props.action === "string" ? props.action : undefined;
  const submitLabel = str(props.submitLabel) || "Apply configuration";

  const [values, setValues] = useState<Record<string, number | boolean>>(() =>
    Object.fromEntries(controls.map((c) => [c.name, c.value])),
  );

  const computed = useMemo(
    () =>
      outputs.map((out) => {
        let total = out.base ?? 0;
        for (const t of out.terms) {
          const val = values[t.control];
          if (typeof val === "boolean") {
            const match = t.when === undefined ? true : t.when;
            if (val === match) total += t.multiplier;
          } else if (typeof val === "number") {
            total += val * t.multiplier;
          }
        }
        return { ...out, computed: Math.round(total * 100) / 100 };
      }),
    [outputs, values],
  );

  const primary = computed.find((o) => o.primary) ?? computed[0];
  const secondary = computed.filter((o) => o !== primary);
  const breakdownSum = secondary.reduce((acc, s) => acc + Math.max(0, s.computed), 0) || 1;
  const barColors = [
    "var(--color-accent)",
    "var(--color-sky)",
    "var(--color-indigo)",
    "var(--color-warning)",
  ];

  return (
    <div className="@container">
      <div className="grid grid-cols-1 items-start gap-4 @[30rem]:grid-cols-2">
        <div className="flex flex-col gap-3.5">
          {controls.map((c) => {
            const val = values[c.name] ?? c.value;
            if (c.kind === "toggle") {
              return (
                <div
                  key={c.name}
                  className="flex items-center justify-between gap-3 rounded-sm border border-line bg-well px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="text-ui font-medium text-ink">{c.label}</div>
                    {c.hint ? <div className="text-micro text-ink-subtle">{c.hint}</div> : null}
                  </div>
                  <Switch
                    checked={val === true}
                    disabled={surface.disabled}
                    label={c.label}
                    onCheckedChange={(checked) => setValues((prev) => ({ ...prev, [c.name]: checked }))}
                  />
                </div>
              );
            }
            const numVal = typeof val === "number" ? val : (c.min ?? 0);
            return (
              <div key={c.name} className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between gap-2 text-ui">
                  <label htmlFor={`sim-${c.name}`} className="font-medium text-ink">
                    {c.label}
                  </label>
                  <output
                    htmlFor={`sim-${c.name}`}
                    className="font-mono text-micro text-ink-muted tabular-nums"
                  >
                    {numVal}
                    {c.unit ? ` ${c.unit}` : ""}
                  </output>
                </div>
                <input
                  id={`sim-${c.name}`}
                  type="range"
                  min={c.min ?? 0}
                  max={c.max ?? 100}
                  step={c.step ?? 1}
                  value={numVal}
                  disabled={surface.disabled}
                  onChange={(e) => setValues((prev) => ({ ...prev, [c.name]: Number(e.target.value) }))}
                  className="w-full accent-[var(--color-splash)]"
                />
              </div>
            );
          })}
        </div>

        <div className="flex flex-col gap-3 rounded-md border border-line bg-well p-4">
          {primary ? (
            <div>
              <div className="text-micro font-semibold text-ink-subtle">{primary.label}</div>
              <div className="mt-1 font-mono text-h2 font-semibold text-ink tabular-nums">
                {primary.prefix ?? ""}
                {primary.computed.toLocaleString()}
                {primary.unit ? (
                  <span className="ml-1 text-ui font-normal text-ink-muted">{primary.unit}</span>
                ) : null}
              </div>
            </div>
          ) : null}

          {secondary.length > 0 ? (
            <>
              <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-sheet">
                {secondary.map((s, idx) => (
                  <div
                    key={s.label}
                    style={{
                      width: `${(Math.max(0, s.computed) / breakdownSum) * 100}%`,
                      background: barColors[idx % barColors.length],
                    }}
                  />
                ))}
              </div>
              <div className="flex flex-col gap-1.5 text-micro">
                {secondary.map((s, idx) => (
                  <div key={s.label} className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-ink-muted">
                      <span
                        className="size-2 rounded-full"
                        style={{ background: barColors[idx % barColors.length] }}
                      />
                      {s.label}
                    </span>
                    <span className="font-mono text-ink tabular-nums">
                      {s.prefix ?? ""}
                      {s.computed.toLocaleString()}
                      {s.unit ? ` ${s.unit}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {action ? (
            <Button
              variant="primary"
              disabled={surface.disabled || surface.pending}
              onClick={() => surface.send({ kind: "form", action, values })}
            >
              {submitLabel}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// =====================================================================
// WEATHER FORECAST UNIT
// =====================================================================
interface WeatherDay {
  day: string;
  icon?: string;
  condition: string;
  high: number;
  low: number;
  humidity?: string;
  wind?: string;
  rain?: string;
  hourly?: number[];
}

export function WeatherUnit({ props }: { props: Props }) {
  const location = str(props.location);
  const unit = str(props.unit) === "C" ? "°C" : "°F";
  const days = (props.days as WeatherDay[]) ?? [];
  const hourlyLabels = (props.hourlyLabels as string[] | undefined) ?? undefined;
  const [activeIdx, setActiveIdx] = useState(0);
  const active = days[activeIdx] ?? days[0];
  if (!active) return null;

  return (
    <div className="@container/weather flex w-full min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-display text-body font-semibold text-ink">{location}</div>
          <div className="text-micro text-ink-subtle">
            {active.day} · {active.condition} · High {active.high}
            {unit} / Low {active.low}
            {unit}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {active.rain ? (
            <span className="rounded-full bg-[color-mix(in_oklab,var(--color-sky)_14%,var(--color-sheet))] px-2.5 py-0.5 text-micro font-medium text-rail-active">
              Rain {active.rain}
            </span>
          ) : null}
          {active.wind ? (
            <span className="rounded-full bg-well px-2.5 py-0.5 text-micro text-ink-muted">
              Wind {active.wind}
            </span>
          ) : null}
          {active.humidity ? (
            <span className="rounded-full bg-well px-2.5 py-0.5 text-micro text-ink-muted">
              Humidity {active.humidity}
            </span>
          ) : null}
        </div>
      </div>

      {active.hourly && active.hourly.length >= 2 ? (
        <Sparkline values={active.hourly} labels={hourlyLabels} color="var(--color-sky)" />
      ) : null}

      <div
        data-weather-days
        className="flex flex-wrap gap-1.5 [--cols:2] @[22rem]/weather:[--cols:3] @[34rem]/weather:[--cols:5] [&>*]:min-w-0 [&>*]:grow [&>*]:basis-[calc((100%_+_1.5*var(--spacing))/var(--cols)_-_1.5*var(--spacing)_-_1px)]"
      >
        {days.map((d, i) => (
          <button
            key={`${d.day}-${i}`}
            type="button"
            aria-pressed={i === activeIdx}
            onClick={() => setActiveIdx(i)}
            className={`flex flex-col items-center gap-1 rounded-sm border px-2 py-2.5 text-center transition-colors ${
              i === activeIdx
                ? "border-[color-mix(in_oklab,var(--color-splash)_45%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))]"
                : "border-line bg-well hover:bg-wash"
            }`}
          >
            <span className="text-micro font-semibold text-ink">{d.day}</span>
            {d.icon ? <SurfaceIcon name={d.icon} className="size-4" /> : null}
            <span className="text-micro text-ink-subtle">{d.condition}</span>
            <span className="font-mono text-micro tabular-nums">
              <strong className="text-ink">{d.high}°</strong>{" "}
              <span className="text-ink-subtle">{d.low}°</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// =====================================================================
// INTERACTIVE POLL UNIT
// =====================================================================
export function PollUnit({ props }: { props: Props }) {
  const surface = useSurface();
  const initial = (props.options as { id: string; label: string; icon?: string; votes?: number }[]) ?? [];
  const action = typeof props.action === "string" ? props.action : undefined;
  const [counts, setCounts] = useState<Record<string, number>>(() =>
    Object.fromEntries(initial.map((o) => [o.id, o.votes ?? 0])),
  );
  const [votedId, setVotedId] = useState<string | null>(null);

  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  const vote = (id: string) => {
    if (surface.disabled || surface.pending) return;
    setCounts((prev) => {
      const next = { ...prev };
      if (votedId) next[votedId] = Math.max(0, (next[votedId] ?? 0) - 1);
      next[id] = (next[id] ?? 0) + 1;
      return next;
    });
    setVotedId(id);
    if (action) surface.send({ kind: "action", action, value: id });
  };

  return (
    <div className="flex flex-col gap-2">
      {props.question ? <p className="text-ui font-semibold text-ink">{str(props.question)}</p> : null}
      {initial.map((opt) => {
        const v = counts[opt.id] ?? 0;
        const pct = total > 0 ? Math.round((v / total) * 100) : 0;
        const picked = votedId === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            disabled={surface.disabled || surface.pending}
            onClick={() => vote(opt.id)}
            className={`relative overflow-hidden rounded-sm border px-3 py-2.5 text-left transition-colors disabled:opacity-60 ${
              picked
                ? "border-[color-mix(in_oklab,var(--color-splash)_50%,transparent)] bg-well"
                : "border-line bg-well hover:bg-wash"
            }`}
          >
            <div
              aria-hidden="true"
              className="absolute inset-y-0 left-0 transition-[width] duration-300"
              style={{
                width: `${pct}%`,
                background: `color-mix(in oklab, var(--color-splash) ${picked ? "20%" : "10%"}, transparent)`,
              }}
            />
            <div className="relative z-[1] flex items-center justify-between gap-2">
              <span
                className={`inline-flex min-w-0 items-center gap-1.5 text-ui leading-snug ${picked ? "font-semibold text-ink" : "font-medium text-ink"}`}
              >
                {opt.icon ? <SurfaceIcon name={opt.icon} className="size-4 shrink-0" /> : null}
                <span className="min-w-0 wrap-anywhere">{opt.label}</span>
              </span>
              <span className="shrink-0 font-mono text-micro text-ink tabular-nums">
                {pct}% <span className="text-ink-subtle">({v})</span>
              </span>
            </div>
          </button>
        );
      })}
      <span className="font-mono text-micro text-ink-subtle">{total} total votes</span>
    </div>
  );
}

// =====================================================================
// CODE & DIFF VIEWER UNIT
// =====================================================================
interface DiffTab {
  label: string;
  language?: string;
  code?: string;
  lines?: { type: "ctx" | "add" | "del"; num?: string; text: string }[];
}

export function DiffUnit({ props }: { props: Props }) {
  const tabs = (props.tabs as DiffTab[]) ?? [];
  const [activeIdx, setActiveIdx] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const active = tabs[activeIdx] ?? tabs[0];
  if (!active) return null;

  const rawText = active.lines ? active.lines.map((l) => l.text).join("\n") : (active.code ?? "");

  return (
    <div className="overflow-hidden rounded-md border border-line bg-frame">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-well px-3 py-2">
        <div className="inline-flex gap-0.5 rounded-sm border border-line bg-frame p-0.5">
          {tabs.map((t, i) => (
            <button
              key={`${t.label}-${i}`}
              type="button"
              data-active={i === activeIdx}
              onClick={() => setActiveIdx(i)}
              className={SEG_BTN}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => setWrap((w) => !w)}>
            {wrap ? "No wrap" : "Wrap"}
          </Button>
          <Button
            size="sm"
            variant="neutral"
            onClick={() => {
              void navigator.clipboard?.writeText(rawText).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? <CheckIcon className="size-3.5" /> : <ClipboardDocumentIcon className="size-3.5" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>
      <pre
        className={`m-0 overflow-x-auto p-3 font-mono text-micro leading-relaxed text-ink ${wrap ? "whitespace-pre-wrap" : ""}`}
      >
        {active.lines
          ? active.lines.map((l, i) => (
              <div
                key={i}
                className={`rounded-xs px-1.5 ${
                  l.type === "add"
                    ? "bg-[color-mix(in_oklab,var(--color-accent)_14%,transparent)] text-accent-deep"
                    : l.type === "del"
                      ? "bg-[color-mix(in_oklab,var(--color-error)_14%,transparent)] text-error-ink"
                      : ""
                }`}
              >
                {l.num ? <span className="inline-block w-7 text-ink-subtle select-none">{l.num}</span> : null}
                {l.text}
              </div>
            ))
          : active.code}
      </pre>
    </div>
  );
}
