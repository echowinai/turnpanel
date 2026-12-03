import { ChevronRightIcon } from "@heroicons/react/24/outline";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { useTool } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { AppFrame } from "../apps/AppFrame";
import { AppIcon } from "../apps/AppIcon";
import { useAppsSubscribe } from "../apps/live";
import { useSession } from "../auth/session";
import { useTheme } from "../design/theme";
import { personKey } from "../shell/persist";
import { spacePath } from "../spaces/sections";
import { PanelIconButton } from "./PanelIconButton";
import { type SidebarPage, sidebarPages } from "./pages";
import { LABEL_CLASS, SLOT_GUTTER, SLOT_TEXT_PAD } from "./RecentRow";
import type { PageTabsApps } from "./SidebarPages";

/**
 * Apps as pages of the right column. Which apps a person put there is kept per space, per person, in this browser
 * (localStorage `sidebarApps.<spaceId>`, a list of app ids in the order added), like the other per-space interface
 * choices (pinned jobs): it is an arrangement of the person's own window, not shared space data.
 */

type AppRow = ToolOutput<"apps.list">["items"][number];

export const APP_PAGE_PREFIX = "app:";
export const appPageId = (appId: string) => `${APP_PAGE_PREFIX}${appId}`;

// The stored list is one JSON string. Components read it through useSyncExternalStore so the left panel's menu and
// the column (separate parts of the tree) stay in step; storage that refuses writes keeps the list in memory.
const listeners = new Set<() => void>();
const memory = new Map<string, string>();

function readRaw(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return memory.get(key) ?? "";
  }
}

function writeRaw(key: string, raw: string): void {
  try {
    window.localStorage.setItem(key, raw);
  } catch {
    memory.set(key, raw);
  }
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function parseAppIds(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((v): v is string => typeof v === "string" && v !== ""))];
  } catch {
    return [];
  }
}

export const addAppId = (ids: string[], id: string): string[] => (ids.includes(id) ? ids : [...ids, id]);
export const removeAppId = (ids: string[], id: string): string[] => ids.filter((x) => x !== id);

/** Move an id `delta` places; at either end it stays. */
export function moveAppId(ids: string[], id: string, delta: number): string[] {
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return ids;
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

/** Move `id` to where `to` is now (before it moving left, after it moving right); unknown ids leave the list. */
export function placeAppId(ids: string[], id: string, to: string): string[] {
  const from = ids.indexOf(id);
  const at = ids.indexOf(to);
  if (from < 0 || at < 0 || from === at) return ids;
  const next = [...ids];
  next.splice(from, 1);
  next.splice(at, 0, id);
  return next;
}

export interface SidebarApps {
  /** The pinned app ids in order (some may no longer be installed). */
  ids: string[];
  has: (appId: string) => boolean;
  add: (appId: string) => void;
  remove: (appId: string) => void;
  move: (appId: string, delta: number) => void;
  /** Move `appId` to where `toAppId` is (drag and drop). */
  place: (appId: string, toAppId: string) => void;
}

/**
 * A moved app keeps its id, so its place in the person's right column goes with it: out of the old space's list and
 * onto the end of the new one's, when it was there (apps.md section 3b).
 */
export function moveSidebarApp(personId: string, appId: string, fromSpace: string, toSpace: string): void {
  const from = personKey(personId, `sidebarApps.${fromSpace}`);
  const ids = parseAppIds(readRaw(from));
  if (!ids.includes(appId)) return;
  writeRaw(from, JSON.stringify(removeAppId(ids, appId)));
  const to = personKey(personId, `sidebarApps.${toSpace}`);
  writeRaw(to, JSON.stringify(addAppId(parseAppIds(readRaw(to)), appId)));
}

/** This space's apps shown in the right column, for this person. */
export function useSidebarApps(personId: string, spaceId: string | undefined): SidebarApps {
  const key = spaceId ? personKey(personId, `sidebarApps.${spaceId}`) : null;
  const raw = useSyncExternalStore(
    subscribe,
    () => (key ? readRaw(key) : ""),
    () => "",
  );
  const ids = useMemo(() => parseAppIds(raw), [raw]);
  const update = useCallback(
    (change: (ids: string[]) => string[]) => {
      if (key) writeRaw(key, JSON.stringify(change(parseAppIds(readRaw(key)))));
    },
    [key],
  );
  return {
    ids,
    has: (appId) => ids.includes(appId),
    add: (appId) => update((list) => addAppId(list, appId)),
    remove: (appId) => update((list) => removeAppId(list, appId)),
    move: (appId, delta) => update((list) => moveAppId(list, appId, delta)),
    place: (appId, toAppId) => update((list) => placeAppId(list, appId, toAppId)),
  };
}

/** An app that can be a page: installed and turned on. Anything else drops out silently. */
const usable = (app: AppRow | undefined): app is AppRow =>
  Boolean(app && app.status === "installed" && app.enabled);

/** The page for one app. Its tab is the app's icon (its letter when it has none) and its title the app's name. */
export function appPage(spaceId: string, app: AppRow): SidebarPage {
  return {
    id: appPageId(app.id),
    title: app.name,
    icon: (
      <AppIcon
        name={app.name}
        iconUrl={app.iconUrl}
        className="size-5 rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))]"
        letterClassName="text-[11px] font-semibold leading-none text-splash-ink"
      />
    ),
    // An app is a running page of its own, so it is only kept mounted near the current page (SidebarPages).
    mountNear: true,
    render: (context) => <AppSidebarPage spaceId={spaceId} app={app} onToggle={context.onToggle} />,
  };
}

/** The builtin pages, then the space's pinned apps in the order added, skipping any no longer installed or on. */
export function mergePages(
  spaceId: string | undefined,
  pinned: readonly string[],
  apps: readonly AppRow[] | undefined,
): readonly SidebarPage[] {
  if (!spaceId || !apps) return sidebarPages;
  const extra = pinned.flatMap((id) => {
    const app = apps.find((a) => a.id === id);
    return usable(app) ? [appPage(spaceId, app)] : [];
  });
  return extra.length === 0 ? sidebarPages : [...sidebarPages, ...extra];
}

/** Every page of the right column in a space: Recent jobs, Widgets, then its pinned apps. */
export function useSidebarPages(personId: string, spaceId: string | undefined): readonly SidebarPage[] {
  const apps = useTool("apps.list", {}, { space: spaceId, enabled: Boolean(spaceId) });
  const { ids } = useSidebarApps(personId, spaceId);
  const items = apps.data?.items;
  return useMemo(() => mergePages(spaceId, ids, items), [spaceId, ids, items]);
}

/**
 * What the column's page tabs need to add, remove and arrange this space's apps there: the apps that could still
 * be added (installed, turned on, not in the column yet; undefined while the list loads) and the changes. None
 * outside a space.
 */
export function useTabApps(personId: string, spaceId: string | undefined): PageTabsApps | undefined {
  const apps = useTool("apps.list", {}, { space: spaceId, enabled: Boolean(spaceId) });
  const sidebarApps = useSidebarApps(personId, spaceId);
  const navigate = useNavigate();
  const { ids, add, remove, place } = sidebarApps;
  const items = apps.data?.items;
  const addable = useMemo(
    () =>
      items
        ?.filter((app) => usable(app) && !ids.includes(app.id))
        .map((app) => ({ id: app.id, name: app.name, iconUrl: app.iconUrl })),
    [items, ids],
  );
  if (!spaceId) return undefined;
  return {
    addable,
    add,
    remove,
    place,
    manage: () => navigate(spacePath(spaceId, "apps")),
  };
}

/**
 * An app as a page of the column: a slim header with its name and the fold, then the app in the `sidebar` mount
 * (apps.md section 2), which tells it the room is narrow.
 */
function AppSidebarPage({
  spaceId,
  app,
  onToggle,
}: {
  spaceId: string;
  app: AppRow;
  onToggle?: (() => void) | undefined;
}) {
  const me = useSession().data;
  const theme = useTheme();
  const subscribe = useAppsSubscribe();
  const navigate = useNavigate();
  return (
    <div className="flex h-full min-h-0 flex-col p-2 pb-12 coarse:pb-15">
      <div className="mx-2 flex h-7 shrink-0 items-center coarse:h-11">
        <h2 className={`flex min-w-0 grow items-center ${SLOT_GUTTER}`}>
          <span className={`min-w-0 grow truncate ${SLOT_TEXT_PAD} ${LABEL_CLASS}`}>{app.name}</span>
        </h2>
        <span className="flex shrink-0 items-center pl-1 coarse:[&_button]:size-11 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:p-1 [&_svg]:size-3.5">
          <PanelIconButton label="Fold the recent jobs column" onClick={() => onToggle?.()}>
            <ChevronRightIcon aria-hidden="true" />
          </PanelIconButton>
        </span>
      </div>
      <div className="min-h-0 flex-1 pt-1">
        {me ? (
          <AppFrame
            className="min-h-0"
            spaceId={spaceId}
            appId={app.id}
            app={app}
            personId={me.id}
            mount="sidebar"
            theme={theme}
            subscribe={subscribe}
            // The job opens in the main area; the app stays in the column, and a phone's drawer closes on the way.
            onOpenJob={(jobId) => navigate(`/spaces/${spaceId}/jobs/${encodeURIComponent(jobId)}`)}
          />
        ) : null}
      </div>
    </div>
  );
}
