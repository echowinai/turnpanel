import { ChevronLeftIcon } from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { memo } from "react";
import { useSession } from "../auth/session";
import { useSidebarPages, useTabApps } from "./app-pages";
import { type SidebarPageState, useSidebarPage } from "./pages";
import { type PagerSlot, SidebarPages } from "./SidebarPages";
import { loadTone, pctOf, resolveGpuWidget } from "./vitals";
import { useVitals } from "./Widgets";

/** The folded strip's width, which the frame's spring host and this box must agree on. */
export const RECENTS_COLLAPSED_WIDTH_PX = 40;
export const RECENTS_DEFAULT_WIDTH_PX = 256;

/**
 * The right column: its pages (pages.tsx, drawn by SidebarPages.tsx; Recent jobs first, then Widgets), or, folded,
 * a 40px strip with the host's vitals.
 *
 * Props mirror v1's `SystemStatsSidebar`: `collapsed` draws the strip, `width` the expanded box (the frame's
 * persisted width), `fillWidth` fills a drawer column instead, `onNavigate` closes a drawer when a row is
 * picked. `page` is the frame's one record of the current page (a column on its own keeps it itself) and
 * `pager` makes the strip the phone swipe pager's.
 */
export const RecentsSidebar = memo(function RecentsSidebar(props: RecentsProps) {
  const me = useSession().data;
  // The columns' memory is per person: a different person (or the session arriving) starts a fresh read of it.
  return <RecentsColumn key={me?.id ?? "anon"} personId={me?.id ?? "anon"} {...props} />;
});

interface RecentsProps {
  spaces: Space[];
  /** The space the window is in, whose column state (open, page) is remembered; none on organization pages. */
  spaceId?: string;
  collapsed?: boolean;
  onToggle?: () => void;
  onNavigate?: () => void;
  width?: number;
  fillWidth?: boolean;
  page?: SidebarPageState;
  pager?: PagerSlot;
}

function RecentsColumn({
  personId,
  spaces,
  spaceId,
  collapsed = false,
  onToggle,
  onNavigate,
  width,
  fillWidth,
  page,
  pager,
}: RecentsProps & { personId: string }) {
  const own = useSidebarPage(personId, spaceId, useSidebarPages(personId, spaceId));
  const apps = useTabApps(personId, spaceId);
  // Vitals are only polled by the folded strip (and by Widgets when that tab is mounted), so the expanded
  // Recent jobs column doesn't poll or re-render every 2 seconds.
  if (collapsed) return <Strip onToggle={onToggle} />;
  return (
    <SidebarPages
      spaces={spaces}
      page={page ?? own}
      onNavigate={onNavigate}
      onToggle={onToggle}
      width={width}
      fillWidth={fillWidth}
      pager={pager}
      apps={apps}
    />
  );
}

/**
 * The folded form: a 40px strip with the chevron that opens the column, and under it v1's vitals bars (GPU, CPU,
 * RAM, VRAM, disk). Nothing else: a bar with no reading behind it means nothing to the person.
 */
function Strip({ onToggle }: { onToggle?: () => void }) {
  const vitals = useVitals().data;
  const gpu = resolveGpuWidget(vitals?.gpu);
  // v1's order: GPU, CPU, RAM, VRAM, disk. A reading that does not exist draws no dot.
  const vitalDots: { label: string; pct: number }[] = vitals
    ? [
        ...(gpu.usagePct !== undefined ? [{ label: "GPU", pct: gpu.usagePct }] : []),
        { label: "CPU", pct: vitals.cpu.usagePct },
        { label: "RAM", pct: pctOf(vitals.ram.usedBytes, vitals.ram.totalBytes) },
        ...(gpu.vramPct !== undefined ? [{ label: "VRM", pct: gpu.vramPct }] : []),
        ...(vitals.disk.totalBytes > 0
          ? [{ label: "DSK", pct: pctOf(vitals.disk.usedBytes, vitals.disk.totalBytes) }]
          : []),
      ]
    : [];
  return (
    <aside
      aria-label="Recent jobs, folded"
      className="flex h-full shrink-0 flex-col items-center bg-transparent pt-2"
      style={{ width: RECENTS_COLLAPSED_WIDTH_PX }}
    >
      {/* Same top-row height as the sidebar columns, so every column's first control sits on one line. */}
      <div className="flex h-10 w-full shrink-0 items-center justify-center">
        <button
          type="button"
          onClick={onToggle}
          title="Open the recent jobs column"
          aria-label="Open the recent jobs column"
          className="flex size-8 items-center justify-center rounded-sm text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97]"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4" />
        </button>
      </div>
      <div className="flex min-h-0 flex-col items-center gap-3 overflow-y-auto py-3">
        {vitalDots.map((dot) => (
          <MiniDot key={dot.label} label={dot.label} pct={dot.pct} />
        ))}
      </div>
    </aside>
  );
}

const DOT_TONE = { error: "bg-error", warning: "bg-warning", accent: "bg-accent" } as const;

/** One vital in the folded strip (v1's MiniDot): a 6px bar that fills with the load and changes colour with it. */
function MiniDot({ label, pct }: { label: string; pct: number }) {
  // Whole percent, like the tooltip: a sub-percent wobble must not restart the 500 ms glide.
  const value = Math.round(Math.max(0, Math.min(100, pct)));
  return (
    <div
      title={`${label} ${value}%`}
      role="img"
      aria-label={`${label} ${value}%`}
      className="flex flex-col items-center gap-1"
    >
      <span className="flex h-12 w-1.5 flex-col-reverse overflow-hidden rounded-full bg-line">
        <span
          className={`w-full ${DOT_TONE[loadTone(value)]} transition-[height,background-color] duration-500 ease-out motion-reduce:transition-none`}
          style={{ height: `${value}%` }}
        />
      </span>
      <span className="font-mono text-micro text-ink-subtle">{label}</span>
    </div>
  );
}
