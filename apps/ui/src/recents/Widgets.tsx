import type { Space } from "@turnpanel/api";
import { useTool } from "../api/hooks";
import { formatBytes } from "../design/format";
import { MachineDetails, MachineLine, ResourceRow } from "./MachineResources";
import { SpaceVmDetails, SpaceVmSection } from "./SpaceVmCard";
import { loadTone, pctOf, type Vitals } from "./vitals";
import { WidgetFrame } from "./WidgetFrame";
import { useRemembered } from "./widget-cache";

/** Live readings every 2 s while the page is visible; the browser pauses the poll when it is hidden. */
const POLL_MS = 2000;

/** The host's live readings, one query for the folded strip and the widgets alike. */
export function useVitals() {
  const query = useTool("machine.vitals", {}, { refetchInterval: POLL_MS, staleTime: 1000 });
  return { ...query, data: useRemembered("vitals", query.data) };
}

const TONE_BG = { error: "bg-error", warning: "bg-warning", accent: "bg-accent" } as const;
const TONE_STROKE = { error: "stroke-error", warning: "stroke-warning", accent: "stroke-accent" } as const;
const TONE_FILL = { error: "fill-error", warning: "fill-warning", accent: "fill-accent" } as const;

const whole = (pct: number) => Math.round(Math.max(0, Math.min(100, pct)));

/** A labelled bar (v1's StatBar): whole percent so a sub-percent wobble never restarts the 500 ms glide. */
export function StatBar({ label, pct, detail }: { label: string; pct: number | undefined; detail?: string }) {
  const known = typeof pct === "number" && Number.isFinite(pct);
  const value = known ? whole(pct) : 0;
  return (
    <div>
      <div className="mb-1 flex justify-between text-micro">
        <span className="font-semibold text-ink-muted">{label}</span>
        <span className="font-mono tabular-nums text-ink">{known ? `${value}%` : "unknown"}</span>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a native meter can't be styled to the design's flat track */}
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        className="h-1.5 overflow-hidden rounded-full bg-line"
      >
        <div
          className={`h-full rounded-full transition-[width,background-color] duration-500 ease-out motion-reduce:transition-none ${TONE_BG[loadTone(value)]}`}
          style={{ width: known ? `${value}%` : "0%" }}
        />
      </div>
      {detail ? <div className="mt-1 font-mono text-micro text-ink-subtle">{detail}</div> : null}
    </div>
  );
}

const GAUGE_R = 68;
const GAUGE_LEN = Math.PI * GAUGE_R;

/** The semicircular speedometer (v1's Gauge): tick ring, tapered needle, and an arc that fills by dash offset. */
export function Gauge({
  pct,
  label,
  sublabel,
  title,
  onClick,
}: {
  pct: number;
  label: string;
  sublabel?: string;
  title?: string;
  onClick?: () => void;
}) {
  const value = whole(pct);
  const cx = 90;
  const cy = 88;
  const r = GAUGE_R;
  const point = (p: number, radius: number): [number, number] => {
    const a = Math.PI * (1 - p);
    return [cx + radius * Math.cos(a), cy - radius * Math.sin(a)];
  };
  const arcPath = (radius: number): string => {
    const [x0, y0] = point(0, radius);
    const [x1, y1] = point(1, radius);
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${radius} ${radius} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  const p = value / 100;
  const tone = loadTone(value);
  const ticks = Array.from({ length: 21 }, (_, i) => i / 20);
  const major = [0, 0.25, 0.5, 0.75, 1];
  const body = (
    <>
      <svg viewBox="0 0 180 104" className="w-full max-w-[200px]" aria-hidden="true">
        {ticks.map((t) => {
          const big = major.includes(t);
          const [x0, y0] = point(t, r + (big ? 5 : 7));
          const [x1, y1] = point(t, r + 11);
          return (
            <line
              key={t}
              x1={x0}
              y1={y0}
              x2={x1}
              y2={y1}
              className={big ? "stroke-ink-muted" : "stroke-line"}
              strokeWidth={big ? 1.6 : 1}
              strokeLinecap="round"
            />
          );
        })}
        <text
          x={cx - r - 2}
          y={cy + 13}
          textAnchor="middle"
          className="fill-ink-muted font-mono"
          fontSize="11"
        >
          0
        </text>
        <text
          x={cx + r + 2}
          y={cy + 13}
          textAnchor="middle"
          className="fill-ink-muted font-mono"
          fontSize="11"
        >
          100
        </text>
        <path d={arcPath(r)} className="stroke-line" strokeWidth="9" fill="none" strokeLinecap="round" />
        <path
          d={arcPath(r)}
          className={`${TONE_STROKE[tone]} transition-[stroke-dashoffset,stroke] duration-500 ease-out motion-reduce:transition-none`}
          strokeWidth="9"
          fill="none"
          strokeLinecap="round"
          strokeDasharray={GAUGE_LEN}
          strokeDashoffset={GAUGE_LEN * (1 - p)}
        />
        <path d={arcPath(r - 8)} className="stroke-line" strokeWidth="1" fill="none" />
        <g
          style={{ transform: `rotate(${-90 + p * 180}deg)`, transformOrigin: `${cx}px ${cy}px` }}
          className="transition-transform duration-500 ease-out motion-reduce:transition-none"
        >
          <polygon
            points={`${cx - 2.5},${cy} ${cx},${cy - (r - 14)} ${cx + 2.5},${cy}`}
            className="fill-ink"
          />
        </g>
        <circle cx={cx} cy={cy} r="6.5" className="fill-sheet stroke-line" strokeWidth="1" />
        <circle cx={cx} cy={cy} r="3" className={`${TONE_FILL[tone]} transition-colors duration-500`} />
      </svg>
      <div className="-mt-3 flex items-baseline gap-1">
        <span className="font-mono text-h2 font-medium leading-none tabular-nums text-ink">{value}</span>
        <span className="font-mono text-micro text-ink-muted">%</span>
      </div>
      <div className="mt-1 text-micro font-semibold text-ink-subtle">{label}</div>
      {sublabel ? (
        <div className="mt-1 px-2 text-center font-mono text-micro text-ink-subtle">{sublabel}</div>
      ) : null}
    </>
  );
  const common = "flex w-full flex-col items-center";
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={`${label} ${value}%`}
      className={`${common} rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50`}
    >
      {body}
    </button>
  ) : (
    <div title={title} className={common}>
      {body}
    </div>
  );
}

/** The computer's rows before its first reading. */
function VitalsSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading system stats" className="space-y-3">
      {[32, 36, 28].map((w) => (
        <div key={w} className="space-y-1.5">
          <span className="skeleton block h-3 w-full" />
          <span className="skeleton block h-1.5 w-full rounded-full" />
          <span className="skeleton block h-3" style={{ width: `${w * 4}px` }} />
        </div>
      ))}
    </div>
  );
}

/**
 * The stats widget: this computer's CPU, memory, GPU and disk, then the open space's VM under the same heads and
 * rows. The VM shows without the computer's readings, and the widget is left out only when neither has anything.
 */
export function StatsCard({ vitals, pending, space }: { vitals?: Vitals; pending?: boolean; space?: Space }) {
  const vm = space?.kind === "regular" ? space : undefined;
  if (!vitals && !pending && !vm) return null;
  return (
    <WidgetFrame
      title="Computer stats"
      details={
        <div className="space-y-3">
          {vitals ? (
            <div className="space-y-2">
              <MachineDetails specs={vitals.specs} cores={vitals.cpu.cores} />
              {vitals.gpu && !vitals.specs?.gpus.length ? (
                <p className="text-micro text-ink-subtle">
                  {vitals.gpu.name}
                  {vitals.gpu.vramTotalBytes ? ` · ${formatBytes(vitals.gpu.vramTotalBytes)}` : ""}
                </p>
              ) : null}
            </div>
          ) : null}
          {vm ? (
            <div className={vitals ? "border-t border-line pt-3" : undefined}>
              <SpaceVmDetails space={vm} />
            </div>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3">
        {vitals ? <ComputerRows vitals={vitals} /> : pending ? <VitalsSkeleton /> : null}
        {vm ? (
          <div className={vitals || pending ? "border-t border-line pt-3" : undefined}>
            <SpaceVmSection space={vm} />
          </div>
        ) : null}
      </div>
    </WidgetFrame>
  );
}

function ComputerRows({ vitals }: { vitals: Vitals }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls; this is a labelled group of meters
    <div role="group" aria-label="Computer" className="space-y-2">
      <MachineLine specs={vitals.specs} />
      <ResourceRow icon="cpu" label="CPU" percent={vitals.cpu.usagePct} value={`${vitals.cpu.cores} cores`} />
      <ResourceRow
        icon="memory"
        label="Memory"
        percent={pctOf(vitals.ram.usedBytes, vitals.ram.totalBytes)}
        value={`${formatBytes(vitals.ram.usedBytes)} / ${formatBytes(vitals.ram.totalBytes)}`}
      />
      {vitals.gpu ? (
        <ResourceRow
          icon="gpu"
          label="GPU"
          percent={vitals.gpu.usagePct ?? undefined}
          value={
            vitals.gpu.vramTotalBytes
              ? `${formatBytes(vitals.gpu.vramUsedBytes ?? 0)} / ${formatBytes(vitals.gpu.vramTotalBytes)}`
              : "Present"
          }
        />
      ) : null}
      <ResourceRow
        icon="disk"
        label="Disk"
        percent={pctOf(vitals.disk.usedBytes, vitals.disk.totalBytes)}
        value={`${formatBytes(vitals.disk.usedBytes)} / ${formatBytes(vitals.disk.totalBytes)}`}
      />
      {vitals.workDisk ? (
        <ResourceRow
          icon="disk"
          label="/work"
          percent={pctOf(vitals.workDisk.usedBytes, vitals.workDisk.totalBytes)}
          value={`${formatBytes(vitals.workDisk.usedBytes)} / ${formatBytes(vitals.workDisk.totalBytes)}`}
        />
      ) : null}
    </div>
  );
}
