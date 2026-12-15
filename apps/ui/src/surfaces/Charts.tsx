import type { ChartVariant } from "@turnpanel/ui-schema";
import { useEffect, useId, useRef, useState } from "react";
import { useSurface } from "./context";

type Props = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const CHART_PALETTE = [
  "var(--color-accent)",
  "var(--color-sky)",
  "var(--color-indigo)",
  "var(--color-warning)",
  "var(--color-nova)",
  "var(--color-highlight)",
] as const;

function colorAt(index: number): string {
  return CHART_PALETTE[index % CHART_PALETTE.length] ?? "var(--color-accent)";
}

function formatCompact(n: number): string {
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n * 100) / 100);
}

interface Point2D {
  x: number;
  y: number;
}

function catmullRomPath(pts: Point2D[]): string {
  if (pts.length < 2) return "";
  const first = pts[0];
  if (!first) return "";
  let d = `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)] ?? first;
    const p1 = pts[i] ?? first;
    const p2 = pts[i + 1] ?? first;
    const p3 = pts[Math.min(pts.length - 1, i + 2)] ?? p2;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function linearPath(pts: Point2D[]): string {
  return pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
}

function arcPath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  startA: number,
  endA: number,
): string {
  const x1 = cx + rOuter * Math.cos(startA);
  const y1 = cy + rOuter * Math.sin(startA);
  const x2 = cx + rOuter * Math.cos(endA);
  const y2 = cy + rOuter * Math.sin(endA);
  const large = endA - startA > Math.PI ? 1 : 0;
  if (rInner <= 0) {
    return `M ${cx} ${cy} L ${x1} ${y1} A ${rOuter} ${rOuter} 0 ${large} 1 ${x2} ${y2} Z`;
  }
  const x3 = cx + rInner * Math.cos(endA);
  const y3 = cy + rInner * Math.sin(endA);
  const x4 = cx + rInner * Math.cos(startA);
  const y4 = cy + rInner * Math.sin(startA);
  return `M ${x1} ${y1} A ${rOuter} ${rOuter} 0 ${large} 1 ${x2} ${y2} L ${x3} ${y3} A ${rInner} ${rInner} 0 ${large} 0 ${x4} ${y4} Z`;
}

const SEG_BTN =
  "h-7 rounded-xs px-2.5 text-micro font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:bg-sheet data-[active=true]:font-semibold data-[active=true]:text-ink";

function LegendChips({
  items,
  hidden,
  onToggle,
}: {
  items: { key: string; label: string; color: string }[];
  hidden: Set<string>;
  onToggle: (key: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((it) => {
        const off = hidden.has(it.key);
        return (
          <button
            key={it.key}
            type="button"
            aria-pressed={!off}
            onClick={() => onToggle(it.key)}
            className={`inline-flex items-center gap-1.5 rounded-full border border-line bg-well px-2.5 py-1 text-micro transition-opacity hover:bg-wash ${off ? "opacity-45 line-through" : "text-ink"}`}
          >
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{ background: it.color }}
            />
            <span>{it.label}</span>
          </button>
        );
      })}
    </div>
  );
}

// Use CSS pixels for plot geometry so text, dots and strokes keep their size as panes resize.
function usePlotWidth(initialWidth: number, hasPlot = true) {
  const ref = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(initialWidth);

  useEffect(() => {
    const svg = ref.current;
    if (!hasPlot || !svg || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const nextWidth = entry?.contentRect.width;
      if (nextWidth && nextWidth > 0) setWidth(nextWidth);
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, [hasPlot]);

  return { ref, width };
}

/** Interactive scrubbable sparkline used inside MetricUnit and WeatherUnit. */
export function Sparkline({
  values,
  labels,
  color = "var(--color-accent)",
  onHover,
}: {
  values: number[];
  labels?: string[] | undefined;
  color?: string;
  onHover?: (pt: { value: number; label: string; index: number } | null) => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const { ref, width: W } = usePlotWidth(180, values.length >= 2);
  if (values.length < 2) return null;
  const H = 40;
  const pad = 4;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => ({
    x: pad + (i / (values.length - 1)) * (W - pad * 2),
    y: pad + (H - pad * 2) - ((v - min) / span) * (H - pad * 2),
  }));
  const lineD = catmullRomPath(pts);
  const last = pts[pts.length - 1];
  const first = pts[0];
  const areaD = last && first ? `${lineD} L ${last.x} ${H} L ${first.x} ${H} Z` : "";
  const activePt = hoverIdx !== null ? pts[hoverIdx] : undefined;

  return (
    <svg
      ref={ref}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      className="block w-full overflow-visible"
      aria-hidden="true"
      onMouseLeave={() => {
        setHoverIdx(null);
        onHover?.(null);
      }}
    >
      {areaD ? <path d={areaD} fill={color} fillOpacity="0.14" /> : null}
      <path d={lineD} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" />
      {activePt ? (
        <circle
          cx={activePt.x}
          cy={activePt.y}
          r="3.5"
          fill={color}
          stroke="var(--color-sheet)"
          strokeWidth="1.5"
        />
      ) : null}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer scrubber over decorative sparkline */}
      <rect
        x="0"
        y="0"
        width={W}
        height={H}
        fill="transparent"
        className="cursor-ew-resize"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const frac = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
          const idx = Math.round(frac * (values.length - 1));
          setHoverIdx(idx);
          const v = values[idx];
          if (v !== undefined) {
            onHover?.({ value: v, label: labels?.[idx] ?? `#${idx + 1}`, index: idx });
          }
        }}
      />
    </svg>
  );
}

/**
 * TurnPanel Charting Suite (surfaces.md section 2).
 * Renders interactive SVG charts bound to Prism Substrate tokens with zero external dependencies.
 */
export function ChartUnit({ props }: { props: Props }) {
  const titleId = useId();
  const variant = (str(props.variant) || "bar") as ChartVariant;
  const title = str(props.title);
  const unit = str(props.unit);
  const action = typeof props.action === "string" ? props.action : undefined;

  return (
    <figure aria-labelledby={titleId} className="flex w-full min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <figcaption id={titleId} className="font-display text-ui font-semibold text-ink wrap-anywhere">
          {title}
        </figcaption>
        {unit ? <span className="font-mono text-micro text-ink-subtle">{unit}</span> : null}
      </div>
      <ChartBody variant={variant} props={props} unit={unit} action={action} />
    </figure>
  );
}

function ChartBody({
  variant,
  props,
  unit,
  action,
}: {
  variant: ChartVariant;
  props: Props;
  unit: string;
  action: string | undefined;
}) {
  switch (variant) {
    case "bar":
      return <SignedHorizontalBar props={props} unit={unit} action={action} />;
    case "bar-grouped":
    case "bar-stacked":
      return (
        <MultiSeriesBarChart
          props={props}
          unit={unit}
          action={action}
          initialMode={variant === "bar-stacked" ? "stacked" : "grouped"}
        />
      );
    case "area":
    case "line":
      return <AreaLineChart props={props} unit={unit} action={action} initialFilled={variant === "area"} />;
    case "pie":
    case "donut":
      return <PieDonutChart props={props} unit={unit} action={action} initialDonut={variant === "donut"} />;
    case "scatter":
      return <ScatterChart props={props} action={action} />;
    case "radar":
      return <RadarChart props={props} />;
    case "heatmap":
      return <HeatmapChart props={props} />;
    case "funnel":
      return <FunnelChart props={props} action={action} />;
    case "gauge":
      return <GaugeChart props={props} />;
    case "range":
      return <RangeBandChart props={props} unit={unit} />;
  }
}

function SignedHorizontalBar({
  props,
  unit,
  action,
}: {
  props: Props;
  unit: string;
  action: string | undefined;
}) {
  const surface = useSurface();
  const items = (props.items as { id?: string; label: string; value: number }[]) ?? [];
  const values = items.map((it) => it.value);
  const scale = Math.max(...values.map(Math.abs)) || 1;
  const min = Math.min(0, ...values) / scale;
  const max = Math.max(0, ...values) / scale;
  const span = max - min || 1;
  const position = (value: number) => ((value / scale - min) / span) * 100;
  const zero = position(0);
  const suffix = unit ? ` ${unit}` : "";

  return (
    <ul className="flex flex-col gap-2.5">
      {items.map((it, index) => {
        const end = position(it.value);
        const negative = it.value < 0;
        const interactive = Boolean(action && !surface.disabled);
        const content = (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-ui">
              <span className="min-w-0 font-medium text-ink wrap-anywhere">{it.label}</span>
              <span
                className={`min-w-0 font-mono tabular-nums wrap-anywhere ${negative ? "text-error-ink" : "text-ink"}`}
              >
                {it.value}
                {suffix}
              </span>
            </div>
            <div
              aria-hidden="true"
              className="relative h-2.5 overflow-hidden rounded-full border border-line bg-well"
            >
              <div
                className={`absolute inset-y-0 rounded-full transition-[width,left] duration-300 ${negative ? "bg-error" : "bg-accent"}`}
                style={{ left: `${Math.min(zero, end)}%`, width: `${Math.abs(end - zero)}%` }}
              />
              {min < 0 && max > 0 ? (
                <div className="absolute inset-y-0 w-px bg-ink-muted" style={{ left: `${zero}%` }} />
              ) : null}
            </div>
          </>
        );
        return (
          <li key={it.id ?? `${it.label}-${index}`} className="min-w-0">
            {interactive ? (
              <button
                type="button"
                onClick={() =>
                  surface.send({ kind: "action", action: action as string, value: it.id ?? it.label })
                }
                className="flex w-full flex-col gap-1 rounded-sm p-1 text-left transition-colors hover:bg-wash"
              >
                {content}
              </button>
            ) : (
              <div className="flex flex-col gap-1">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function AreaLineChart({
  props,
  unit,
  action,
  initialFilled,
}: {
  props: Props;
  unit: string;
  action: string | undefined;
  initialFilled: boolean;
}) {
  const gradPrefix = useId();
  const surface = useSurface();
  const series = (props.series as { id?: string; label: string; values: number[] }[]) ?? [];
  const rawCategories = (props.categories as string[]) ?? [];
  const maxSeriesLen = Math.max(0, ...series.map((s) => s.values.length));
  const categories =
    rawCategories.length >= maxSeriesLen && rawCategories.length > 0
      ? rawCategories
      : Array.from(
          { length: Math.max(rawCategories.length, maxSeriesLen) },
          (_, i) => rawCategories[i] ?? String(i + 1),
        );
  const [filled, setFilled] = useState(initialFilled);
  const [smooth, setSmooth] = useState(true);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const keyed = series.map((s, idx) => ({
    ...s,
    key: s.id ?? `s-${idx}`,
    color: colorAt(idx),
  }));
  const visible = keyed.filter((s) => !hidden.has(s.key));
  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < keyed.length - 1) next.add(key);
      return next;
    });
  };

  const { ref, width: W } = usePlotWidth(580);
  const H = 215;
  const pad = { top: 14, right: 16, bottom: 26, left: 46 };
  const plotW = Math.max(1, W - pad.left - pad.right);
  const plotH = H - pad.top - pad.bottom;
  const allVals = visible.flatMap((s) => s.values);
  const maxVal = Math.max(...allVals, 10) * 1.12;
  const xFor = (i: number) => pad.left + (i / Math.max(1, categories.length - 1)) * plotW;
  const yFor = (v: number) => pad.top + plotH - (v / (maxVal || 1)) * plotH;
  const labelSlots = Math.max(1, Math.min(6, Math.floor(plotW / 52)));
  const labelStep = Math.max(1, Math.ceil((categories.length - 1) / labelSlots));

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <LegendChips items={keyed} hidden={hidden} onToggle={toggleSeries} />
        <div className="flex items-center gap-1.5">
          <div className="inline-flex gap-0.5 rounded-sm border border-line bg-well p-0.5">
            <button type="button" data-active={filled} onClick={() => setFilled(true)} className={SEG_BTN}>
              Area
            </button>
            <button type="button" data-active={!filled} onClick={() => setFilled(false)} className={SEG_BTN}>
              Line
            </button>
          </div>
          <button
            type="button"
            onClick={() => setSmooth((v) => !v)}
            className="h-8 rounded-sm border border-line bg-well px-2.5 text-micro font-medium text-ink-muted hover:bg-wash hover:text-ink"
          >
            {smooth ? "Smooth" : "Linear"}
          </button>
        </div>
      </div>

      <div className="relative w-full select-none">
        <svg
          role="img"
          aria-label={str(props.title) || "Area chart"}
          ref={ref}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          className="block w-full overflow-visible"
        >
          <defs>
            {keyed.map((s) => (
              <linearGradient key={s.key} id={`${gradPrefix}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity="0.26" />
                <stop offset="100%" stopColor={s.color} stopOpacity="0.01" />
              </linearGradient>
            ))}
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const v = t * maxVal;
            const y = yFor(v);
            return (
              <g key={t}>
                <line
                  x1={pad.left}
                  x2={W - pad.right}
                  y1={y}
                  y2={y}
                  stroke="var(--color-line)"
                  strokeDasharray="3 4"
                />
                <text
                  x={pad.left - 8}
                  y={y + 4}
                  textAnchor="end"
                  className="fill-ink-subtle font-mono text-[12px]"
                >
                  {formatCompact(v)}
                </text>
              </g>
            );
          })}
          {categories.map((lbl, i) =>
            i === categories.length - 1 || (i % labelStep === 0 && i <= categories.length - 1 - labelStep) ? (
              <text
                key={`${lbl}-${i}`}
                x={xFor(i)}
                y={H - 5}
                textAnchor="middle"
                className="fill-ink-subtle font-mono text-[12px]"
              >
                {lbl}
              </text>
            ) : null,
          )}
          {visible.map((s) => {
            const pts = s.values.slice(0, categories.length).map((v, i) => ({ x: xFor(i), y: yFor(v) }));
            const d = smooth ? catmullRomPath(pts) : linearPath(pts);
            const first = pts[0];
            const last = pts[pts.length - 1];
            return (
              <g key={s.key}>
                {filled && first && last ? (
                  <path
                    d={`${d} L ${last.x.toFixed(1)} ${(pad.top + plotH).toFixed(1)} L ${first.x.toFixed(1)} ${(pad.top + plotH).toFixed(1)} Z`}
                    fill={`url(#${gradPrefix}-${s.key})`}
                  />
                ) : null}
                <path
                  d={d}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            );
          })}
          {hoverIdx !== null ? (
            <g>
              <line
                x1={xFor(hoverIdx)}
                x2={xFor(hoverIdx)}
                y1={pad.top}
                y2={pad.top + plotH}
                stroke="var(--color-ink-subtle)"
                strokeDasharray="3 3"
              />
              {visible.map((s) => {
                const v = s.values[hoverIdx];
                if (v === undefined) return null;
                return (
                  <circle
                    key={s.key}
                    cx={xFor(hoverIdx)}
                    cy={yFor(v)}
                    r="4.5"
                    fill={s.color}
                    stroke="var(--color-sheet)"
                    strokeWidth="2"
                  />
                );
              })}
            </g>
          ) : null}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer crosshair overlay on SVG chart */}
          <rect
            x={pad.left}
            y={pad.top}
            width={plotW}
            height={plotH}
            fill="transparent"
            className="cursor-crosshair"
            onMouseMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const frac =
                rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
              setHoverIdx(Math.round(frac * Math.max(0, categories.length - 1)));
            }}
            onMouseLeave={() => setHoverIdx(null)}
            onClick={() => {
              if (action && !surface.disabled && hoverIdx !== null) {
                surface.send({ kind: "action", action, value: categories[hoverIdx] ?? String(hoverIdx) });
              }
            }}
          />
        </svg>
        {hoverIdx !== null && categories[hoverIdx] !== undefined ? (
          <div className="pointer-events-none absolute top-2 right-2 rounded-sm border border-line bg-sheet px-3 py-2 text-micro shadow-float">
            <div className="font-semibold text-ink">{categories[hoverIdx]}</div>
            {visible.map((s) => (
              <div key={s.key} className="mt-0.5 flex items-center justify-between gap-4 text-ink-muted">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full" style={{ background: s.color }} />
                  {s.label}
                </span>
                <span className="font-mono text-ink tabular-nums">
                  {s.values[hoverIdx]?.toLocaleString()}
                  {unit ? ` ${unit}` : ""}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function MultiSeriesBarChart({
  props,
  unit,
  action,
  initialMode,
}: {
  props: Props;
  unit: string;
  action: string | undefined;
  initialMode: "grouped" | "stacked";
}) {
  const surface = useSurface();
  const series = (props.series as { id?: string; label: string; values: number[] }[]) ?? [];
  const rawCategories = (props.categories as string[]) ?? [];
  const maxSeriesLen = Math.max(0, ...series.map((s) => s.values.length));
  const categories =
    rawCategories.length >= maxSeriesLen && rawCategories.length > 0
      ? rawCategories
      : Array.from(
          { length: Math.max(rawCategories.length, maxSeriesLen) },
          (_, i) => rawCategories[i] ?? String(i + 1),
        );
  const [mode, setMode] = useState<"grouped" | "stacked">(initialMode);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const keyed = series.map((s, idx) => ({ ...s, key: s.id ?? `s-${idx}`, color: colorAt(idx) }));
  const visible = keyed.filter((s) => !hidden.has(s.key));
  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < keyed.length - 1) next.add(key);
      return next;
    });
  };

  const { ref, width: W } = usePlotWidth(560);
  const H = 215;
  const pad = { top: 14, right: 12, bottom: 26, left: 42 };
  const plotW = Math.max(1, W - pad.left - pad.right);
  const plotH = H - pad.top - pad.bottom;

  let maxVal = 10;
  if (mode === "stacked") {
    categories.forEach((_, ci) => {
      const sum = visible.reduce((acc, s) => acc + (s.values[ci] ?? 0), 0);
      maxVal = Math.max(maxVal, sum);
    });
  } else {
    maxVal = Math.max(...visible.flatMap((s) => s.values), 10);
  }
  maxVal *= 1.15;
  const yFor = (v: number) => pad.top + plotH - (v / maxVal) * plotH;
  const groupW = plotW / Math.max(1, categories.length);
  const labelStep = Math.max(1, Math.ceil(52 / groupW));

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <LegendChips items={keyed} hidden={hidden} onToggle={toggleSeries} />
        <div className="inline-flex gap-0.5 rounded-sm border border-line bg-well p-0.5">
          <button
            type="button"
            data-active={mode === "grouped"}
            onClick={() => setMode("grouped")}
            className={SEG_BTN}
          >
            Grouped
          </button>
          <button
            type="button"
            data-active={mode === "stacked"}
            onClick={() => setMode("stacked")}
            className={SEG_BTN}
          >
            Stacked
          </button>
        </div>
      </div>

      <div className="relative w-full select-none">
        <svg
          role="img"
          aria-label={str(props.title) || "Bar chart"}
          ref={ref}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          className="block w-full overflow-visible"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const v = t * maxVal;
            const y = yFor(v);
            return (
              <g key={t}>
                <line
                  x1={pad.left}
                  x2={W - pad.right}
                  y1={y}
                  y2={y}
                  stroke="var(--color-line)"
                  strokeDasharray="3 4"
                />
                <text
                  x={pad.left - 8}
                  y={y + 4}
                  textAnchor="end"
                  className="fill-ink-subtle font-mono text-[12px]"
                >
                  {formatCompact(v)}
                </text>
              </g>
            );
          })}
          {categories.map((cat, ci) => {
            const gx = pad.left + ci * groupW;
            let acc = 0;
            const totalBarsW = Math.min(groupW * 0.72, Math.max(1, visible.length) * 22);
            const innerGap = Math.min(4, totalBarsW / Math.max(1, visible.length * 2));
            const barW =
              mode === "stacked"
                ? Math.min(34, groupW * 0.52)
                : (totalBarsW - innerGap * Math.max(0, visible.length - 1)) / Math.max(1, visible.length);
            const startX = mode === "stacked" ? gx + (groupW - barW) / 2 : gx + (groupW - totalBarsW) / 2;

            return (
              <g key={`${cat}-${ci}`}>
                {/* biome-ignore lint/a11y/noStaticElementInteractions: hover band over SVG bar group */}
                <rect
                  x={gx}
                  y={pad.top}
                  width={groupW}
                  height={plotH}
                  rx="6"
                  fill="var(--color-wash)"
                  opacity={hoverIdx === ci ? 1 : 0}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoverIdx(ci)}
                  onMouseLeave={() => setHoverIdx(null)}
                  onClick={() => {
                    if (action && !surface.disabled) surface.send({ kind: "action", action, value: cat });
                  }}
                />
                {visible.map((s, si) => {
                  const val = s.values[ci] ?? 0;
                  if (mode === "stacked") {
                    const y1 = yFor(acc + val);
                    const y2 = yFor(acc);
                    acc += val;
                    return (
                      <rect
                        key={s.key}
                        x={startX}
                        y={y1}
                        width={barW}
                        height={Math.max(1, y2 - y1)}
                        rx={si === visible.length - 1 ? 4 : 1.5}
                        fill={s.color}
                        pointerEvents="none"
                      />
                    );
                  }
                  const y = yFor(val);
                  return (
                    <rect
                      key={s.key}
                      x={startX + si * (barW + innerGap)}
                      y={y}
                      width={barW}
                      height={Math.max(2, pad.top + plotH - y)}
                      rx="4"
                      fill={s.color}
                      pointerEvents="none"
                    />
                  );
                })}
                {ci % labelStep === 0 ? (
                  <text
                    x={gx + groupW / 2}
                    y={H - 5}
                    textAnchor="middle"
                    className="fill-ink-subtle font-mono text-[12px]"
                  >
                    {cat}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
        {hoverIdx !== null && categories[hoverIdx] !== undefined ? (
          <div className="pointer-events-none absolute top-2 right-2 rounded-sm border border-line bg-sheet px-3 py-2 text-micro shadow-float">
            <div className="font-semibold text-ink">{categories[hoverIdx]}</div>
            {visible.map((s) => (
              <div key={s.key} className="mt-0.5 flex items-center justify-between gap-4 text-ink-muted">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full" style={{ background: s.color }} />
                  {s.label}
                </span>
                <span className="font-mono text-ink tabular-nums">
                  {s.values[hoverIdx] ?? 0}
                  {unit ? ` ${unit}` : ""}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PieDonutChart({
  props,
  unit,
  action,
  initialDonut,
}: {
  props: Props;
  unit: string;
  action: string | undefined;
  initialDonut: boolean;
}) {
  const surface = useSurface();
  const items = (props.items as { id?: string; label: string; value: number }[]) ?? [];
  const [donut, setDonut] = useState(initialDonut);
  const [hovered, setHovered] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());

  const keyed = items.map((it, idx) => ({ ...it, key: it.id ?? `slice-${idx}`, color: colorAt(idx) }));
  const active = keyed.filter((it) => !hidden.has(it.key));
  const total = active.reduce((acc, it) => acc + Math.max(0, it.value), 0) || 1;
  const focused = active.find((it) => it.key === hovered);

  let angle = -Math.PI / 2;
  const slices = active.map((it) => {
    const frac = Math.max(0, it.value) / total;
    const gap = active.length > 1 ? 0.025 : 0;
    const sweep = Math.max(0.01, frac * Math.PI * 2 - gap);
    const startA = angle;
    const endA = angle + sweep;
    angle = endA + gap;
    return { ...it, frac, startA, endA };
  });

  const toggleSlice = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < keyed.length - 1) next.add(key);
      return next;
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-micro text-ink-subtle">Hover a slice or click legend to filter</span>
        <div className="inline-flex gap-0.5 rounded-sm border border-line bg-well p-0.5">
          <button type="button" data-active={donut} onClick={() => setDonut(true)} className={SEG_BTN}>
            Donut
          </button>
          <button type="button" data-active={!donut} onClick={() => setDonut(false)} className={SEG_BTN}>
            Pie
          </button>
        </div>
      </div>

      <div className="@container">
        <div className="grid grid-cols-1 items-center gap-4 @[28rem]:grid-cols-[180px_minmax(0,1fr)]">
          <svg
            role="img"
            aria-label={str(props.title) || "Pie chart"}
            viewBox="0 0 200 200"
            className="mx-auto block size-44 overflow-visible"
          >
            {slices.map((s) => {
              const isHov = hovered === s.key;
              const d = arcPath(100, 100, isHov ? 88 : 82, donut ? 52 : 0, s.startA, s.endA);
              return (
                /* biome-ignore lint/a11y/noStaticElementInteractions: SVG pie slice mirrors keyboard-accessible legend buttons */
                <path
                  key={s.key}
                  d={d}
                  fill={s.color}
                  opacity={hovered && !isHov ? 0.42 : 1}
                  className="cursor-pointer transition-opacity duration-150"
                  onMouseEnter={() => setHovered(s.key)}
                  onMouseLeave={() => setHovered(null)}
                  onClick={() => {
                    if (action && !surface.disabled) {
                      surface.send({ kind: "action", action, value: s.id ?? s.label });
                    }
                  }}
                />
              );
            })}
            {donut ? (
              <g>
                <text
                  x="100"
                  y="98"
                  textAnchor="middle"
                  className="fill-ink font-mono text-[18px] font-semibold"
                >
                  {focused ? `${Math.round((focused.value / total) * 100)}%` : formatCompact(total)}
                </text>
                <text x="100" y="116" textAnchor="middle" className="fill-ink-subtle text-[11px] font-medium">
                  {focused ? focused.label : unit || "Total"}
                </text>
              </g>
            ) : null}
          </svg>

          <div className="flex flex-col gap-1.5">
            {keyed.map((it) => {
              const off = hidden.has(it.key);
              const pct = off ? 0 : Math.round((Math.max(0, it.value) / total) * 100);
              return (
                <button
                  key={it.key}
                  type="button"
                  onMouseEnter={() => !off && setHovered(it.key)}
                  onMouseLeave={() => setHovered(null)}
                  onClick={() => toggleSlice(it.key)}
                  className={`flex items-center justify-between gap-2 rounded-sm border border-line px-3 py-1.5 text-micro transition-colors ${hovered === it.key ? "bg-wash" : "bg-well"} ${off ? "opacity-45 line-through" : ""}`}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <span className="size-2 shrink-0 rounded-full" style={{ background: it.color }} />
                    <span className="truncate font-medium text-ink">{it.label}</span>
                  </span>
                  <span className="shrink-0 font-mono text-ink-muted tabular-nums">
                    {it.value.toLocaleString()}
                    {unit ? ` ${unit}` : ""} <strong className="ml-1 text-ink">{pct}%</strong>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function ScatterChart({ props, action }: { props: Props; action: string | undefined }) {
  const surface = useSurface();
  const points =
    (props.points as { label: string; group?: string; x: number; y: number; size?: number }[]) ?? [];
  const groups = [...new Set(points.map((p) => p.group ?? "Default"))];
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hovered, setHovered] = useState<(typeof points)[number] | null>(null);

  const legendItems = groups.map((g, i) => ({ key: g, label: g, color: colorAt(i) }));
  const toggleGroup = (g: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else if (next.size < groups.length - 1) next.add(g);
      return next;
    });
  };

  const { ref, width: W } = usePlotWidth(520);
  const H = 220;
  const pad = { top: 14, right: 16, bottom: 32, left: 44 };
  const plotW = Math.max(1, W - pad.left - pad.right);
  const plotH = H - pad.top - pad.bottom;
  const maxX = Math.max(...points.map((p) => p.x), 1) * 1.15;
  const maxY = Math.max(...points.map((p) => p.y), 1) * 1.15;
  const maxSize = Math.max(...points.map((p) => p.size ?? 20), 1);
  const xFor = (v: number) => pad.left + (v / maxX) * plotW;
  const yFor = (v: number) => pad.top + plotH - (v / maxY) * plotH;

  return (
    <div className="flex flex-col gap-2.5">
      {groups.length > 1 ? <LegendChips items={legendItems} hidden={hidden} onToggle={toggleGroup} /> : null}
      <div className="relative w-full select-none">
        <svg
          role="img"
          aria-label={str(props.title) || "Scatter chart"}
          ref={ref}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          className="block w-full overflow-visible"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const y = pad.top + t * plotH;
            const x = pad.left + t * plotW;
            return (
              <g key={t}>
                <line
                  x1={pad.left}
                  x2={W - pad.right}
                  y1={y}
                  y2={y}
                  stroke="var(--color-line)"
                  strokeDasharray="3 4"
                />
                <line
                  x1={x}
                  x2={x}
                  y1={pad.top}
                  y2={pad.top + plotH}
                  stroke="var(--color-line)"
                  strokeDasharray="3 4"
                />
                <text
                  x={pad.left - 8}
                  y={y + 4}
                  textAnchor="end"
                  className="fill-ink-subtle font-mono text-[12px]"
                >
                  {formatCompact((1 - t) * maxY)}
                </text>
                <text x={x} y={H - 14} textAnchor="middle" className="fill-ink-subtle font-mono text-[12px]">
                  {formatCompact(t * maxX)}
                </text>
              </g>
            );
          })}
          {props.xLabel ? (
            <text
              x={pad.left + plotW / 2}
              y={H - 1}
              textAnchor="middle"
              className="fill-ink-subtle font-mono text-[12px]"
            >
              {str(props.xLabel)}
            </text>
          ) : null}
          {points.map((p, i) => {
            const g = p.group ?? "Default";
            if (hidden.has(g)) return null;
            const col = colorAt(groups.indexOf(g));
            const r = 6 + ((p.size ?? maxSize * 0.4) / maxSize) * 12;
            const active = hovered === p;
            return (
              /* biome-ignore lint/a11y/noStaticElementInteractions: SVG scatter point hover tooltip */
              <circle
                key={`${p.label}-${i}`}
                cx={xFor(p.x)}
                cy={yFor(p.y)}
                r={active ? r + 2 : r}
                fill={col}
                fillOpacity={active ? 0.55 : 0.28}
                stroke={col}
                strokeWidth="2"
                className="cursor-pointer"
                onMouseEnter={() => setHovered(p)}
                onMouseLeave={() => setHovered(null)}
                onClick={() => {
                  if (action && !surface.disabled) surface.send({ kind: "action", action, value: p.label });
                }}
              />
            );
          })}
        </svg>
        {hovered ? (
          <div className="pointer-events-none absolute top-2 right-2 rounded-sm border border-line bg-sheet px-3 py-2 text-micro shadow-float">
            <div className="font-semibold text-ink">{hovered.label}</div>
            <div className="mt-0.5 font-mono text-ink-muted">
              {str(props.xLabel) || "X"}: <span className="text-ink">{hovered.x}</span>
            </div>
            <div className="font-mono text-ink-muted">
              {str(props.yLabel) || "Y"}: <span className="text-ink">{hovered.y}</span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function RadarChart({ props }: { props: Props }) {
  const axes = (props.axes as string[]) ?? [];
  const series = (props.series as { id?: string; label: string; values: number[] }[]) ?? [];
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hovered, setHovered] = useState<{ series: string; axis: string; value: number } | null>(null);

  const keyed = series.map((s, i) => ({ ...s, key: s.id ?? `r-${i}`, color: colorAt(i) }));
  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < keyed.length - 1) next.add(key);
      return next;
    });
  };

  const W = 340;
  const H = 236;
  const cx = W / 2;
  const cy = H / 2 + 4;
  const R = 80;
  const angleFor = (i: number) => -Math.PI / 2 + (i / Math.max(1, axes.length)) * Math.PI * 2;
  const maxVal = Math.max(...series.flatMap((s) => s.values), 100);

  return (
    <div className="flex flex-col gap-2">
      <LegendChips items={keyed} hidden={hidden} onToggle={toggleSeries} />
      <div className="relative w-full select-none">
        <svg
          role="img"
          aria-label={str(props.title) || "Radar chart"}
          viewBox={`0 0 ${W} ${H}`}
          className="mx-auto block w-full max-w-[460px] overflow-visible"
        >
          {[0.25, 0.5, 0.75, 1].map((f) => (
            <polygon
              key={f}
              points={axes
                .map((_, i) => {
                  const a = angleFor(i);
                  return `${(cx + R * f * Math.cos(a)).toFixed(1)},${(cy + R * f * Math.sin(a)).toFixed(1)}`;
                })
                .join(" ")}
              fill="none"
              stroke="var(--color-line)"
            />
          ))}
          {axes.map((ax, i) => {
            const a = angleFor(i);
            return (
              <g key={ax}>
                <line
                  x1={cx}
                  y1={cy}
                  x2={cx + R * Math.cos(a)}
                  y2={cy + R * Math.sin(a)}
                  stroke="var(--color-line)"
                />
                <text
                  x={cx + (R + 16) * Math.cos(a)}
                  y={cy + (R + 15) * Math.sin(a) + 4}
                  textAnchor={Math.abs(Math.cos(a)) < 0.2 ? "middle" : Math.cos(a) > 0 ? "start" : "end"}
                  className="fill-ink-subtle font-mono text-[11px]"
                >
                  {ax}
                </text>
              </g>
            );
          })}
          {keyed.map((s) => {
            if (hidden.has(s.key)) return null;
            const pts = axes.map((ax, i) => {
              const a = angleFor(i);
              const val = s.values[i] ?? 0;
              const r = (val / (maxVal || 1)) * R;
              return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), val, ax };
            });
            return (
              <g key={s.key}>
                <polygon
                  points={pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
                  fill={s.color}
                  fillOpacity="0.18"
                  stroke={s.color}
                  strokeWidth="2"
                />
                {pts.map((pt) => (
                  /* biome-ignore lint/a11y/noStaticElementInteractions: SVG radar vertex tooltip */
                  <circle
                    key={pt.ax}
                    cx={pt.x}
                    cy={pt.y}
                    r="4"
                    fill={s.color}
                    stroke="var(--color-sheet)"
                    strokeWidth="1.5"
                    className="cursor-pointer"
                    onMouseEnter={() => setHovered({ series: s.label, axis: pt.ax, value: pt.val })}
                    onMouseLeave={() => setHovered(null)}
                  />
                ))}
              </g>
            );
          })}
        </svg>
        {hovered ? (
          <div className="pointer-events-none absolute top-2 right-2 rounded-sm border border-line bg-sheet px-3 py-1.5 text-micro shadow-float">
            <div className="font-semibold text-ink">{hovered.series}</div>
            <div className="font-mono text-ink-muted">
              {hovered.axis}: <span className="text-ink">{hovered.value}</span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function HeatmapChart({ props }: { props: Props }) {
  const days = (props.days as string[]) ?? [];
  const hours = (props.hours as string[]) ?? [];
  const matrix = (props.matrix as number[][]) ?? [];
  const [hovered, setHovered] = useState<{ day: string; hour: string; value: number } | null>(null);

  const { ref, width: W } = usePlotWidth(560);
  const H = 185;
  const pad = { top: 20, right: 10, bottom: 12, left: 38 };
  const cellW = Math.max(1, W - pad.left - pad.right) / Math.max(1, hours.length);
  const cellH = (H - pad.top - pad.bottom) / Math.max(1, days.length);
  const labelStep = Math.max(2, Math.ceil(32 / cellW));
  const maxVal = Math.max(...matrix.flat(), 1);

  return (
    <div className="relative w-full select-none">
      <svg
        role="img"
        aria-label={str(props.title) || "Heatmap chart"}
        ref={ref}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        className="block w-full overflow-visible"
      >
        {hours.map((h, hi) =>
          hi % labelStep === 0 ? (
            <text
              key={`${h}-${hi}`}
              x={pad.left + hi * cellW + cellW / 2}
              y={12}
              textAnchor="middle"
              className="fill-ink-subtle font-mono text-[12px]"
            >
              {h}
            </text>
          ) : null,
        )}
        {days.map((d, di) => (
          <g key={`${d}-${di}`}>
            <text
              x={pad.left - 8}
              y={pad.top + di * cellH + cellH / 2 + 4}
              textAnchor="end"
              className="fill-ink-subtle font-mono text-[12px]"
            >
              {d}
            </text>
            {hours.map((h, hi) => {
              const val = matrix[di]?.[hi] ?? 0;
              const ratio = val / maxVal;
              return (
                /* biome-ignore lint/a11y/noStaticElementInteractions: SVG heatmap cell tooltip */
                <rect
                  key={`${di}-${hi}`}
                  x={pad.left + hi * cellW + 1.5}
                  y={pad.top + di * cellH + 1.5}
                  width={Math.max(4, cellW - 3)}
                  height={Math.max(4, cellH - 3)}
                  rx="4"
                  fill={
                    ratio < 0.08
                      ? "var(--color-well)"
                      : ratio < 0.55
                        ? "var(--color-sky)"
                        : "var(--color-accent)"
                  }
                  fillOpacity={ratio < 0.08 ? 1 : Number((0.22 + ratio * 0.78).toFixed(2))}
                  stroke="var(--color-line)"
                  strokeWidth="0.6"
                  className="cursor-pointer"
                  onMouseEnter={() => setHovered({ day: d, hour: h, value: val })}
                  onMouseLeave={() => setHovered(null)}
                />
              );
            })}
          </g>
        ))}
      </svg>
      {hovered ? (
        <div className="pointer-events-none absolute top-2 right-2 rounded-sm border border-line bg-sheet px-3 py-1.5 text-micro shadow-float">
          <div className="font-semibold text-ink">
            {hovered.day} at {hovered.hour}
          </div>
          <div className="font-mono text-ink-muted">
            Count: <span className="text-ink">{hovered.value}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FunnelChart({ props, action }: { props: Props; action: string | undefined }) {
  const surface = useSurface();
  const items = (props.items as { id?: string; label: string; value: number }[]) ?? [];
  const max = items[0]?.value || 1;

  return (
    <div className="flex flex-col gap-2">
      {items.map((st, i) => {
        const pctTotal = Math.round((st.value / max) * 100);
        const prevVal = items[i - 1]?.value || st.value || 1;
        const stepConv = i === 0 ? 100 : Math.round((st.value / prevVal) * 100);
        const interactive = Boolean(action && !surface.disabled);
        const body = (
          <>
            <div className="flex items-center justify-between gap-2 text-ui">
              <span className="font-semibold text-ink">
                {i + 1}. {st.label}
              </span>
              <span className="inline-flex items-center gap-2">
                <span className="font-mono font-semibold tabular-nums">{st.value.toLocaleString()}</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-micro font-medium ${
                    i === 0
                      ? "bg-sheet text-ink-muted"
                      : stepConv >= 60
                        ? "bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep"
                        : "bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] text-warning-ink"
                  }`}
                >
                  {i === 0 ? "100% base" : `${stepConv}% step`}
                </span>
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-sheet">
              <div
                className="h-full rounded-full transition-[width] duration-300"
                style={{ width: `${Math.max(2, pctTotal)}%`, background: colorAt(i) }}
              />
            </div>
          </>
        );
        return interactive ? (
          <button
            key={st.id ?? `${st.label}-${i}`}
            type="button"
            onClick={() =>
              surface.send({ kind: "action", action: action as string, value: st.id ?? st.label })
            }
            className="flex flex-col gap-1.5 rounded-sm border border-line bg-well px-3 py-2.5 text-left transition-colors hover:bg-wash"
          >
            {body}
          </button>
        ) : (
          <div
            key={st.id ?? `${st.label}-${i}`}
            className="flex flex-col gap-1.5 rounded-sm border border-line bg-well px-3 py-2.5"
          >
            {body}
          </div>
        );
      })}
    </div>
  );
}

function GaugeChart({ props }: { props: Props }) {
  const items = (props.items as { id?: string; label: string; value: number; detail?: string }[]) ?? [];
  const r = 34;
  const circ = 2 * Math.PI * r;

  return (
    <div className="grid w-full grid-cols-[repeat(auto-fit,minmax(min(100%,150px),1fr))] gap-3">
      {items.map((it, idx) => {
        const clamped = Math.max(0, Math.min(100, it.value));
        const offset = circ * (1 - clamped / 100);
        const stroke =
          clamped >= 85
            ? "var(--color-error)"
            : clamped >= 65
              ? "var(--color-warning)"
              : "var(--color-accent)";
        return (
          <div
            key={it.id ?? `${it.label}-${idx}`}
            className="flex flex-col items-center gap-2 rounded-md border border-line bg-well px-3 py-3.5"
          >
            <div className="relative flex size-22 items-center justify-center">
              <svg viewBox="0 0 88 88" className="size-full -rotate-90" aria-hidden="true">
                <circle cx="44" cy="44" r={r} fill="none" stroke="var(--color-line)" strokeWidth="7" />
                <circle
                  cx="44"
                  cy="44"
                  r={r}
                  fill="none"
                  stroke={stroke}
                  strokeWidth="7"
                  strokeLinecap="round"
                  strokeDasharray={circ.toFixed(1)}
                  strokeDashoffset={offset.toFixed(1)}
                />
              </svg>
              <span className="absolute font-mono text-ui font-semibold text-ink tabular-nums">
                {Math.round(clamped)}%
              </span>
            </div>
            <div className="text-center">
              <div className="text-ui font-semibold text-ink">{it.label}</div>
              {it.detail ? <div className="font-mono text-micro text-ink-subtle">{it.detail}</div> : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RangeBandChart({ props, unit }: { props: Props; unit: string }) {
  const bands = (props.bands as { label: string; low: number; mid: number; high: number }[]) ?? [];
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const { ref, width: W } = usePlotWidth(560, bands.length >= 2);
  if (bands.length < 2) return null;

  const H = 200;
  const pad = { top: 14, right: 16, bottom: 26, left: 46 };
  const plotW = Math.max(1, W - pad.left - pad.right);
  const plotH = H - pad.top - pad.bottom;
  const maxVal = Math.max(...bands.map((b) => b.high), 10) * 1.12;
  const labelStep = Math.max(2, Math.ceil((52 * (bands.length - 1)) / plotW));
  const xFor = (i: number) => pad.left + (i / (bands.length - 1)) * plotW;
  const yFor = (v: number) => pad.top + plotH - (v / maxVal) * plotH;

  const upper = bands.map((b, i) => `${xFor(i).toFixed(1)},${yFor(b.high).toFixed(1)}`).join(" ");
  const lower = [...bands]
    .reverse()
    .map((b, ri) => {
      const i = bands.length - 1 - ri;
      return `${xFor(i).toFixed(1)},${yFor(b.low).toFixed(1)}`;
    })
    .join(" ");

  return (
    <div className="relative w-full select-none">
      <svg
        role="img"
        aria-label={str(props.title) || "Range chart"}
        ref={ref}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        className="block w-full overflow-visible"
      >
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const v = t * maxVal;
          const y = yFor(v);
          return (
            <g key={t}>
              <line
                x1={pad.left}
                x2={W - pad.right}
                y1={y}
                y2={y}
                stroke="var(--color-line)"
                strokeDasharray="3 4"
              />
              <text
                x={pad.left - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-ink-subtle font-mono text-[12px]"
              >
                {formatCompact(v)}
                {unit}
              </text>
            </g>
          );
        })}
        {bands.map((b, i) =>
          i === bands.length - 1 || (i % labelStep === 0 && i <= bands.length - 1 - labelStep) ? (
            <text
              key={b.label}
              x={xFor(i)}
              y={H - 5}
              textAnchor="middle"
              className="fill-ink-subtle font-mono text-[12px]"
            >
              {b.label}
            </text>
          ) : null,
        )}
        <polygon points={`${upper} ${lower}`} fill="var(--color-sky)" fillOpacity="0.18" />
        <path
          d={catmullRomPath(bands.map((b, i) => ({ x: xFor(i), y: yFor(b.high) })))}
          fill="none"
          stroke="var(--color-warning)"
          strokeWidth="1.6"
          strokeDasharray="4 4"
        />
        <path
          d={catmullRomPath(bands.map((b, i) => ({ x: xFor(i), y: yFor(b.mid) })))}
          fill="none"
          stroke="var(--color-accent)"
          strokeWidth="2.2"
        />
        {hoverIdx !== null ? (
          <line
            x1={xFor(hoverIdx)}
            x2={xFor(hoverIdx)}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="var(--color-ink-subtle)"
            strokeDasharray="3 3"
          />
        ) : null}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: SVG range band crosshair overlay */}
        <rect
          x={pad.left}
          y={pad.top}
          width={plotW}
          height={plotH}
          fill="transparent"
          className="cursor-crosshair"
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
            setHoverIdx(Math.round(frac * (bands.length - 1)));
          }}
          onMouseLeave={() => setHoverIdx(null)}
        />
      </svg>
      {hoverIdx !== null && bands[hoverIdx] ? (
        <div className="pointer-events-none absolute top-2 right-2 rounded-sm border border-line bg-sheet px-3 py-2 text-micro shadow-float">
          <div className="font-semibold text-ink">{bands[hoverIdx].label}</div>
          <div className="font-mono text-ink-muted">
            High:{" "}
            <span className="text-ink">
              {bands[hoverIdx].high}
              {unit}
            </span>
          </div>
          <div className="font-mono text-ink-muted">
            Mid:{" "}
            <span className="text-ink">
              {bands[hoverIdx].mid}
              {unit}
            </span>
          </div>
          <div className="font-mono text-ink-muted">
            Low:{" "}
            <span className="text-ink">
              {bands[hoverIdx].low}
              {unit}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
