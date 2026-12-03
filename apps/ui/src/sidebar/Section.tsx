import { ChevronRightIcon } from "@heroicons/react/24/outline";
import {
  type ComponentType,
  forwardRef,
  type ReactNode,
  type SVGProps,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { fill, m, useDisclosureTransition } from "../motion";
import { PanelRowIndicator } from "./TravellingIndicator";
import type { WindowedRows } from "./windowed";

/** The one left gutter every row in the column shares: a 12px inset, a 20px icon slot, 4px, then the text. */
export const SLOT_GUTTER = "pl-3 pr-3 gap-0";
export const SLOT_BOX = "flex h-full w-5 shrink-0 items-center justify-center pl-0.5";
export const SLOT_TEXT_PAD = "pl-1";

/** Height of one section heading, inline: the panel's own measurements subtract exactly this. */
export const SECTION_HEADER_PX = 28;
/** One list row (the CSS's contain-intrinsic-size says the same). */
export const ROW_PX = 32;

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * The heading of one panel section and its collapse control (v1's PanelSectionHeader): a soft tinted band with
 * the section's icon in the 20px slot rows use, its name, a count and a chevron that turns on transform alone.
 * A real button, so Enter and Space, the focus ring and the expanded state come free. An `action` sits beside
 * the toggle, never inside it.
 */
export function PanelSectionHeader({
  id,
  label,
  icon: Icon,
  bodyId,
  collapsed,
  count,
  onToggle,
  action,
}: {
  id: string;
  label: string;
  icon: Icon;
  bodyId: string;
  collapsed: boolean;
  count: number;
  onToggle: () => void;
  action?: ReactNode;
}) {
  const toggle = (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      aria-controls={collapsed ? undefined : bodyId}
      data-sidebar-section={id}
      title={collapsed ? `Expand ${label}` : `Collapse ${label}`}
      style={action ? undefined : { height: SECTION_HEADER_PX }}
      className={`group flex min-w-0 items-center rounded-sm ${SLOT_GUTTER} text-left transition-colors duration-100 hover:bg-ink/8 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/50 coarse:min-h-10 ${
        action ? "h-full grow pr-1" : "shrink-0 rounded-sm bg-wash"
      }`}
    >
      <span className={SLOT_BOX} aria-hidden="true">
        <Icon className="h-3.5 w-3.5 shrink-0 text-ink-subtle" data-section-icon="" />
      </span>
      <span
        className={`grow min-w-0 truncate ${SLOT_TEXT_PAD} text-micro font-semibold text-ink-subtle transition-colors duration-100 group-hover:text-ink-muted`}
      >
        {label}
      </span>
      <span className="shrink-0 font-mono text-micro tabular-nums text-ink-subtle">{count}</span>
      <ChevronRightIcon
        aria-hidden="true"
        className={`ml-2 h-3 w-3 shrink-0 text-ink-subtle transition-transform duration-200 ${collapsed ? "" : "rotate-90"}`}
      />
    </button>
  );
  if (!action) return toggle;
  return (
    <div
      style={{ height: SECTION_HEADER_PX }}
      className="flex shrink-0 items-stretch rounded-sm bg-wash coarse:min-h-10"
    >
      {toggle}
      <span className="flex shrink-0 items-center pr-1 [&_a]:p-1 [&_button]:p-1 [&_svg]:h-3.5 [&_svg]:w-3.5">
        {action}
      </span>
    </div>
  );
}

/**
 * An open section body: a scroll region of its own that takes the column's remaining height, so the headings
 * after it sit at the bottom, and bounded by it once the list is long, so its rows page against its own scroll.
 */
const BODY_CLASS =
  "sidebar-chat-list flex min-h-0 grow basis-0 flex-col overflow-y-auto overflow-x-hidden overscroll-contain py-0.5";

type SectionBodyProps = {
  id: string;
  role: "region" | "list";
  "aria-label": string;
  className?: string;
  /** A cap on the body's height (the Apps region's): the body is bounded by it unless it is the only open one. */
  cap?: { px: number; fillsColumn: boolean };
  children: ReactNode;
  onDragOver?: React.DragEventHandler<HTMLElement>;
  onDragLeave?: React.DragEventHandler<HTMLElement>;
  onDrop?: React.DragEventHandler<HTMLElement>;
};

/**
 * One accordion body, drawn moving (the motion kit's `fill`). Arriving, it grows from nothing into the column's
 * free height while its rows fade in; leaving, it gives that height back the same way, so the headings between
 * slide rather than jump. Clipped while it travels, so the scrollbar never takes row width mid-trip. Every call
 * site sits under `<AnimatePresence initial={false}>`.
 */
export const SectionBody = forwardRef<HTMLElement, SectionBodyProps>(function SectionBody(
  { className, cap, children, ...rest },
  ref,
) {
  const transition = useDisclosureTransition();
  const [travelling, setTravelling] = useState(false);
  const ownRef = useRef<HTMLElement | null>(null);
  const setRefs = useCallback(
    (element: HTMLElement | null) => {
      ownRef.current = element;
      if (typeof ref === "function") ref(element);
      else if (ref) ref.current = element;
    },
    [ref],
  );
  const capped = cap !== undefined;
  const [columnPx, setColumnPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    const column = ownRef.current?.parentElement;
    if (!capped || !column) return;
    const sync = () => setColumnPx(column.clientHeight);
    sync();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(column);
    return () => observer?.disconnect();
  }, [capped]);
  const maxHeight = cap ? (cap.fillsColumn ? (columnPx ?? undefined) : cap.px) : undefined;
  const fillsColumn = cap?.fillsColumn ?? false;
  const lastFillsColumn = useRef(fillsColumn);
  const capTravels = lastFillsColumn.current !== fillsColumn;
  useEffect(() => {
    lastFillsColumn.current = fillsColumn;
  }, [fillsColumn]);
  return (
    <m.section
      ref={setRefs}
      variants={fill}
      initial={maxHeight === undefined ? "closed" : { ...fill.closed, maxHeight }}
      animate={maxHeight === undefined ? "open" : { ...fill.open, maxHeight }}
      exit="closed"
      transition={capTravels ? transition : { ...transition, maxHeight: { duration: 0 } }}
      onAnimationStart={() => setTravelling(true)}
      onAnimationComplete={() => setTravelling(false)}
      style={travelling ? { overflowY: "hidden" as const } : undefined}
      className={className ? `${BODY_CLASS} ${className}` : BODY_CLASS}
      {...rest}
    >
      <PanelRowIndicator />
      {children}
    </m.section>
  );
});

/** The "N more" row at the bottom of a windowed section: the observer's sentinel, and a button in its own right. */
export function WindowMore({ rows }: { rows: WindowedRows<unknown> }) {
  if (!rows.hasMore) return null;
  const next = Math.min(rows.pageSize, rows.remaining);
  // Past the rows loaded so far the count is the server's to know, so the row asks for more without a number.
  const onServer = rows.remaining === 0;
  return (
    <button
      type="button"
      ref={rows.sentinelRef}
      onClick={rows.showMore}
      disabled={rows.loading}
      data-window-more=""
      aria-label={rows.loading ? "Loading more" : onServer ? "Show more" : `Show ${next} more`}
      className="flex h-7 shrink-0 items-center justify-center font-mono text-micro tabular-nums text-ink-subtle transition-colors duration-100 hover:text-ink"
    >
      {rows.loading ? "Loading" : onServer ? "More" : `${rows.remaining} more`}
    </button>
  );
}

/** A quiet placeholder for an empty list. */
export const PanelEmpty = ({ children }: { children: ReactNode }) => (
  <p className="px-3 py-2 text-micro text-ink-subtle">{children}</p>
);
