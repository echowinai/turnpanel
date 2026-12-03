import { FunnelIcon } from "@heroicons/react/24/outline";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { MENU_PANEL_ATTR, type MenuPlacement, menuPanelStyle, placeMenu } from "../context-menu/geometry";
import { m } from "../motion";
import { PanelIconButton } from "./PanelIconButton";
import { LABEL_CLASS } from "./RecentRow";

export interface SpaceOption {
  id: string;
  name: string;
  emoji?: string;
}

/** Air between the funnel and the popover's top edge. */
const PANEL_GAP_PX = 4;
const FOCUSABLE = "input:not([disabled]), button:not([disabled])";

const CHECKBOX_CLASS =
  "size-4 shrink-0 cursor-pointer rounded-xs accent-[var(--color-splash)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 focus-visible:ring-offset-1 focus-visible:ring-offset-sheet";
const OPTION_CLASS =
  "flex h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-3 text-left text-ui text-ink transition-colors duration-150 hover:bg-wash has-[:focus-visible]:bg-wash coarse:h-11";

/** One choice in the popover: a label around a native checkbox. */
function Option({
  checked,
  onToggle,
  children,
  data,
}: {
  checked: boolean;
  onToggle: () => void;
  children: ReactNode;
  data: Record<string, string>;
}) {
  return (
    <label {...data} className={OPTION_CLASS}>
      <input
        type="checkbox"
        className={CHECKBOX_CLASS}
        checked={checked}
        onChange={onToggle}
        onKeyDown={(event) => {
          // Space toggles a checkbox natively; Enter does too here, since a list of choices reads like a menu.
          if (event.key !== "Enter") return;
          event.preventDefault();
          onToggle();
        }}
      />
      {children}
    </label>
  );
}

/**
 * The Recent card's filter (v1's `RecentJobsSpaceFilter`, plus "Assigned to me"): a funnel beside the Live/Recent
 * toggle that opens a small popover. Its first choice, "Assigned to me", keeps only the jobs the person owns; under
 * it every space is a real checkbox, so one, several, or none can be chosen. None chosen is no space filter. It is not the shared ContextMenu on purpose: that menu closes on every pick, while a
 * multi-select has to stay open across picks. It shares that menu's geometry instead, so it flips and caps on
 * screen the same way.
 *
 * Every affordance has a non-hover path: rows are labels around native checkboxes (tap, click, Space or Enter),
 * the arrow keys walk the popover, Escape and Done close it and hand focus back to the funnel, a tap outside
 * closes it, and "Clear filters" resets both.
 */
export function RecentsFilter({
  spaces,
  selected,
  onToggle,
  mine,
  onMineChange,
  onReset,
  summary,
}: {
  spaces: readonly SpaceOption[];
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** Only the jobs assigned to the person. */
  mine: boolean;
  onMineChange: (next: boolean) => void;
  onReset: () => void;
  /** What the filter currently shows, for the funnel's accessible name. */
  summary: string | null;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);
  const panelId = useId();
  const labelId = useId();
  const spacesLabelId = useId();
  const active = selected.size > 0 || mine;

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    setPlacement(null);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  // Measured before paint, from the funnel's own edge: right-aligned under it, flipping and capping through the
  // shared menu geometry so a short window or a phone sheet never pushes the popover off screen.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const size = { width: panel.offsetWidth, height: panel.scrollHeight };
      setPlacement(
        placeMenu({
          x: trigger.right - size.width,
          y: trigger.bottom + PANEL_GAP_PX,
          size,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }),
      );
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, spaces.length]);

  // Land on the first choice once the popover is placed (it is hidden until then, and a hidden element cannot
  // take focus), so a keyboard opener can pick straight away.
  const placed = placement !== null;
  useEffect(() => {
    if (!open || !placed) return;
    panelRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });
  }, [open, placed]);

  // A press anywhere else closes it, except the funnel, whose own click toggles.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open, close]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const panel = panelRef.current;
    if (!panel) return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (next: number) => {
      event.preventDefault();
      const target = (next + items.length) % items.length;
      const item = items[target];
      if (!item) return;
      // The popover is its own scroller, so a long list must bring the focused choice into view. The two ends
      // go all the way, padding included: the first brings the label back, the last the footer.
      item.focus({ preventScroll: true });
      if (target === 0) panel.scrollTop = 0;
      else if (target === items.length - 1) panel.scrollTop = panel.scrollHeight;
      else (item.closest("label") ?? item).scrollIntoView({ block: "nearest" });
    };
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      case "ArrowDown":
        return focusAt(index + 1);
      case "ArrowUp":
        return focusAt(index < 0 ? items.length - 1 : index - 1);
      case "Home":
        return focusAt(0);
      case "End":
        return focusAt(items.length - 1);
      case "Tab":
        // The popover is portaled to the end of the document, so the natural Tab order would leave the app.
        return focusAt(event.shiftKey ? index - 1 : index + 1);
      default:
        return;
    }
  };

  const label = summary ? `Filter jobs, showing ${summary}` : "Filter jobs";

  return (
    <>
      <PanelIconButton
        label={label}
        pressed={active}
        popup={{ expanded: open, controls: panelId }}
        buttonRef={triggerRef}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <FunnelIcon aria-hidden="true" />
      </PanelIconButton>
      {open
        ? createPortal(
            <m.div
              ref={panelRef}
              id={panelId}
              role="dialog"
              aria-labelledby={labelId}
              // The shared outside-press guard (ContextMenu's) treats this as a menu panel.
              {...{ [MENU_PANEL_ATTR]: "" }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              style={{
                ...menuPanelStyle(placement ?? { top: 0, left: 0, maxHeight: 0 }),
                visibility: placement ? "visible" : "hidden",
              }}
              className="z-[110] w-64 max-w-[calc(100vw-1rem)] rounded-md bg-sheet p-1 shadow-float"
              onKeyDown={onKeyDown}
            >
              <p id={labelId} className="sr-only">
                Filter jobs
              </p>
              <Option
                checked={mine}
                onToggle={() => onMineChange(!mine)}
                data={{ "data-recent-mine-option": "" }}
              >
                <span className={`min-w-0 truncate ${mine ? "font-medium" : "text-ink-muted"}`}>
                  Assigned to me
                </span>
              </Option>
              <p id={spacesLabelId} className={`px-3 pb-1 pt-2 ${LABEL_CLASS}`}>
                Filter by space
              </p>
              <fieldset aria-labelledby={spacesLabelId} className="m-0 border-0 p-0">
                {spaces.map((space) => {
                  const checked = selected.has(space.id);
                  return (
                    <Option
                      key={space.id}
                      checked={checked}
                      onToggle={() => onToggle(space.id)}
                      data={{ "data-recent-space-option": space.id }}
                    >
                      {space.emoji ? (
                        <span className="shrink-0 leading-none" aria-hidden="true">
                          {space.emoji}
                        </span>
                      ) : null}
                      <span className={`min-w-0 truncate ${checked ? "font-medium" : "text-ink-muted"}`}>
                        {space.name}
                      </span>
                    </Option>
                  );
                })}
              </fieldset>
              <div className="flex items-center justify-between gap-2 px-1 pb-1 pt-2">
                <button
                  type="button"
                  disabled={!active}
                  onClick={onReset}
                  className="inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-sm bg-transparent px-3 text-ui font-medium text-ink-muted transition-[background-color,color,transform] duration-150 hover:bg-wash hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 focus-visible:ring-offset-1 focus-visible:ring-offset-sheet active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 coarse:h-11"
                >
                  Clear filters
                </button>
                <button
                  type="button"
                  onClick={() => close(true)}
                  className="inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-sm bg-well px-3 text-ui font-medium text-ink transition-[background-color,color,transform] duration-150 hover:bg-wash focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 focus-visible:ring-offset-1 focus-visible:ring-offset-sheet active:scale-[0.97] coarse:h-11"
                >
                  Done
                </button>
              </div>
            </m.div>,
            document.body,
          )
        : null}
    </>
  );
}
