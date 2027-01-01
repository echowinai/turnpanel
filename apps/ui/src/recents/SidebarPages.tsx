import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PencilIcon,
  PlusIcon,
  Squares2X2Icon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { AppIcon } from "../apps/AppIcon";
import { AppVisibility, useWarm } from "../apps/warm";
import { ContextMenu, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { APP_PAGE_PREFIX, appPageId } from "./app-pages";
import {
  dotKeyTarget,
  freshWheel,
  neighbourId,
  RELAYED_WHEEL_EVENT,
  type RelayedWheelDetail,
  sidewaysScrollerTakes,
  WHEEL_GAP_MS,
  wheelStep,
} from "./page-nav";
import type { SidebarPage, SidebarPageState } from "./pages";

/**
 * One page of the strip. A running page (`mountNear`, an app) is mounted while it is the current page or next to it,
 * and once it has been the current page it stays mounted, out of view, while it is warm (apps/warm.ts), so turning
 * back to it finds it as it was. Only the current page can be seen or reached.
 */
function PageSlot({
  page: p,
  current,
  near,
  children,
}: {
  page: SidebarPage;
  current: boolean;
  near: boolean;
  children: () => ReactNode;
}) {
  const [opened, setOpened] = useState(current);
  useEffect(() => {
    if (current) setOpened(true);
  }, [current]);
  const warm = useWarm(p.mountNear && (opened || current) ? `sidebar:${p.id}` : null, current);
  // Let go of (too many warm, or idle too long): it unmounts until it is the page again.
  useEffect(() => {
    if (opened && !current && !warm) setOpened(false);
  }, [opened, current, warm]);
  const mounted = !p.mountNear || current || near || (opened && warm);
  return (
    <div
      id={`sidebar-page-${p.id}`}
      role="tabpanel"
      aria-label={p.title}
      aria-hidden={current ? undefined : true}
      inert={!current}
      data-sidebar-page={p.id}
      className="h-full w-full min-w-0 shrink-0"
    >
      {mounted ? <AppVisibility visible={current}>{children()}</AppVisibility> : null}
    </div>
  );
}

/** The phone pager's extra tab: the main window is the page before the first. */
export const MAIN_TAB_ID = "main-window";
const MAIN_TAB = { id: MAIN_TAB_ID, title: "Main window", icon: "💬" } as const;

export interface PagerSlot {
  /** The swipe hook paints the strip's position on every touch sample (edge-swipe.ts). */
  registerStrip: (el: HTMLElement | null) => void;
  /** The main window's tab: back to the sheet. */
  onMain: () => void;
}

interface SidebarPagesProps {
  spaces: Space[];
  page: SidebarPageState;
  onNavigate?: () => void;
  onToggle?: () => void;
  width?: number;
  fillWidth?: boolean;
  pager?: PagerSlot;
  /** In a space: adding, removing and arranging its apps from the tabs. */
  apps?: PageTabsApps | undefined;
}

/**
 * The right column as a framework of pages (pages.tsx): one visible at a time, sliding sideways. On desktop,
 * hovering (or focusing) the column shows a round arrow at each edge that has a page beyond it, and a trackpad's
 * two-finger sideways swipe turns a page (`useTrackpadSwipe`). On a phone the same strip is the swipe pager's (`pager`): the hook drives it from
 * the finger and the tabs count the main window as the first page.
 */
export function SidebarPages({
  spaces,
  page,
  onNavigate,
  onToggle,
  width,
  fillWidth = false,
  pager,
  apps,
}: SidebarPagesProps) {
  const pages = page.pages;
  const pageIds = pages.map((p) => p.id);
  const previous = neighbourId(pageIds, page.id, -1);
  const next = neighbourId(pageIds, page.id, 1);
  const titleOf = (id: string | null) => pages.find((p) => p.id === id)?.title ?? "";
  const viewport = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement | null>(null);
  useTrackpadSwipe(
    viewport,
    strip,
    page.index,
    pager ? null : { ids: pageIds, current: page.id, setId: page.setId },
  );

  const arrow =
    "absolute top-1/2 z-10 flex size-7 -translate-y-1/2 items-center justify-center rounded-full bg-frame/90 text-ink-muted opacity-0 shadow-float ring-1 ring-line transition-opacity duration-150 hover:text-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 group-hover/pages:opacity-100 coarse:hidden";

  return (
    <aside
      aria-label="Right sidebar"
      className={`group/pages relative flex h-full min-h-0 shrink-0 flex-col bg-transparent max-md:bg-frame md:p-2 ${fillWidth ? "min-w-0 grow" : width ? "" : "w-full"}`}
      style={fillWidth || !width ? undefined : { width }}
    >
      <div
        ref={viewport}
        className="relative min-h-0 flex-1 overflow-hidden overscroll-x-contain md:rounded-lg md:border md:border-line md:bg-frame/92 md:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
      >
        <div
          ref={(el) => {
            strip.current = el;
            pager?.registerStrip(el);
          }}
          data-sidebar-strip=""
          className={`flex h-full w-full ${pager ? "will-change-transform" : "transition-transform duration-300 ease-out motion-reduce:transition-none"}`}
          style={pager ? undefined : { transform: `translate3d(${-page.index * 100}%, 0, 0)` }}
        >
          {pages.map((p, i) => (
            <PageSlot key={p.id} page={p} current={p.id === page.id} near={Math.abs(i - page.index) <= 1}>
              {() => p.render({ spaces, onNavigate, onToggle })}
            </PageSlot>
          ))}
        </div>
        {previous ? (
          <button
            type="button"
            className={`${arrow} left-1`}
            aria-label={`Previous page: ${titleOf(previous)}`}
            title={`Previous page: ${titleOf(previous)}`}
            onClick={() => page.setId(previous)}
          >
            <ChevronLeftIcon className="size-4" aria-hidden="true" />
          </button>
        ) : null}
        {next ? (
          <button
            type="button"
            className={`${arrow} right-1`}
            aria-label={`Next page: ${titleOf(next)}`}
            title={`Next page: ${titleOf(next)}`}
            onClick={() => page.setId(next)}
          >
            <ChevronRightIcon className="size-4" aria-hidden="true" />
          </button>
        ) : null}
        {/* Keep the page switcher inside the shared frame as pages slide beneath it. */}
        <div className="pointer-events-none absolute inset-x-2 bottom-2 z-10 flex justify-center md:bottom-1">
          <PageTabs page={page} pager={pager} apps={apps} />
        </div>
      </div>
    </aside>
  );
}

interface SwipePages {
  ids: string[];
  current: string;
  setId: (id: string) => void;
}

/**
 * A trackpad's two-finger sideways swipe over the column (or, relayed, over an app on one of its pages) turns one
 * page per gesture, the strip following the fingers until it does (page-nav.ts has the rules). Wheels are listened
 * to natively, not passively, so a swipe the column takes can't also scroll or send the browser back a page. Off
 * (`pages` null) on the phone, where the touch pager drives the strip.
 */
function useTrackpadSwipe(
  viewport: React.RefObject<HTMLDivElement | null>,
  strip: React.RefObject<HTMLDivElement | null>,
  index: number,
  pages: SwipePages | null,
) {
  const latest = useRef({ pages, index });
  latest.current = { pages, index };
  const on = pages !== null;
  useEffect(() => {
    const el = viewport.current;
    if (!on || !el) return;
    let state = freshWheel;
    let ending: ReturnType<typeof setTimeout> | undefined;
    // The strip's resting place comes from React; only a drag, and the slide that ends one, are painted here.
    let painted = 0;
    const paint = (offset: number, at = latest.current.index) => {
      const s = strip.current;
      painted = offset;
      if (!s) return;
      s.style.transitionDuration = offset === 0 ? "" : "0ms";
      s.style.transform = `translate3d(calc(${-at * 100}% + ${offset}px), 0, 0)`;
    };
    const feed = (deltaX: number, deltaY: number, contentCanScroll: (direction: -1 | 1) => boolean) => {
      const current = latest.current.pages;
      if (!current) return false;
      const step = wheelStep(state, {
        deltaX,
        deltaY,
        now: performance.now(),
        canTurn: (direction) => neighbourId(current.ids, current.current, direction) !== null,
        contentCanScroll,
      });
      state = step.state;
      clearTimeout(ending);
      // The gesture is over once its events stop: whatever it gathered is let go and the strip settles back.
      ending = setTimeout(() => {
        state = freshWheel;
        if (painted !== 0) paint(0);
      }, WHEEL_GAP_MS);
      const target = step.direction === 0 ? null : neighbourId(current.ids, current.current, step.direction);
      if (target) {
        // Slide on from where the fingers left it, straight to the new page (React draws the same place next).
        if (painted !== 0) paint(0, current.ids.indexOf(target));
        current.setId(target);
      } else if (step.offset !== painted) {
        paint(step.offset);
      }
      return step.consume;
    };
    const onWheel = (e: WheelEvent) => {
      // A mouse wheel scrolls in lines (Firefox) or vertically; Shift turns it sideways, and that stays a scroll.
      if (e.deltaMode !== 0 || e.shiftKey || e.ctrlKey) return;
      const takes = (direction: -1 | 1) => sidewaysScrollerTakes(e.target, el, direction);
      if (feed(e.deltaX, e.deltaY, takes) && e.cancelable) e.preventDefault();
    };
    const onRelayed = (e: Event) => {
      const { deltaX, deltaY, appScrolls } = (e as CustomEvent<RelayedWheelDetail>).detail;
      feed(deltaX, deltaY, (direction) => appScrolls || sidewaysScrollerTakes(e.target, el, direction));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener(RELAYED_WHEEL_EVENT, onRelayed);
    return () => {
      clearTimeout(ending);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener(RELAYED_WHEEL_EVENT, onRelayed);
      if (painted !== 0) paint(0);
    };
  }, [on, viewport, strip]);
}

/** What the tabs need to add, remove and arrange the space's apps in the column (app-pages.tsx `useTabApps`). */
export interface PageTabsApps {
  /** Apps that could be added: installed, turned on and not in the column yet. Undefined while they load. */
  addable: { id: string; name: string; iconUrl?: string | null | undefined }[] | undefined;
  add: (appId: string) => void;
  remove: (appId: string) => void;
  /** Move `appId` to where `toAppId` is. */
  place: (appId: string, toAppId: string) => void;
  /** The space's Apps page, where apps are made and installed. */
  manage: () => void;
}

const appIdOfTab = (tabId: string) =>
  tabId.startsWith(APP_PAGE_PREFIX) ? tabId.slice(APP_PAGE_PREFIX.length) : null;

const TAB_BUTTON =
  "flex h-6 min-w-7 items-center justify-center rounded-full px-1.5 text-[13px] leading-none transition-[background-color,opacity] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 coarse:h-9 coarse:min-w-11";

/**
 * One small icon per page along the bottom: the current one is a tinted pill, each jumps straight to its page.
 * Arrow keys, Home and End move between them (a tablist with one tab stop). The phone's pager adds the main
 * window as the first tab.
 *
 * In a space (`apps`), a + after the last tab picks one of the space's apps to add as a page, and an edit button
 * (shown while the column is hovered or focused, always on touch) arranges the apps' tabs in place: drag one onto
 * another, or Shift with an arrow key, and each app's tab gets a remove badge. Recent jobs and Widgets stay first.
 */
export function PageTabs({
  page,
  pager,
  apps,
}: {
  page: SidebarPageState;
  pager?: PagerSlot;
  apps?: PageTabsApps | undefined;
}) {
  const tabs = pager ? [MAIN_TAB, ...page.pages] : page.pages;
  const ids = tabs.map((t) => t.id);
  const hasAppTabs = ids.some((id) => appIdOfTab(id) !== null);
  const [editing, setEditing] = useState(false);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ x: number; y: number } | null>(null);
  // An app just added becomes a page a render later; it is opened once it is one.
  const [opening, setOpening] = useState<string | null>(null);
  const { setId } = page;
  useEffect(() => {
    if (!opening || !ids.includes(opening)) return;
    setOpening(null);
    setId(opening);
  }, [opening, ids, setId]);
  // Nothing left to arrange ends the editing.
  useEffect(() => {
    if (editing && !hasAppTabs) setEditing(false);
  }, [editing, hasAppTabs]);

  const select = (id: string) => (id === MAIN_TAB_ID ? pager?.onMain() : page.setId(id));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editing && e.key === "Escape") {
      e.preventDefault();
      setEditing(false);
      return;
    }
    const focused = (e.target as HTMLElement).dataset?.tab;
    const appId = focused ? appIdOfTab(focused) : null;
    if (editing && apps && appId && e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const neighbour = neighbourId(ids, focused ?? "", e.key === "ArrowLeft" ? -1 : 1);
      const to = neighbour ? appIdOfTab(neighbour) : null;
      if (to) apps.place(appId, to);
      return;
    }
    const target = dotKeyTarget(ids, page.id, e.key);
    if (!target) return;
    e.preventDefault();
    select(target);
    e.currentTarget.querySelector<HTMLElement>(`[data-tab="${target}"]`)?.focus();
  };
  const endDrag = () => {
    setDragged(null);
    setOver(null);
  };
  const pickerItems: ContextMenuNodes = apps
    ? [
        ...(apps.addable === undefined
          ? [
              {
                kind: "action" as const,
                id: "loading",
                label: "Loading apps…",
                disabled: true,
                onSelect: () => undefined,
                title: "Loading apps",
              },
            ]
          : apps.addable.length === 0
            ? [
                {
                  kind: "action" as const,
                  id: "none",
                  label: "No other apps to add",
                  disabled: true,
                  onSelect: () => undefined,
                  title: "Every app in this space is in the sidebar already",
                },
              ]
            : apps.addable.map((app) => ({
                kind: "action" as const,
                id: `add-${app.id}`,
                label: (
                  <span className="flex items-center gap-2">
                    <AppIcon
                      name={app.name}
                      iconUrl={app.iconUrl}
                      className="size-5 rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))]"
                      letterClassName="text-[11px] font-semibold leading-none text-splash-ink"
                    />
                    <span className="truncate">{app.name}</span>
                  </span>
                ),
                onSelect: () => {
                  setPicker(null);
                  apps.add(app.id);
                  setOpening(appPageId(app.id));
                },
              }))),
        { kind: "separator" as const },
        {
          kind: "action" as const,
          id: "manage",
          label: "Manage apps",
          icon: Squares2X2Icon,
          onSelect: () => {
            setPicker(null);
            apps.manage();
          },
        },
      ]
    : [];
  const control = `${TAB_BUTTON} text-ink-muted hover:bg-wash hover:text-ink`;
  return (
    <div className="pointer-events-auto flex h-9 shrink-0 items-center justify-center gap-1 coarse:h-12">
      <div
        role="tablist"
        aria-label="Sidebar pages"
        onKeyDown={onKeyDown}
        className="flex items-center gap-1"
      >
        {tabs.map((t) => {
          const current = t.id === page.id;
          const appId = appIdOfTab(t.id);
          const arrangeable = editing && apps !== undefined && appId !== null;
          return (
            <span
              key={t.id}
              className={`relative flex rounded-full ${arrangeable && over === t.id && dragged !== t.id ? "ring-2 ring-splash" : ""} ${dragged === t.id ? "opacity-40" : ""}`}
            >
              <button
                type="button"
                role="tab"
                data-tab={t.id}
                id={`sidebar-tab-${t.id}`}
                aria-selected={current}
                aria-controls={t.id === MAIN_TAB_ID ? undefined : `sidebar-page-${t.id}`}
                aria-label={t.title}
                aria-roledescription={arrangeable ? "movable tab" : undefined}
                title={arrangeable ? `${t.title}: drag to move, or Shift and an arrow key` : t.title}
                tabIndex={current ? 0 : -1}
                draggable={arrangeable}
                onDragStart={(e) => {
                  setDragged(t.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", t.id);
                }}
                onDragOver={(e) => {
                  if (!arrangeable || !dragged) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setOver(t.id);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const from = dragged ? appIdOfTab(dragged) : null;
                  if (arrangeable && from && appId) apps.place(from, appId);
                  endDrag();
                }}
                onDragEnd={endDrag}
                onClick={() => select(t.id)}
                className={`${TAB_BUTTON} ${arrangeable ? "cursor-grab active:cursor-grabbing" : ""} ${
                  current ? "bg-splash/15 opacity-100" : "opacity-55 hover:bg-wash hover:opacity-100"
                }`}
              >
                <span aria-hidden="true">{t.icon}</span>
              </button>
              {arrangeable ? (
                <button
                  type="button"
                  aria-label={`Remove ${t.title} from the sidebar`}
                  title={`Remove ${t.title} from the sidebar`}
                  onClick={() => apps.remove(appId)}
                  className="absolute -right-1 -top-1 flex size-3.5 items-center justify-center rounded-full bg-ink-muted text-sheet ring-2 ring-frame hover:bg-ink focus-visible:outline-none focus-visible:ring-splash/60 coarse:size-5"
                >
                  <XMarkIcon className="size-2.5 coarse:size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </span>
          );
        })}
      </div>
      {apps ? (
        <>
          <button
            type="button"
            aria-label="Add an app to the sidebar"
            title="Add an app to the sidebar"
            aria-haspopup="menu"
            aria-expanded={picker !== null}
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              setPicker({ x: box.left, y: box.top });
            }}
            className={control}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
          </button>
          {hasAppTabs ? (
            <button
              type="button"
              aria-label={editing ? "Done arranging" : "Arrange the sidebar's apps"}
              title={editing ? "Done arranging" : "Arrange the sidebar's apps"}
              aria-pressed={editing}
              onClick={() => setEditing((v) => !v)}
              className={`${control} ${editing ? "bg-splash/15 text-ink opacity-100" : "opacity-0 focus-visible:opacity-100 group-hover/pages:opacity-100 group-focus-within/pages:opacity-100 coarse:opacity-100"}`}
            >
              {editing ? (
                <CheckIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <PencilIcon className="size-3.5" aria-hidden="true" />
              )}
            </button>
          ) : null}
          {picker ? (
            <ContextMenu
              anchor={picker}
              items={pickerItems}
              label="Add an app to the sidebar"
              onClose={() => setPicker(null)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
