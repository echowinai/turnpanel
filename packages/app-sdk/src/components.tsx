import { type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { renderAnchor } from "./charts.js";
import { Icon, type IconName } from "./icons.js";

export type SurfaceLayoutMode = "tiled" | "single";

export interface SurfacePaneProps {
  title?: string;
  icon?: IconName | string | ReactNode;
  layout?: SurfaceLayoutMode;
  defaultLayout?: SurfaceLayoutMode;
  onLayoutChange?(layout: SurfaceLayoutMode): void;
  showLayoutToggle?: boolean;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}

/**
 * Prism Substrate container frame shared between Generative UI and App SDK apps:
 * 1px top specular sheen, optional Tiled (12-column bento grid) vs Single (unified hairline sheet) toggle,
 * icon/emoji title anchor, and an actions slot.
 */
export function SurfacePane({
  title,
  icon,
  layout,
  defaultLayout = "tiled",
  onLayoutChange,
  showLayoutToggle = true,
  actions,
  children,
  className,
}: SurfacePaneProps): ReactElement {
  const [ownLayout, setOwnLayout] = useState<SurfaceLayoutMode>(defaultLayout);
  const currentLayout = layout ?? ownLayout;
  const setLayout = (next: SurfaceLayoutMode) => {
    if (layout === undefined) setOwnLayout(next);
    onLayoutChange?.(next);
  };

  return (
    <section
      className={className ? `tp-surface-pane ${className}` : "tp-surface-pane"}
      data-layout={currentLayout}
      aria-label={title ?? "Surface"}
    >
      {title || showLayoutToggle || actions ? (
        <header className="tp-surface-head">
          <div className="tp-surface-title">
            {renderAnchor(icon, 20)}
            {title ? <span>{title}</span> : null}
          </div>
          <div className="tp-surface-actions">
            {showLayoutToggle ? (
              <fieldset className="tp-segmented" aria-label="Layout mode" style={{ margin: 0 }}>
                <button
                  type="button"
                  aria-pressed={currentLayout === "tiled"}
                  onClick={() => setLayout("tiled")}
                >
                  Tiled
                </button>
                <button
                  type="button"
                  aria-pressed={currentLayout === "single"}
                  onClick={() => setLayout("single")}
                >
                  Single
                </button>
              </fieldset>
            ) : null}
            {actions}
          </div>
        </header>
      ) : null}
      <div className="tp-surface-body">
        <div className="tp-surface-grid">{children}</div>
      </div>
    </section>
  );
}

export interface PaneProps {
  title?: string;
  icon?: IconName | string | ReactNode;
  span?: 3 | 4 | 5 | 6 | 7 | 8 | 12;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}

/** One bento tile (or hairline-divided section in Single mode) inside a SurfacePane. */
export function Pane({ title, icon, span = 12, actions, children, className }: PaneProps): ReactElement {
  return (
    <article className={className ? `tp-pane ${className}` : "tp-pane"} data-span={span}>
      {title || actions ? (
        <header className="tp-pane-head">
          <h3>
            {renderAnchor(icon, 16)}
            {title ? <span>{title}</span> : null}
          </h3>
          {actions}
        </header>
      ) : null}
      {children}
    </article>
  );
}

export interface DataTableColumn<Row extends Record<string, unknown> = Record<string, unknown>> {
  key: keyof Row & string;
  label: string;
  align?: "start" | "end";
  mono?: boolean;
  sortable?: boolean;
  render?(value: unknown, row: Row): ReactNode;
}

export interface DataTableProps<Row extends Record<string, unknown> = Record<string, unknown>> {
  columns: readonly DataTableColumn<Row>[];
  rows: readonly Row[];
  rowKey?: (row: Row, index: number) => string;
  caption?: string;
  searchable?: boolean;
  filterKey?: keyof Row & string;
  selectable?: boolean;
  selectedIds?: readonly string[];
  onSelectionChange?(ids: string[]): void;
  renderDetail?(row: Row): ReactNode;
  onExportCsv?(csv: string): void;
  emptyText?: string;
}

/** Searchable, sortable, filterable, expandable, selectable data table with CSV export. */
export function DataTable<Row extends Record<string, unknown>>({
  columns,
  rows,
  rowKey,
  caption,
  searchable = true,
  filterKey,
  selectable = false,
  selectedIds,
  onSelectionChange,
  renderDetail,
  onExportCsv,
  emptyText = "No matching rows.",
}: DataTableProps<Row>): ReactElement {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [ownSelected, setOwnSelected] = useState<string[]>([]);
  const [copiedCsv, setCopiedCsv] = useState(false);

  const selected = selectedIds ?? ownSelected;
  const setSelected = (next: string[]) => {
    if (selectedIds === undefined) setOwnSelected(next);
    onSelectionChange?.(next);
  };

  const keyOf = (row: Row, i: number) =>
    rowKey
      ? rowKey(row, i)
      : typeof row.id === "string" || typeof row.id === "number"
        ? String(row.id)
        : String(i);

  const filterValues = useMemo(() => {
    if (!filterKey) return [];
    const vals = [...new Set(rows.map((r) => String(r[filterKey] ?? "")).filter(Boolean))];
    return vals.length > 1 ? ["All", ...vals] : [];
  }, [rows, filterKey]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = rows.filter((r) => {
      if (filterKey && filter !== "All" && String(r[filterKey] ?? "") !== filter) return false;
      if (
        q &&
        !columns.some((c) =>
          String(r[c.key] ?? "")
            .toLowerCase()
            .includes(q),
        )
      )
        return false;
      return true;
    });
    if (sort) {
      const { key, dir } = sort;
      list = [...list].sort((a, b) => {
        const av = a[key];
        const bv = b[key];
        const cmp =
          typeof av === "number" && typeof bv === "number"
            ? av - bv
            : String(av ?? "").localeCompare(String(bv ?? ""), undefined, { numeric: true });
        return dir === "asc" ? cmp : -cmp;
      });
    }
    return list;
  }, [rows, query, filterKey, filter, columns, sort]);

  const toggleSort = (key: string) =>
    setSort((cur) =>
      cur && cur.key === key ? (cur.dir === "asc" ? { key, dir: "desc" } : null) : { key, dir: "asc" },
    );

  const exportCsv = () => {
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const csv = [
      columns.map((c) => esc(c.label)).join(","),
      ...filtered.map((r) => columns.map((c) => esc(r[c.key])).join(",")),
    ].join("\n");
    if (onExportCsv) {
      onExportCsv(csv);
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(csv);
    }
    setCopiedCsv(true);
    setTimeout(() => setCopiedCsv(false), 1800);
  };

  return (
    <div className="tp-datatable">
      {searchable || filterValues.length > 0 || onExportCsv ? (
        <div className="tp-datatable-bar">
          {searchable ? (
            <input
              type="search"
              aria-label={caption ? `Search ${caption}` : "Search table"}
              placeholder="Search..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ maxWidth: 260 }}
            />
          ) : null}
          <div className="tp-row">
            {filterValues.map((v) => (
              <button
                key={v}
                type="button"
                className={filter === v ? "tp-tonal" : "tp-ghost"}
                onClick={() => setFilter(v)}
                style={{ minHeight: 32, padding: "4px 10px" }}
              >
                {v}
              </button>
            ))}
            <button
              type="button"
              className="tp-ghost"
              onClick={exportCsv}
              style={{ minHeight: 32, padding: "4px 10px" }}
            >
              <Icon name="download" size={16} /> {copiedCsv ? "Copied CSV" : "Export CSV"}
            </button>
          </div>
        </div>
      ) : null}

      <div className="tp-datatable-wrap">
        <table>
          {caption ? (
            <caption className="tp-meta" style={{ padding: "8px 12px", textAlign: "left" }}>
              {caption}
            </caption>
          ) : null}
          <thead>
            <tr>
              {selectable ? <th style={{ width: 36 }} aria-label="Select" /> : null}
              {renderDetail ? <th style={{ width: 36 }} aria-label="Details" /> : null}
              {columns.map((c) => (
                <th key={c.key} style={{ textAlign: c.align === "end" ? "right" : "left" }}>
                  {c.sortable === false ? (
                    c.label
                  ) : (
                    <button type="button" className="tp-datatable-sort" onClick={() => toggleSort(c.key)}>
                      {c.label}
                      {sort?.key === c.key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}
                    </button>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length + (selectable ? 1 : 0) + (renderDetail ? 1 : 0)}
                  style={{ textAlign: "center", color: "var(--tp-color-ink-subtle)" }}
                >
                  {emptyText}
                </td>
              </tr>
            ) : (
              filtered.map((row, i) => {
                const id = keyOf(row, i);
                const isSelected = selected.includes(id);
                const isOpen = expanded.has(id);
                return (
                  <RowFragment
                    key={id}
                    id={id}
                    row={row}
                    columns={columns}
                    selectable={selectable}
                    isSelected={isSelected}
                    onToggleSelect={() =>
                      setSelected(isSelected ? selected.filter((x) => x !== id) : [...selected, id])
                    }
                    renderDetail={renderDetail}
                    isOpen={isOpen}
                    onToggleOpen={() =>
                      setExpanded((prev) => {
                        const next = new Set(prev);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      })
                    }
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RowFragment<Row extends Record<string, unknown>>({
  id,
  row,
  columns,
  selectable,
  isSelected,
  onToggleSelect,
  renderDetail,
  isOpen,
  onToggleOpen,
}: {
  id: string;
  row: Row;
  columns: readonly DataTableColumn<Row>[];
  selectable: boolean;
  isSelected: boolean;
  onToggleSelect(): void;
  renderDetail?: (row: Row) => ReactNode;
  isOpen: boolean;
  onToggleOpen(): void;
}): ReactElement {
  return (
    <>
      <tr>
        {selectable ? (
          <td>
            <input
              type="checkbox"
              aria-label={`Select row ${id}`}
              checked={isSelected}
              onChange={onToggleSelect}
            />
          </td>
        ) : null}
        {renderDetail ? (
          <td>
            <button
              type="button"
              className="tp-ghost tp-icon-button"
              aria-label={isOpen ? "Collapse details" : "Expand details"}
              aria-expanded={isOpen}
              onClick={onToggleOpen}
              style={{ width: 28, minWidth: 28, minHeight: 28 }}
            >
              <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={16} />
            </button>
          </td>
        ) : null}
        {columns.map((c) => (
          <td
            key={c.key}
            className={c.mono ? "tp-mono" : undefined}
            style={{ textAlign: c.align === "end" ? "right" : "left" }}
          >
            {c.render ? c.render(row[c.key], row) : String(row[c.key] ?? "")}
          </td>
        ))}
      </tr>
      {renderDetail && isOpen ? (
        <tr className="tp-datatable-expand">
          <td colSpan={columns.length + (selectable ? 1 : 0) + 1}>{renderDetail(row)}</td>
        </tr>
      ) : null}
    </>
  );
}

export interface CompareOption {
  id: string;
  name: string;
  icon?: IconName | string | ReactNode;
  price?: string;
  summary?: string;
  recommended?: boolean;
  specs: Record<string, string>;
}

export interface CompareMatrixProps {
  title?: string;
  options: readonly CompareOption[];
  onSelect?(id: string): void;
  selectLabel?: (option: CompareOption) => string;
}

/** Side-by-side comparison cards with recommended highlight and "Show differences only" toggle. */
export function CompareMatrix({
  title,
  options,
  onSelect,
  selectLabel = (o) => `Choose ${o.name}`,
}: CompareMatrixProps): ReactElement {
  const [diffOnly, setDiffOnly] = useState(false);
  const specKeys = useMemo(() => {
    const keys = [...new Set(options.flatMap((o) => Object.keys(o.specs)))];
    if (!diffOnly) return keys;
    return keys.filter((k) => new Set(options.map((o) => o.specs[k] ?? "")).size > 1);
  }, [options, diffOnly]);

  return (
    <div className="tp-compare">
      <div className="tp-row" style={{ justifyContent: "space-between" }}>
        {title ? <h3 style={{ margin: 0 }}>{title}</h3> : <span />}
        <label className="tp-row" style={{ margin: 0, cursor: "pointer" }}>
          <input
            type="checkbox"
            role="switch"
            aria-checked={diffOnly}
            aria-label="Show differences only"
            checked={diffOnly}
            onChange={(e) => setDiffOnly(e.target.checked)}
          />
          <span className="tp-meta">Show differences only</span>
        </label>
      </div>
      <div className="tp-compare-grid">
        {options.map((o) => (
          <article
            key={o.id}
            className="tp-compare-card"
            data-recommended={o.recommended ? "true" : undefined}
          >
            <div className="tp-row" style={{ justifyContent: "space-between" }}>
              <strong className="tp-row" style={{ gap: 6 }}>
                {renderAnchor(o.icon, 20)}
                <span>{o.name}</span>
              </strong>
              {o.recommended ? (
                <span className="tp-chip" data-tone="success">
                  Recommended
                </span>
              ) : null}
            </div>
            {o.price ? <div className="tp-metric-val">{o.price}</div> : null}
            {o.summary ? (
              <p className="tp-meta" style={{ margin: 0 }}>
                {o.summary}
              </p>
            ) : null}
            <div>
              {specKeys.map((k) => (
                <div key={k} className="tp-compare-spec">
                  <span style={{ color: "var(--tp-color-ink-subtle)" }}>{k}</span>
                  <span className="tp-mono" style={{ fontWeight: 500 }}>
                    {o.specs[k] ?? "-"}
                  </span>
                </div>
              ))}
            </div>
            {onSelect ? (
              <button
                type="button"
                className={o.recommended ? "tp-primary" : "tp-tonal"}
                onClick={() => onSelect(o.id)}
                style={{ marginTop: "auto" }}
              >
                {selectLabel(o)}
              </button>
            ) : null}
          </article>
        ))}
      </div>
    </div>
  );
}

export interface BoardItem {
  id: string;
  title: string;
  status: "todo" | "doing" | "done";
  priority?: "Low" | "Medium" | "High";
  owner?: string;
  tag?: string;
}

export interface KanbanBoardProps {
  title?: string;
  items: readonly BoardItem[];
  defaultView?: "board" | "checklist";
  onMove?(id: string, nextStatus: BoardItem["status"]): void;
  onAdd?(title: string): void;
}

const STATUS_COLS: readonly { id: BoardItem["status"]; label: string }[] = [
  { id: "todo", label: "To do" },
  { id: "doing", label: "In progress" },
  { id: "done", label: "Done" },
];

const NEXT_STATUS: Record<BoardItem["status"], BoardItem["status"]> = {
  todo: "doing",
  doing: "done",
  done: "todo",
};

/** Interactive Kanban board & checklist toggle with quick-add and accessible status progression. */
export function KanbanBoard({
  title,
  items,
  defaultView = "board",
  onMove,
  onAdd,
}: KanbanBoardProps): ReactElement {
  const [view, setView] = useState<"board" | "checklist">(defaultView);
  const [draft, setDraft] = useState("");
  const [localItems, setLocalItems] = useState<BoardItem[]>([...items]);
  const list = onMove || onAdd ? items : localItems;

  const move = (item: BoardItem) => {
    const next = NEXT_STATUS[item.status];
    if (onMove) onMove(item.id, next);
    else setLocalItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, status: next } : x)));
  };

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (onAdd) onAdd(text);
    else setLocalItems((prev) => [{ id: `item-${Date.now()}`, title: text, status: "todo" }, ...prev]);
    setDraft("");
  };

  return (
    <div className="tp-board">
      <div className="tp-row" style={{ justifyContent: "space-between" }}>
        {title ? <h3 style={{ margin: 0 }}>{title}</h3> : <span />}
        <fieldset className="tp-segmented" aria-label="Board view" style={{ margin: 0 }}>
          <button type="button" aria-pressed={view === "board"} onClick={() => setView("board")}>
            Board
          </button>
          <button type="button" aria-pressed={view === "checklist"} onClick={() => setView("checklist")}>
            Checklist
          </button>
        </fieldset>
      </div>

      <form className="tp-row" onSubmit={add} style={{ margin: 0 }}>
        <input
          aria-label="New task title"
          placeholder="Add a task..."
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" disabled={!draft.trim()} style={{ flex: "0 0 auto", whiteSpace: "nowrap" }}>
          <Icon name="plus" size={16} /> Add
        </button>
      </form>

      {view === "checklist" ? (
        <ul className="tp-list" style={{ margin: 0 }}>
          {list.map((item) => (
            <li key={item.id}>
              <input
                type="checkbox"
                aria-label={`Toggle "${item.title}"`}
                checked={item.status === "done"}
                onChange={() => move(item)}
              />
              <span
                className="tp-grow"
                style={{ textDecoration: item.status === "done" ? "line-through" : undefined }}
              >
                {item.title}
              </span>
              {item.priority ? (
                <span
                  className="tp-chip"
                  data-tone={
                    item.priority === "High" ? "error" : item.priority === "Medium" ? "warning" : undefined
                  }
                >
                  {item.priority}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <div className="tp-board-cols">
          {STATUS_COLS.map((col) => {
            const colItems = list.filter((i) => i.status === col.id);
            return (
              <div key={col.id} className="tp-board-col">
                <div className="tp-row" style={{ justifyContent: "space-between" }}>
                  <strong style={{ fontSize: "var(--tp-text-ui)" }}>{col.label}</strong>
                  <span className="tp-mono tp-meta">{colItems.length}</span>
                </div>
                {colItems.map((item) => (
                  <div key={item.id} className="tp-board-item">
                    <span style={{ fontWeight: 500 }}>{item.title}</span>
                    <div className="tp-row" style={{ justifyContent: "space-between" }}>
                      {item.priority ? (
                        <span
                          className="tp-chip"
                          data-tone={
                            item.priority === "High"
                              ? "error"
                              : item.priority === "Medium"
                                ? "warning"
                                : undefined
                          }
                        >
                          {item.priority}
                        </span>
                      ) : (
                        <span />
                      )}
                      <button
                        type="button"
                        className="tp-ghost"
                        onClick={() => move(item)}
                        style={{ minHeight: 28, padding: "2px 8px", fontSize: "var(--tp-text-micro)" }}
                      >
                        Move to {STATUS_COLS.find((c) => c.id === NEXT_STATUS[item.status])?.label}
                      </button>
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

export interface CalendarPickerProps {
  title?: string;
  year: number;
  month: number; // 1..12
  selectedDay?: number;
  slots: readonly string[];
  onConfirm?(selection: { date: string; slot: string }): void;
  confirmLabel?: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

/** Month date & time-slot picker aligned with Prism Substrate surfaces. */
export function CalendarPicker({
  title,
  year,
  month,
  selectedDay = 1,
  slots,
  onConfirm,
}: CalendarPickerProps): ReactElement {
  const [day, setDay] = useState(selectedDay);
  const [slot, setSlot] = useState(slots[0] ?? "");
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthName = MONTHS[month - 1] ?? String(month);
  const isoDate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return (
    <div className="tp-stack" style={{ gap: 12 }}>
      {title ? <h3 style={{ margin: 0 }}>{title}</h3> : null}
      <div className="tp-calendar">
        <div className="tp-stack" style={{ gap: 8 }}>
          <strong style={{ fontSize: "var(--tp-text-ui)" }}>
            {monthName} {year}
          </strong>
          <div className="tp-calendar-grid">
            {WEEKDAYS.map((w) => (
              <span key={w} className="tp-meta" style={{ textAlign: "center" }}>
                {w}
              </span>
            ))}
            {Array.from({ length: firstDow }, (_, i) => (
              <span key={`empty-${i}`} />
            ))}
            {Array.from({ length: daysInMonth }, (_, i) => {
              const d = i + 1;
              return (
                <button
                  key={d}
                  type="button"
                  className="tp-calendar-day"
                  data-selected={day === d ? "true" : undefined}
                  aria-pressed={day === d}
                  onClick={() => setDay(d)}
                >
                  {d}
                </button>
              );
            })}
          </div>
        </div>
        <div className="tp-calendar-slots">
          <span className="tp-meta">Available times</span>
          {slots.map((s) => (
            <button
              key={s}
              type="button"
              className={slot === s ? "tp-tonal" : undefined}
              aria-pressed={slot === s}
              onClick={() => setSlot(s)}
            >
              {s}
            </button>
          ))}
          {onConfirm && slot ? (
            <button
              type="button"
              className="tp-primary"
              onClick={() => onConfirm({ date: isoDate, slot })}
              style={{ marginTop: "auto" }}
            >
              Confirm slot: {monthName} {day} at {slot}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export interface SimulatorControl {
  name: string;
  label: string;
  kind: "slider" | "number" | "toggle";
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  value: number | boolean;
}

export interface SimulatorOutput {
  label: string;
  base: number;
  terms: readonly { control: string; multiplier: number }[];
  prefix?: string;
  suffix?: string;
  precision?: number;
  primary?: boolean;
}

export interface SimulatorProps {
  title?: string;
  controls: readonly SimulatorControl[];
  outputs: readonly SimulatorOutput[];
  onSubmit?(values: Record<string, number | boolean>): void;
  submitLabel?: string;
}

/** Reactive declarative calculator with sliders, numbers, toggles, and live KPI outputs. */
export function Simulator({
  title,
  controls,
  outputs,
  onSubmit,
  submitLabel = "Apply configuration",
}: SimulatorProps): ReactElement {
  const [values, setValues] = useState<Record<string, number | boolean>>(() =>
    Object.fromEntries(controls.map((c) => [c.name, c.value])),
  );

  const compute = (out: SimulatorOutput) => {
    const total = out.terms.reduce((sum, t) => {
      const raw = values[t.control];
      const num = typeof raw === "boolean" ? (raw ? 1 : 0) : Number(raw ?? 0);
      return sum + num * t.multiplier;
    }, out.base);
    const digits = out.precision ?? 0;
    const formatted = new Intl.NumberFormat(undefined, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(total);
    return `${out.prefix ?? ""}${formatted}${out.suffix ?? ""}`;
  };

  return (
    <div className="tp-stack" style={{ gap: 12 }}>
      {title ? <h3 style={{ margin: 0 }}>{title}</h3> : null}
      <div className="tp-simulator">
        <div className="tp-stack" style={{ gap: 14 }}>
          {controls.map((c) => {
            const val = values[c.name] ?? c.value;
            if (c.kind === "toggle") {
              return (
                <label key={c.name} className="tp-row" style={{ justifyContent: "space-between", margin: 0 }}>
                  <span>{c.label}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(val)}
                    onChange={(e) => setValues((prev) => ({ ...prev, [c.name]: e.target.checked }))}
                  />
                </label>
              );
            }
            return (
              <div key={c.name} className="tp-stack" style={{ gap: 6 }}>
                <div className="tp-row" style={{ justifyContent: "space-between" }}>
                  <label htmlFor={`sim-${c.name}`} style={{ margin: 0 }}>
                    {c.label}
                  </label>
                  <span className="tp-mono tp-meta">
                    {String(val)}
                    {c.unit ? ` ${c.unit}` : ""}
                  </span>
                </div>
                <input
                  id={`sim-${c.name}`}
                  type={c.kind === "slider" ? "range" : "number"}
                  min={c.min}
                  max={c.max}
                  step={c.step ?? 1}
                  value={Number(val)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [c.name]: Number(e.target.value) }))}
                />
              </div>
            );
          })}
        </div>

        <div className="tp-stack" style={{ gap: 10 }}>
          {outputs.map((o) => (
            <div key={o.label} className="tp-simulator-kpi" data-primary={o.primary ? "true" : undefined}>
              <span className="tp-meta">{o.label}</span>
              <strong className="tp-metric-val">{compute(o)}</strong>
            </div>
          ))}
          {onSubmit ? (
            <button type="button" className="tp-primary" onClick={() => onSubmit(values)}>
              {submitLabel}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export interface WeatherDay {
  day: string;
  icon?: IconName | string | ReactNode;
  condition: string;
  high: number;
  low: number;
  precip?: string;
  wind?: string;
  hourly?: readonly number[];
}

export interface WeatherCardProps {
  location: string;
  unit?: string;
  days: readonly WeatherDay[];
}

/** Multi-day weather forecast card with active day selection and temperature sparkline. */
export function WeatherCard({ location, unit = "°", days }: WeatherCardProps): ReactElement {
  const [activeIdx, setActiveIdx] = useState(0);
  const current = days[activeIdx] ?? days[0];
  return (
    <div className="tp-weather">
      <div className="tp-row" style={{ justifyContent: "space-between" }}>
        <strong style={{ fontFamily: "var(--tp-font-display)" }}>{location}</strong>
        {current ? (
          <span className="tp-meta">
            {current.day} · {current.condition}
            {current.wind ? ` · ${current.wind}` : ""}
          </span>
        ) : null}
      </div>
      <div className="tp-weather-days">
        {days.map((d, i) => (
          <button
            key={d.day}
            type="button"
            className="tp-weather-day"
            data-active={i === activeIdx ? "true" : undefined}
            aria-pressed={i === activeIdx}
            onClick={() => setActiveIdx(i)}
          >
            <span className="tp-meta">{d.day}</span>
            {renderAnchor(d.icon, 20)}
            <span className="tp-mono" style={{ fontWeight: 600 }}>
              {d.high}
              {unit}
            </span>
            <span className="tp-mono tp-meta">
              {d.low}
              {unit}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

export interface PollOption {
  id: string;
  label: string;
  icon?: IconName | string | ReactNode;
  votes: number;
}

export interface PollCardProps {
  question: string;
  options: readonly PollOption[];
  votedId?: string;
  onVote?(id: string): void;
}

/** Interactive poll widget with animated percentage share bars and emoji/icon anchors. */
export function PollCard({ question, options, votedId, onVote }: PollCardProps): ReactElement {
  const [ownVoted, setOwnVoted] = useState<string | null>(null);
  const picked = votedId ?? ownVoted;
  const total =
    options.reduce((sum, o) => sum + o.votes + (picked === o.id && votedId === undefined ? 1 : 0), 0) || 1;

  return (
    <div className="tp-poll">
      <strong style={{ fontFamily: "var(--tp-font-display)" }}>{question}</strong>
      {options.map((o) => {
        const count = o.votes + (picked === o.id && votedId === undefined ? 1 : 0);
        const pct = Math.round((count / total) * 100);
        return (
          <button
            key={o.id}
            type="button"
            className="tp-poll-opt"
            data-picked={picked === o.id ? "true" : undefined}
            aria-pressed={picked === o.id}
            onClick={() => {
              if (votedId === undefined) setOwnVoted(o.id);
              onVote?.(o.id);
            }}
          >
            <span className="tp-poll-fill" style={{ width: `${pct}%` }} aria-hidden="true" />
            <span
              className="tp-row"
              style={{ position: "relative", gap: 8, minWidth: 0, textAlign: "left", flex: "1 1 auto" }}
            >
              {renderAnchor(o.icon, 16)}
              <span style={{ overflowWrap: "anywhere" }}>{o.label}</span>
            </span>
            <span className="tp-mono tp-meta" style={{ position: "relative", flex: "0 0 auto" }}>
              {pct}%
            </span>
          </button>
        );
      })}
    </div>
  );
}

export interface DiffLine {
  type: "ctx" | "add" | "del";
  num?: string;
  text: string;
}

export interface DiffTab {
  label: string;
  lines?: readonly DiffLine[];
  code?: string;
}

export interface DiffViewerProps {
  title?: string;
  tabs: readonly DiffTab[];
  onCopy?(text: string): void;
}

/** Multi-tab diff & code viewer with line numbers, Prism token tints, and copy button. */
export function DiffViewer({ title, tabs, onCopy }: DiffViewerProps): ReactElement {
  const [active, setActive] = useState(0);
  const [copied, setCopied] = useState(false);
  const tab = tabs[active] ?? tabs[0];
  const rawText = tab?.code ?? tab?.lines?.map((l) => l.text).join("\n") ?? "";

  const copy = () => {
    if (onCopy) onCopy(rawText);
    else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(rawText);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="tp-diff">
      <div className="tp-row" style={{ justifyContent: "space-between" }}>
        <div className="tp-row">
          {title ? <strong style={{ marginRight: 8 }}>{title}</strong> : null}
          {tabs.length > 1 ? (
            <div className="tp-segmented" role="tablist">
              {tabs.map((t, i) => (
                <button
                  key={t.label}
                  type="button"
                  role="tab"
                  aria-selected={i === active}
                  onClick={() => setActive(i)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="tp-ghost"
          onClick={copy}
          style={{ minHeight: 32, padding: "4px 10px" }}
        >
          <Icon name="copy" size={16} /> {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <section className="tp-diff-code" aria-label={tab?.label ?? "Diff"}>
        {tab?.lines ? (
          tab.lines.map((l, i) => (
            <div key={`${l.num ?? i}-${i}`} className="tp-diff-line" data-kind={l.type}>
              <span style={{ color: "var(--tp-color-ink-subtle)", userSelect: "none", textAlign: "right" }}>
                {l.num ?? i + 1}
              </span>
              <span>{l.text}</span>
            </div>
          ))
        ) : (
          <pre style={{ margin: 0, background: "transparent", padding: "8px 12px" }}>
            <code>{tab?.code ?? ""}</code>
          </pre>
        )}
      </section>
    </div>
  );
}

export interface MapPlace {
  id: string;
  name: string;
  lat: number;
  lng: number;
  icon?: string;
  category?: string;
  address?: string;
  note?: string;
  walkMin?: number;
}

export interface MapViewProps {
  title?: string;
  places: readonly MapPlace[];
  route?: readonly string[];
  center?: { lat: number; lng: number };
  zoom?: number;
  onSelect?(place: MapPlace): void;
  selectLabel?: string;
}

const MAP_TILE = 256;
const MAP_COLORS = [
  "var(--tp-color-sky)",
  "var(--tp-color-accent)",
  "var(--tp-color-warning)",
  "var(--tp-color-indigo)",
  "var(--tp-color-nova)",
] as const;

function projectMercator(lat: number, lng: number, zoom: number) {
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const scale = MAP_TILE * 2 ** zoom;
  return {
    x: ((lng + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale,
  };
}

function unprojectMercator(x: number, y: number, zoom: number) {
  const scale = MAP_TILE * 2 ** zoom;
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng };
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const sa =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(sa), Math.sqrt(1 - sa));
}

/**
 * Interactive offline/CSP-safe Prism coordinate map for App SDK apps:
 * zero external network calls, drag-to-pan, damped non-passive trackpad/wheel zoom,
 * category filters, searchable place list, luminous Aurora Cyan route line, and floating popups.
 */
export function MapView({
  title,
  places,
  route = [],
  center: givenCenter,
  zoom: initialZoom = 14,
  onSelect,
  selectLabel = "Select",
}: MapViewProps): ReactElement {
  const defaultCenter = useMemo(() => {
    if (givenCenter) return givenCenter;
    if (places.length === 0) return { lat: 0, lng: 0 };
    return {
      lat: places.reduce((acc, p) => acc + p.lat, 0) / places.length,
      lng: places.reduce((acc, p) => acc + p.lng, 0) / places.length,
    };
  }, [givenCenter, places]);

  const [center, setCenter] = useState(defaultCenter);
  const [zoom, setZoom] = useState(initialZoom);
  const [category, setCategory] = useState("All");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(places[0]?.id ?? null);
  const [size, setSize] = useState({ w: 540, h: 360 });
  const viewportRef = useRef<HTMLElement>(null);
  const dragRef = useRef({ active: false, x: 0, y: 0 });
  const viewRef = useRef({ center, zoom, size });
  viewRef.current = { center, zoom, size };
  const wheelRef = useRef({ accum: 0, lastAt: 0, lastZoomAt: 0 });

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) setSize({ w: el.clientWidth, h: el.clientHeight });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const now = performance.now();
      if (now - wheelRef.current.lastZoomAt < 180) {
        wheelRef.current.accum = 0;
        return;
      }
      if (now - wheelRef.current.lastAt > 200) wheelRef.current.accum = 0;
      wheelRef.current.lastAt = now;
      const scale = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 240 : 1;
      const dy = e.deltaY * scale;
      if (dy === 0) return;
      wheelRef.current.accum += dy;
      const threshold = e.ctrlKey ? 45 : 120;
      if (Math.abs(wheelRef.current.accum) < threshold) return;
      const step = wheelRef.current.accum < 0 ? 1 : -1;
      wheelRef.current.accum = 0;
      wheelRef.current.lastZoomAt = now;
      const { center: c, zoom: z, size: s } = viewRef.current;
      const fromZ = Math.max(2, Math.min(18, Math.round(z)));
      const nextZ = Math.max(2, Math.min(18, fromZ + step));
      if (nextZ === fromZ) return;
      const rect = el.getBoundingClientRect();
      const hasLayout = rect.width > 0 && rect.height > 0;
      const ox = hasLayout ? e.clientX - rect.left - rect.width / 2 : 0;
      const oy = hasLayout ? e.clientY - rect.top - rect.height / 2 : 0;
      const curPx = projectMercator(c.lat, c.lng, fromZ);
      const anchor = unprojectMercator(curPx.x + ox, curPx.y + oy, fromZ);
      const anchorNext = projectMercator(anchor.lat, anchor.lng, nextZ);
      const nextCenter = unprojectMercator(anchorNext.x - ox, anchorNext.y - oy, nextZ);
      setZoom(nextZ);
      setCenter({ lat: Math.max(-82, Math.min(82, nextCenter.lat)), lng: nextCenter.lng });
      void s;
    };
    const prevent = (e: Event) => e.preventDefault();
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", prevent, { passive: false });
    el.addEventListener("gesturechange", prevent, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", prevent);
      el.removeEventListener("gesturechange", prevent);
    };
  }, []);

  const categories = useMemo(() => {
    const cats = [...new Set(places.map((p) => p.category).filter((c): c is string => Boolean(c)))];
    return cats.length > 0 ? ["All", ...cats] : [];
  }, [places]);

  const colorFor = (cat?: string) => {
    if (!cat) return MAP_COLORS[0];
    const idx = Math.max(0, categories.indexOf(cat) - 1);
    return MAP_COLORS[idx % MAP_COLORS.length] ?? MAP_COLORS[0];
  };

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return places.filter((p) => {
      if (category !== "All" && p.category !== category) return false;
      if (
        q &&
        !`${p.name} ${p.address ?? ""} ${p.category ?? ""} ${p.note ?? ""}`.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [places, category, query]);

  const zInt = Math.max(2, Math.min(18, Math.round(zoom)));
  const centerPx = projectMercator(center.lat, center.lng, zInt);
  const toScreen = (lat: number, lng: number) => {
    const p = projectMercator(lat, lng, zInt);
    return { x: p.x - centerPx.x + size.w / 2, y: p.y - centerPx.y + size.h / 2 };
  };

  const stops = route.map((id) => places.find((p) => p.id === id)).filter((p): p is MapPlace => Boolean(p));
  const routeKm = useMemo(() => {
    let total = 0;
    for (let i = 1; i < stops.length; i++) {
      const a = stops[i - 1];
      const b = stops[i];
      if (a && b) total += haversineKm(a, b);
    }
    return total;
  }, [stops]);

  const selected = visible.find((p) => p.id === selectedId) ?? null;
  const selectedPos = selected ? toScreen(selected.lat, selected.lng) : null;

  return (
    <div className="tp-map">
      <div className="tp-row" style={{ justifyContent: "space-between" }}>
        {title ? <h3 style={{ margin: 0 }}>{title}</h3> : <span />}
        <div className="tp-row">
          {categories.map((c) => (
            <button
              key={c}
              type="button"
              className={category === c ? "tp-tonal" : "tp-ghost"}
              onClick={() => setCategory(c)}
              style={{ minHeight: 32, padding: "4px 10px" }}
            >
              {c}
            </button>
          ))}
          <button
            type="button"
            className="tp-ghost"
            onClick={() => {
              setCenter(defaultCenter);
              setZoom(initialZoom);
            }}
            style={{ minHeight: 32, padding: "4px 10px" }}
          >
            Fit all
          </button>
        </div>
      </div>

      <div className="tp-map-layout">
        <section
          ref={viewportRef}
          aria-label={title ?? "Interactive map"}
          className="tp-map-viewport"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button, [data-map-popup]")) return;
            dragRef.current = { active: true, x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture?.(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!dragRef.current.active) return;
            const dx = e.clientX - dragRef.current.x;
            const dy = e.clientY - dragRef.current.y;
            dragRef.current.x = e.clientX;
            dragRef.current.y = e.clientY;
            const next = unprojectMercator(centerPx.x - dx, centerPx.y - dy, zInt);
            setCenter({ lat: Math.max(-82, Math.min(82, next.lat)), lng: next.lng });
          }}
          onPointerUp={() => {
            dragRef.current.active = false;
          }}
          onPointerCancel={() => {
            dragRef.current.active = false;
          }}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 800 400"
            preserveAspectRatio="none"
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0.45 }}
          >
            <defs>
              <pattern id="tp-sdk-map-grid" width="40" height="40" patternUnits="userSpaceOnUse">
                <path d="M 40 0 L 0 0 0 40" fill="none" stroke="var(--tp-color-line)" strokeWidth="1" />
              </pattern>
            </defs>
            <rect width="800" height="400" fill="url(#tp-sdk-map-grid)" />
          </svg>

          {stops.length >= 2 ? (
            <svg
              aria-hidden="true"
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
            >
              <polyline
                points={stops
                  .map((s) => {
                    const pt = toScreen(s.lat, s.lng);
                    return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
                  })
                  .join(" ")}
                fill="none"
                stroke="var(--tp-color-accent)"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : null}

          {visible.map((p, idx) => {
            const pos = toScreen(p.lat, p.lng);
            return (
              <button
                key={p.id}
                type="button"
                className="tp-map-pin"
                aria-label={p.name}
                style={{ left: pos.x, top: pos.y, background: colorFor(p.category) }}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedId((cur) => (cur === p.id ? null : p.id));
                }}
              >
                {p.icon ?? idx + 1}
              </button>
            );
          })}

          {selected && selectedPos ? (
            <div
              data-map-popup
              data-below={selectedPos.y < 160 ? "true" : undefined}
              className="tp-map-popup"
              style={{
                left: Math.max(132, Math.min(size.w - 132, selectedPos.x)),
                top: selectedPos.y,
              }}
            >
              <div className="tp-row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                <strong>
                  {selected.icon ? `${selected.icon} ` : ""}
                  {selected.name}
                </strong>
                <button
                  type="button"
                  className="tp-ghost"
                  aria-label="Close place details"
                  onClick={() => setSelectedId(null)}
                  style={{ minHeight: 24, padding: "0 6px" }}
                >
                  <Icon name="x" size={16} />
                </button>
              </div>
              {selected.address ? (
                <p className="tp-meta" style={{ margin: "4px 0" }}>
                  {selected.address}
                </p>
              ) : null}
              {selected.note ? (
                <p style={{ margin: "4px 0 8px", fontSize: "var(--tp-text-micro)" }}>{selected.note}</p>
              ) : null}
              {onSelect ? (
                <button
                  type="button"
                  className="tp-primary"
                  onClick={() => onSelect(selected)}
                  style={{ minHeight: 32 }}
                >
                  {selectLabel}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="tp-map-zoom">
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => setZoom((z) => Math.min(18, Math.round(z) + 1))}
            >
              <Icon name="plus" size={16} />
            </button>
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoom((z) => Math.max(2, Math.round(z) - 1))}
            >
              <Icon name="minus" size={16} />
            </button>
          </div>

          <div className="tp-map-hud">
            <span className="tp-chip tp-mono">
              {center.lat.toFixed(4)}, {center.lng.toFixed(4)} · z{zInt}
            </span>
            {stops.length >= 2 ? (
              <span className="tp-chip tp-mono" data-tone="success">
                {stops.length} stops · {routeKm.toFixed(1)} km
              </span>
            ) : null}
          </div>
        </section>

        <div className="tp-stack" style={{ gap: 8 }}>
          <input
            type="search"
            aria-label="Filter places"
            placeholder="Filter places..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="tp-map-list">
            {visible.map((p) => (
              <button
                key={p.id}
                type="button"
                className={selectedId === p.id ? "tp-tonal" : "tp-ghost"}
                onClick={() => {
                  setSelectedId(p.id);
                  setCenter({ lat: p.lat, lng: p.lng });
                  setZoom((z) => Math.max(z, 15));
                }}
                style={{ justifyContent: "flex-start", textAlign: "left", minHeight: 40 }}
              >
                <span className="tp-grow">
                  {p.icon ? `${p.icon} ` : ""}
                  {p.name}
                  {p.address ? (
                    <span className="tp-meta" style={{ display: "block" }}>
                      {p.address}
                    </span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
