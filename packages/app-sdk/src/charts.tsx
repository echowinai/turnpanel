import { type ReactElement, type ReactNode, useMemo, useState } from "react";
import { Icon, type IconName, iconNames } from "./icons.js";

const SERIES_COLORS = [
  "var(--tp-color-sky)",
  "var(--tp-color-accent)",
  "var(--tp-color-indigo)",
  "var(--tp-color-warning)",
  "var(--tp-color-nova)",
  "var(--tp-color-highlight)",
] as const;

const ICON_NAME_SET = new Set<string>(iconNames);

export function renderAnchor(
  anchor: IconName | string | ReactNode | undefined,
  size: 16 | 20 | 24 = 20,
): ReactNode {
  if (anchor === undefined || anchor === null || anchor === false) return null;
  if (typeof anchor !== "string") return anchor;
  if (ICON_NAME_SET.has(anchor)) {
    return <Icon name={anchor as IconName} size={size} />;
  }
  return (
    <span className="tp-emoji" aria-hidden="true">
      {anchor}
    </span>
  );
}

export type ChartVariant =
  | "bar"
  | "bar-grouped"
  | "bar-stacked"
  | "area"
  | "line"
  | "pie"
  | "donut"
  | "scatter"
  | "radar"
  | "heatmap"
  | "funnel"
  | "gauge"
  | "range";

export interface ChartSeries {
  id: string;
  label: string;
  values: readonly number[];
  color?: string;
}

export interface ChartItem {
  id: string;
  label: string;
  value: number;
  detail?: string;
  color?: string;
}

export interface ChartPoint {
  x: number;
  y: number;
  label?: string;
  group?: string;
}

export interface ChartRange {
  label: string;
  min: number;
  max: number;
  avg?: number;
}

export interface ChartProps {
  variant: ChartVariant;
  title?: string;
  unit?: string;
  categories?: readonly string[];
  series?: readonly ChartSeries[];
  items?: readonly ChartItem[];
  points?: readonly ChartPoint[];
  ranges?: readonly ChartRange[];
  rows?: readonly string[];
  columns?: readonly string[];
  matrix?: readonly (readonly number[])[];
  height?: number;
}

function fmtNum(n: number, unit?: string): string {
  const rounded = Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 10) / 10;
  const formatted = new Intl.NumberFormat().format(rounded);
  return unit ? `${formatted} ${unit}` : formatted;
}

function polar(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  startDeg: number,
  endDeg: number,
): string {
  const span = Math.max(0.5, Math.min(359.5, endDeg - startDeg));
  const large = span > 180 ? 1 : 0;
  const sOut = polar(cx, cy, rOuter, startDeg);
  const eOut = polar(cx, cy, rOuter, startDeg + span);
  if (rInner <= 0) {
    return `M ${cx} ${cy} L ${sOut.x.toFixed(2)} ${sOut.y.toFixed(2)} A ${rOuter} ${rOuter} 0 ${large} 1 ${eOut.x.toFixed(2)} ${eOut.y.toFixed(2)} Z`;
  }
  const sIn = polar(cx, cy, rInner, startDeg + span);
  const eIn = polar(cx, cy, rInner, startDeg);
  return [
    `M ${sOut.x.toFixed(2)} ${sOut.y.toFixed(2)}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${eOut.x.toFixed(2)} ${eOut.y.toFixed(2)}`,
    `L ${sIn.x.toFixed(2)} ${sIn.y.toFixed(2)}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${eIn.x.toFixed(2)} ${eIn.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

/**
 * Unified Prism Substrate interactive SVG chart suite (13 variants), zero external dependencies,
 * 100% token-coloured for Obsidian Dark and Luminous Pearl Light.
 */
export function Chart(props: ChartProps): ReactElement {
  const { variant, title, unit, height = 220 } = props;
  const series = props.series ?? [];
  const categories = props.categories ?? [];
  const items = props.items ?? [];
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [pieMode, setPieMode] = useState<"pie" | "donut">(variant === "pie" ? "pie" : "donut");

  const activeSeries = useMemo(() => series.filter((s) => !hidden.has(s.id)), [series, hidden]);
  const toggleSeries = (id: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < series.length - 1) next.add(id);
      return next;
    });

  if (variant === "pie" || variant === "donut") {
    const total = items.reduce((sum, i) => sum + Math.max(0, i.value), 0) || 1;
    let cursor = 0;
    const slices = items.map((item, idx) => {
      const frac = Math.max(0, item.value) / total;
      const start = cursor;
      const end = cursor + frac * 360;
      cursor = end;
      return {
        ...item,
        idx,
        pct: Math.round(frac * 100),
        start,
        end,
        color: item.color ?? SERIES_COLORS[idx % SERIES_COLORS.length] ?? SERIES_COLORS[0],
      };
    });
    const focused = activeIdx !== null ? slices[activeIdx] : null;

    return (
      <figure className="tp-chart" aria-label={title ?? "Chart"}>
        <div className="tp-chart-head">
          {title ? <h4>{title}</h4> : <span />}
          <fieldset className="tp-segmented" aria-label="Chart mode" style={{ margin: 0 }}>
            <button type="button" aria-pressed={pieMode === "donut"} onClick={() => setPieMode("donut")}>
              Donut
            </button>
            <button type="button" aria-pressed={pieMode === "pie"} onClick={() => setPieMode("pie")}>
              Pie
            </button>
          </fieldset>
        </div>
        <div className="tp-chart-pie-wrap">
          <svg
            role="img"
            aria-label={title ?? "Pie chart"}
            viewBox="0 0 180 180"
            className="tp-chart-svg"
            style={{ maxWidth: 180, marginInline: "auto" }}
          >
            {slices.map((s) => (
              // biome-ignore lint/a11y/noStaticElementInteractions: SVG hover preview paired with keyboard legend buttons below
              <path
                key={s.id}
                d={arcPath(
                  90,
                  90,
                  activeIdx === s.idx ? 78 : 72,
                  pieMode === "donut" ? 46 : 0,
                  s.start,
                  s.end,
                )}
                fill={s.color}
                opacity={activeIdx === null || activeIdx === s.idx ? 1 : 0.45}
                onMouseEnter={() => setActiveIdx(s.idx)}
                onMouseLeave={() => setActiveIdx(null)}
                style={{ cursor: "pointer", transition: "opacity 140ms ease-out" }}
              >
                <title>{`${s.label}: ${fmtNum(s.value, unit)} (${s.pct}%)`}</title>
              </path>
            ))}
            {pieMode === "donut" ? (
              <g textAnchor="middle" fill="var(--tp-color-ink)">
                <text x={90} y={86} fontSize="18" fontWeight="600" fontFamily="var(--tp-font-mono)">
                  {focused ? `${focused.pct}%` : fmtNum(total)}
                </text>
                <text x={90} y={104} fontSize="11" fill="var(--tp-color-ink-subtle)">
                  {focused ? focused.label.slice(0, 14) : "Total"}
                </text>
              </g>
            ) : null}
          </svg>
          <div className="tp-stack" style={{ gap: 8 }}>
            {slices.map((s) => (
              <button
                key={s.id}
                type="button"
                className="tp-ghost tp-row"
                style={{ justifyContent: "space-between", minHeight: 32, padding: "4px 8px" }}
                onMouseEnter={() => setActiveIdx(s.idx)}
                onMouseLeave={() => setActiveIdx(null)}
                onClick={() => setActiveIdx((cur) => (cur === s.idx ? null : s.idx))}
              >
                <span className="tp-row" style={{ gap: 8 }}>
                  <span className="tp-dot" style={{ background: s.color }} />
                  <span>{s.label}</span>
                </span>
                <span className="tp-mono tp-meta">
                  {fmtNum(s.value, unit)} ({s.pct}%)
                </span>
              </button>
            ))}
          </div>
        </div>
      </figure>
    );
  }

  if (variant === "funnel") {
    const top = Math.max(1, items[0]?.value ?? 1);
    return (
      <figure className="tp-chart" aria-label={title ?? "Funnel chart"}>
        {title ? (
          <div className="tp-chart-head">
            <h4>{title}</h4>
          </div>
        ) : null}
        <div className="tp-chart-funnel">
          {items.map((item, idx) => {
            const pct = Math.max(4, Math.round((item.value / top) * 100));
            const prev = idx > 0 ? (items[idx - 1]?.value ?? item.value) : item.value;
            const stepPct = prev > 0 ? Math.round((item.value / prev) * 100) : 100;
            const color = item.color ?? SERIES_COLORS[idx % SERIES_COLORS.length] ?? SERIES_COLORS[0];
            return (
              <div key={item.id} className="tp-chart-funnel-row">
                <div className="tp-row" style={{ justifyContent: "space-between" }}>
                  <span>{item.label}</span>
                  <span className="tp-mono tp-meta">
                    {fmtNum(item.value, unit)} {idx > 0 ? `(${stepPct}% step)` : "(100%)"}
                  </span>
                </div>
                <div className="tp-chart-funnel-track">
                  <div className="tp-chart-funnel-bar" style={{ width: `${pct}%`, background: color }} />
                </div>
              </div>
            );
          })}
        </div>
      </figure>
    );
  }

  if (variant === "gauge") {
    return (
      <figure className="tp-chart" aria-label={title ?? "Gauge chart"}>
        {title ? (
          <div className="tp-chart-head">
            <h4>{title}</h4>
          </div>
        ) : null}
        <div className="tp-chart-gauges">
          {items.map((item, idx) => {
            const pct = Math.max(0, Math.min(100, item.value));
            const color =
              item.color ??
              (pct >= 90
                ? "var(--tp-color-error)"
                : pct >= 70
                  ? "var(--tp-color-warning)"
                  : (SERIES_COLORS[idx % SERIES_COLORS.length] ?? SERIES_COLORS[0]));
            const r = 46;
            const len = Math.PI * r;
            return (
              <div key={item.id} className="tp-chart-gauge">
                <svg
                  role="img"
                  aria-label={`${item.label} ${pct}%`}
                  viewBox="0 0 120 74"
                  width="120"
                  height="74"
                >
                  <path
                    d="M 14 62 A 46 46 0 0 1 106 62"
                    fill="none"
                    stroke="var(--tp-color-line)"
                    strokeWidth="9"
                    strokeLinecap="round"
                  />
                  <path
                    d="M 14 62 A 46 46 0 0 1 106 62"
                    fill="none"
                    stroke={color}
                    strokeWidth="9"
                    strokeLinecap="round"
                    strokeDasharray={len}
                    strokeDashoffset={len * (1 - pct / 100)}
                  />
                  <text
                    x={60}
                    y={56}
                    textAnchor="middle"
                    fill="var(--tp-color-ink)"
                    fontFamily="var(--tp-font-mono)"
                    fontSize="18"
                    fontWeight="600"
                  >
                    {Math.round(pct)}%
                  </text>
                </svg>
                <strong style={{ fontSize: "var(--tp-text-ui)" }}>{item.label}</strong>
                {item.detail ? <span className="tp-meta">{item.detail}</span> : null}
              </div>
            );
          })}
        </div>
      </figure>
    );
  }

  if (variant === "heatmap") {
    const cols = props.columns ?? [];
    const rows = props.rows ?? [];
    const matrix = props.matrix ?? [];
    const flat = matrix.flat();
    const min = Math.min(...flat, 0);
    const max = Math.max(...flat, 1);
    const span = Math.max(1e-6, max - min);
    return (
      <figure className="tp-chart" aria-label={title ?? "Heatmap"}>
        {title ? (
          <div className="tp-chart-head">
            <h4>{title}</h4>
          </div>
        ) : null}
        <div
          className="tp-chart-heat"
          style={{ gridTemplateColumns: `auto repeat(${Math.max(1, cols.length)}, minmax(38px, 1fr))` }}
        >
          <span />
          {cols.map((c) => (
            <span key={c} className="tp-meta" style={{ textAlign: "center" }}>
              {c}
            </span>
          ))}
          {rows.map((r, ri) => (
            <div key={r} style={{ display: "contents" }}>
              <span className="tp-meta" style={{ alignSelf: "center", paddingRight: 8 }}>
                {r}
              </span>
              {cols.map((c, ci) => {
                const v = matrix[ri]?.[ci] ?? 0;
                const intensity = Math.round(12 + ((v - min) / span) * 62);
                return (
                  <div
                    key={`${r}-${c}`}
                    className="tp-chart-heat-cell"
                    title={`${r} · ${c}: ${fmtNum(v, unit)}`}
                    style={{
                      background: `color-mix(in oklab, var(--tp-color-sky) ${intensity}%, var(--tp-color-well))`,
                      color: "var(--tp-color-ink)",
                    }}
                  >
                    {fmtNum(v)}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </figure>
    );
  }

  if (variant === "range") {
    const ranges = props.ranges ?? [];
    const minV = Math.min(...ranges.map((r) => r.min), 0);
    const maxV = Math.max(...ranges.map((r) => r.max), 1);
    const span = Math.max(1e-6, maxV - minV);
    return (
      <figure className="tp-chart" aria-label={title ?? "Range chart"}>
        {title ? (
          <div className="tp-chart-head">
            <h4>{title}</h4>
          </div>
        ) : null}
        <div className="tp-stack" style={{ gap: 10 }}>
          {ranges.map((r) => {
            const left = ((r.min - minV) / span) * 100;
            const width = Math.max(2, ((r.max - r.min) / span) * 100);
            const avgLeft = r.avg !== undefined ? ((r.avg - minV) / span) * 100 : null;
            return (
              <div key={r.label} className="tp-stack" style={{ gap: 4 }}>
                <div className="tp-row" style={{ justifyContent: "space-between" }}>
                  <span>{r.label}</span>
                  <span className="tp-mono tp-meta">
                    {fmtNum(r.min, unit)} to {fmtNum(r.max, unit)}
                  </span>
                </div>
                <div
                  style={{
                    position: "relative",
                    height: 12,
                    borderRadius: 999,
                    background: "var(--tp-color-well)",
                  }}
                >
                  <div
                    style={{
                      position: "absolute",
                      left: `${left}%`,
                      width: `${width}%`,
                      top: 0,
                      bottom: 0,
                      borderRadius: 999,
                      background: "var(--tp-color-sky)",
                    }}
                  />
                  {avgLeft !== null ? (
                    <div
                      style={{
                        position: "absolute",
                        left: `${avgLeft}%`,
                        top: -2,
                        width: 16,
                        height: 16,
                        borderRadius: 999,
                        transform: "translateX(-50%)",
                        background: "var(--tp-color-accent)",
                        border: "2px solid var(--tp-color-sheet)",
                      }}
                    />
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </figure>
    );
  }

  if (variant === "scatter") {
    const points = props.points ?? [];
    const groups = [...new Set(points.map((p) => p.group ?? "Series"))];
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const minX = Math.min(...xs, 0);
    const maxX = Math.max(...xs, 1);
    const minY = Math.min(...ys, 0);
    const maxY = Math.max(...ys, 1);
    const W = 520;
    const H = height;
    const pad = { l: 42, r: 16, t: 14, b: 28 };
    const sx = (x: number) => pad.l + ((x - minX) / Math.max(1e-6, maxX - minX)) * (W - pad.l - pad.r);
    const sy = (y: number) => H - pad.b - ((y - minY) / Math.max(1e-6, maxY - minY)) * (H - pad.t - pad.b);
    const focused = activeIdx !== null ? points[activeIdx] : null;
    return (
      <figure className="tp-chart" aria-label={title ?? "Scatter plot"}>
        <div className="tp-chart-head">
          {title ? <h4>{title}</h4> : <span />}
          {focused ? (
            <span className="tp-chart-tip">
              {focused.label ?? focused.group ?? "Point"}: ({fmtNum(focused.x)}, {fmtNum(focused.y, unit)})
            </span>
          ) : null}
        </div>
        <svg
          role="img"
          aria-label={title ?? "Scatter plot"}
          viewBox={`0 0 ${W} ${H}`}
          className="tp-chart-svg"
        >
          {[0, 0.5, 1].map((t) => {
            const y = pad.t + t * (H - pad.t - pad.b);
            return <line key={t} x1={pad.l} x2={W - pad.r} y1={y} y2={y} stroke="var(--tp-color-line)" />;
          })}
          {points.map((p, idx) => {
            const gIdx = Math.max(0, groups.indexOf(p.group ?? "Series"));
            const color = SERIES_COLORS[gIdx % SERIES_COLORS.length] ?? SERIES_COLORS[0];
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: SVG scatter hover readout with title fallback
              <circle
                key={`${p.x}-${p.y}-${idx}`}
                cx={sx(p.x)}
                cy={sy(p.y)}
                r={activeIdx === idx ? 7 : 5}
                fill={color}
                opacity={activeIdx === null || activeIdx === idx ? 0.9 : 0.4}
                onMouseEnter={() => setActiveIdx(idx)}
                onMouseLeave={() => setActiveIdx(null)}
                style={{ cursor: "pointer" }}
              >
                <title>{`${p.label ?? "Point"}: (${p.x}, ${p.y})`}</title>
              </circle>
            );
          })}
        </svg>
      </figure>
    );
  }

  if (variant === "radar") {
    const axes = categories.length > 0 ? categories : ["A", "B", "C", "D", "E"];
    const maxV = Math.max(1, ...activeSeries.flatMap((s) => s.values));
    const cx = 140;
    const cy = 120;
    const R = 88;
    const step = 360 / axes.length;
    return (
      <figure className="tp-chart" aria-label={title ?? "Radar chart"}>
        <div className="tp-chart-head">
          {title ? <h4>{title}</h4> : <span />}
          <div className="tp-chart-legend">
            {series.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className="tp-chart-pill"
                data-off={hidden.has(s.id)}
                onClick={() => toggleSeries(s.id)}
              >
                <span
                  className="tp-dot"
                  style={{ background: s.color ?? SERIES_COLORS[idx % SERIES_COLORS.length] }}
                />
                {s.label}
              </button>
            ))}
          </div>
        </div>
        <svg
          role="img"
          aria-label={title ?? "Radar chart"}
          viewBox="0 0 280 240"
          className="tp-chart-svg"
          style={{ maxHeight: 240 }}
        >
          {[0.33, 0.66, 1].map((ring) => (
            <polygon
              key={ring}
              points={axes
                .map((_, i) => {
                  const p = polar(cx, cy, R * ring, i * step);
                  return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
                })
                .join(" ")}
              fill="none"
              stroke="var(--tp-color-line)"
            />
          ))}
          {axes.map((axis, i) => {
            const p = polar(cx, cy, R + 16, i * step);
            return (
              <text
                key={axis}
                x={p.x}
                y={p.y}
                textAnchor="middle"
                fontSize="11"
                fill="var(--tp-color-ink-subtle)"
              >
                {axis}
              </text>
            );
          })}
          {activeSeries.map((s, idx) => {
            const color = s.color ?? SERIES_COLORS[idx % SERIES_COLORS.length] ?? SERIES_COLORS[0];
            const pts = axes
              .map((_, i) => {
                const v = Math.max(0, s.values[i] ?? 0);
                const p = polar(cx, cy, (v / maxV) * R, i * step);
                return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
              })
              .join(" ");
            return (
              <polygon
                key={s.id}
                points={pts}
                fill={color}
                fillOpacity="0.18"
                stroke={color}
                strokeWidth="2"
              />
            );
          })}
        </svg>
      </figure>
    );
  }

  // Cartesian variants: bar, bar-grouped, bar-stacked, area, line
  const W = 560;
  const H = height;
  const pad = { l: 44, r: 16, t: 14, b: 30 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const count = Math.max(1, categories.length, ...activeSeries.map((s) => s.values.length));
  const isStacked = variant === "bar-stacked";
  const maxVal = Math.max(
    1,
    ...(isStacked
      ? Array.from({ length: count }, (_, i) =>
          activeSeries.reduce((sum, s) => sum + Math.max(0, s.values[i] ?? 0), 0),
        )
      : activeSeries.flatMap((s) => s.values)),
  );
  const yOf = (v: number) => pad.t + plotH - (Math.max(0, v) / maxVal) * plotH;
  const xStep = plotW / count;
  const activeSummary =
    activeIdx !== null
      ? `${categories[activeIdx] ?? `#${activeIdx + 1}`}: ${activeSeries
          .map((s) => `${s.label} ${fmtNum(s.values[activeIdx] ?? 0, unit)}`)
          .join(" · ")}`
      : null;

  return (
    <figure className="tp-chart" aria-label={title ?? "Chart"}>
      <div className="tp-chart-head">
        {title ? <h4>{title}</h4> : <span />}
        {series.length > 1 ? (
          <div className="tp-chart-legend">
            {series.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className="tp-chart-pill"
                data-off={hidden.has(s.id)}
                onClick={() => toggleSeries(s.id)}
              >
                <span
                  className="tp-dot"
                  style={{ background: s.color ?? SERIES_COLORS[idx % SERIES_COLORS.length] }}
                />
                {s.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {activeSummary ? <div className="tp-chart-tip">{activeSummary}</div> : null}

      <svg role="img" aria-label={title ?? "Chart"} viewBox={`0 0 ${W} ${H}`} className="tp-chart-svg">
        {[0, 0.5, 1].map((t) => {
          const val = maxVal * (1 - t);
          const y = pad.t + t * plotH;
          return (
            <g key={t}>
              <line x1={pad.l} x2={W - pad.r} y1={y} y2={y} stroke="var(--tp-color-line)" />
              <text
                x={pad.l - 6}
                y={y + 4}
                textAnchor="end"
                fontSize="11"
                fontFamily="var(--tp-font-mono)"
                fill="var(--tp-color-ink-subtle)"
              >
                {fmtNum(val)}
              </text>
            </g>
          );
        })}

        {variant === "area" || variant === "line"
          ? activeSeries.map((s, sIdx) => {
              const color = s.color ?? SERIES_COLORS[sIdx % SERIES_COLORS.length] ?? SERIES_COLORS[0];
              const pts = Array.from({ length: count }, (_, i) => ({
                x: pad.l + xStep * (i + 0.5),
                y: yOf(s.values[i] ?? 0),
              }));
              const lineAttr = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
              const areaAttr =
                pts.length > 0
                  ? `${pad.l + xStep * 0.5},${pad.t + plotH} ${lineAttr} ${pts[pts.length - 1]?.x.toFixed(1)},${pad.t + plotH}`
                  : "";
              return (
                <g key={s.id}>
                  {variant === "area" && areaAttr ? (
                    <polygon points={areaAttr} fill={color} fillOpacity="0.16" />
                  ) : null}
                  <polyline
                    points={lineAttr}
                    fill="none"
                    stroke={color}
                    strokeWidth="2.5"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  {pts.map((p, i) => (
                    <circle key={`${s.id}-${i}`} cx={p.x} cy={p.y} r={activeIdx === i ? 5 : 3} fill={color} />
                  ))}
                </g>
              );
            })
          : Array.from({ length: count }, (_, i) => {
              const groupX = pad.l + i * xStep + xStep * 0.14;
              const groupW = xStep * 0.72;
              if (isStacked) {
                let acc = 0;
                return (
                  <g key={`stk-${i}`}>
                    {activeSeries.map((s, sIdx) => {
                      const v = Math.max(0, s.values[i] ?? 0);
                      const y1 = yOf(acc + v);
                      const y0 = yOf(acc);
                      acc += v;
                      const color = s.color ?? SERIES_COLORS[sIdx % SERIES_COLORS.length] ?? SERIES_COLORS[0];
                      return (
                        <rect
                          key={s.id}
                          x={groupX}
                          y={y1}
                          width={groupW}
                          height={Math.max(0, y0 - y1)}
                          rx={3}
                          fill={color}
                          opacity={activeIdx === null || activeIdx === i ? 1 : 0.45}
                        />
                      );
                    })}
                  </g>
                );
              }
              const bw = groupW / Math.max(1, activeSeries.length);
              return (
                <g key={`bar-${i}`}>
                  {activeSeries.map((s, sIdx) => {
                    const v = Math.max(0, s.values[i] ?? 0);
                    const y = yOf(v);
                    const color = s.color ?? SERIES_COLORS[sIdx % SERIES_COLORS.length] ?? SERIES_COLORS[0];
                    return (
                      <rect
                        key={s.id}
                        x={groupX + sIdx * bw + 1}
                        y={y}
                        width={Math.max(4, bw - 2)}
                        height={Math.max(0, pad.t + plotH - y)}
                        rx={4}
                        fill={color}
                        opacity={activeIdx === null || activeIdx === i ? 1 : 0.45}
                      />
                    );
                  })}
                </g>
              );
            })}

        {/* Hover columns & x-axis labels */}
        {Array.from({ length: count }, (_, i) => {
          const cx = pad.l + xStep * (i + 0.5);
          return (
            <g key={`col-${i}`}>
              {categories[i] ? (
                <text x={cx} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--tp-color-ink-subtle)">
                  {categories[i]}
                </text>
              ) : null}
              {/* biome-ignore lint/a11y/noStaticElementInteractions: invisible SVG column hover overlay */}
              <rect
                x={pad.l + i * xStep}
                y={pad.t}
                width={xStep}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setActiveIdx(i)}
                onMouseLeave={() => setActiveIdx(null)}
                style={{ cursor: "crosshair" }}
              />
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

export interface MetricCardProps {
  label: string;
  value: string | number;
  unit?: string;
  delta?: string;
  tone?: "neutral" | "success" | "warning" | "error";
  icon?: IconName | string | ReactNode;
  sparkline?: readonly number[];
}

/**
 * KPI readout card matching TurnPanel's Prism Substrate metrics, with optional emoji/icon anchor,
 * delta tone badge, and interactive hover-scrubbable SVG sparkline.
 */
export function MetricCard({
  label,
  value,
  unit,
  delta,
  tone = "neutral",
  icon,
  sparkline,
}: MetricCardProps): ReactElement {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const pts = sparkline && sparkline.length > 1 ? sparkline : null;
  const displayValue =
    hoverIdx !== null && pts && pts[hoverIdx] !== undefined
      ? fmtNum(pts[hoverIdx], unit)
      : `${value}${unit ? ` ${unit}` : ""}`;

  const sparkSvg = useMemo(() => {
    if (!pts) return null;
    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = Math.max(1e-6, max - min);
    return pts.map((v, i) => ({
      x: (i / (pts.length - 1)) * 180,
      y: 34 - ((v - min) / span) * 28,
      v,
    }));
  }, [pts]);

  const stroke =
    tone === "success"
      ? "var(--tp-color-accent)"
      : tone === "warning"
        ? "var(--tp-color-warning)"
        : tone === "error"
          ? "var(--tp-color-error)"
          : "var(--tp-color-sky)";

  return (
    <div className="tp-metric">
      <div className="tp-metric-head">
        <span className="tp-row" style={{ gap: 6 }}>
          {renderAnchor(icon, 16)}
          <span>{label}</span>
        </span>
        {delta ? (
          <span className="tp-metric-delta" data-tone={tone}>
            {delta}
          </span>
        ) : null}
      </div>
      <div className="tp-metric-val">{displayValue}</div>
      {sparkSvg ? (
        <svg
          role="img"
          aria-label={`${label} trend`}
          viewBox="0 0 180 40"
          preserveAspectRatio="none"
          className="tp-sparkline"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <polyline
            points={sparkSvg.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
            fill="none"
            stroke={stroke}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {sparkSvg.map((p, i) => (
            <g key={`${p.x}-${i}`}>
              {hoverIdx === i ? <circle cx={p.x} cy={p.y} r={3.5} fill={stroke} /> : null}
              {/* biome-ignore lint/a11y/noStaticElementInteractions: invisible SVG sparkline scrub overlay */}
              <rect
                x={Math.max(0, p.x - 180 / (sparkSvg.length * 2))}
                y={0}
                width={180 / sparkSvg.length}
                height={40}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
              />
            </g>
          ))}
        </svg>
      ) : null}
    </div>
  );
}
