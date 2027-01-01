import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useNavigate } from "react-router";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { useTheme } from "../design/theme";
import { toast } from "../design/toast";
import { spacePath } from "../spaces/sections";
import { AppFrame } from "./AppFrame";
import { useAppsSubscribe } from "./live";
import { presentClass, usePresent } from "./present";
import { AppVisibility, useWarm, type WarmApps, warmApps } from "./warm";

/** The app owns scrolling. Keep its viewport inside the sheet, even in landscape or above a keyboard. */
export const APP_PAGE_CLASS = "h-full min-h-0";

/** One app to show as the page. `asHome` when the space opened on it as the person's Home app (apps.md section 3a). */
export interface WarmAppTarget {
  spaceId: string;
  appId: string;
  asHome: boolean;
}

interface Entry extends WarmAppTarget {
  key: string;
}

interface Pool {
  show(target: WarmAppTarget): () => void;
}

const PoolContext = createContext<Pool | null>(null);

const keyOf = (t: { spaceId: string; appId: string }) => `page:${t.spaceId}/${t.appId}`;

/**
 * Shows `target` as the page from the space's warm pool while the calling route is mounted. Answers whether the pool
 * shows it; without a pool (a test rendering the route alone) the route draws the app itself.
 */
export function useShowWarmApp(target: WarmAppTarget | null): boolean {
  const pool = useContext(PoolContext);
  const spaceId = target?.spaceId;
  const appId = target?.appId;
  const asHome = target?.asHome ?? false;
  // A layout effect, so the app is in place in the same paint the route changes in.
  useLayoutEffect(() => {
    if (!pool || !spaceId || !appId) return;
    return pool.show({ spaceId, appId, asHome });
  }, [pool, spaceId, appId, asHome]);
  return pool !== null && target !== null;
}

/**
 * The space's app pages kept warm (apps.md §2, "Kept warm"): around the space's routes, every app page opened stays
 * mounted, the one the route shows in place and the rest hidden behind it (out of sight, out of reach of clicks,
 * focus and keys, and told they are hidden) until the person comes back or `warmApps` lets them go. The frames are
 * drawn in the order they were first opened and never reordered, since moving an iframe in the document reloads it.
 */
export function WarmAppPages({
  children,
  banners,
  store = warmApps,
}: {
  children: ReactNode;
  banners: ReactNode;
  store?: WarmApps;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [active, setActive] = useState<string | null>(null);
  // Read by the pruning below, which may run from an earlier render's effect after a page was shown.
  const activeRef = useRef<string | null>(null);
  const show = useCallback((target: WarmAppTarget) => {
    const key = keyOf(target);
    const entry: Entry = { ...target, key };
    setEntries((list) =>
      list.some((e) => e.key === key) ? list.map((e) => (e.key === key ? entry : e)) : [...list, entry],
    );
    activeRef.current = key;
    setActive(key);
    return () => {
      if (activeRef.current === key) activeRef.current = null;
      setActive((a) => (a === key ? null : a));
    };
  }, []);
  const pool = useMemo<Pool>(() => ({ show }), [show]);

  // Pages let go (too many, or idle too long) leave the pool.
  const version = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const kept = entries.filter((e) => e.key === active || store.has(e.key));
  useEffect(() => {
    void version;
    void active;
    setEntries((list) => {
      const next = list.filter((e) => e.key === activeRef.current || store.has(e.key));
      return next.length === list.length ? list : next;
    });
  }, [version, active, store]);

  // Normal routes scroll with the banners. An app scrolls inside its own frame, so give it
  // the space left below the banners. A long warning can scroll without covering the app.
  const showingApp = active !== null;
  return (
    <PoolContext.Provider value={pool}>
      <div className={showingApp ? "flex h-full flex-col" : "contents"}>
        <div className={showingApp ? "max-h-1/2 shrink-0 overflow-y-auto" : "contents"}>{banners}</div>
        <div className={showingApp ? "relative min-h-0 flex-1" : "relative h-full"}>
          {children}
          {kept.map((e) => (
            <WarmAppPage key={e.key} entry={e} shown={e.key === active} store={store} />
          ))}
        </div>
      </div>
    </PoolContext.Provider>
  );
}

function WarmAppPage({ entry, shown, store }: { entry: Entry; shown: boolean; store: WarmApps }) {
  useWarm(entry.key, shown, store);
  return (
    <div
      data-warm-app={entry.appId}
      inert={!shown}
      aria-hidden={shown ? undefined : true}
      // Hidden, it keeps the page's size (so its layout and scroll stay put) behind whatever is shown.
      className={shown ? APP_PAGE_CLASS : "invisible absolute inset-x-0 top-0 h-full overflow-hidden"}
    >
      <AppVisibility visible={shown}>
        <AppStage spaceId={entry.spaceId} appId={entry.appId} asHome={entry.asHome} visible={shown} />
      </AppVisibility>
    </div>
  );
}

/** The app in the `page` mount, and its stage for presenting full screen. */
export function AppStage({
  spaceId,
  appId,
  asHome,
  visible,
}: {
  spaceId: string;
  appId: string;
  asHome: boolean;
  visible: boolean;
}) {
  const me = useSession().data;
  const apps = useTool("apps.list", {}, { space: spaceId });
  const app = apps.data?.items.find((item) => item.id === appId);
  const theme = useTheme();
  // The app asks to present (a deck, a dashboard); the page goes full screen around it.
  const stage = useRef<HTMLDivElement>(null);
  const present = usePresent(stage);
  const navigate = useNavigate();
  const subscribe = useAppsSubscribe();
  const shown = useRef(visible);
  shown.current = visible;

  // Going elsewhere while presenting leaves full screen; the app stays warm behind.
  const { presenting, exit } = present;
  useEffect(() => {
    if (!visible && presenting) exit();
  }, [visible, presenting, exit]);

  // A Home app that doesn't open falls back to the new job page, but only while it is the page being looked at.
  const fallBack = (why: string) => {
    if (!shown.current) return;
    toast({
      title: "Your Home app didn't open",
      body: `${why} Opened the new job page instead.`,
      tone: "error",
    });
    navigate(spacePath(spaceId), { replace: true });
  };

  return (
    <div ref={stage} className={`flex h-full min-h-0 flex-col ${presentClass(present.mode)}`}>
      {me ? (
        <AppFrame
          className="min-h-0 flex-1"
          spaceId={spaceId}
          appId={appId}
          app={app}
          personId={me.id}
          mount={present.presenting ? "present" : "page"}
          theme={theme}
          subscribe={subscribe}
          visible={visible}
          onOpenError={asHome ? fallBack : undefined}
          onPresent={present.enter}
          onExitPresent={present.exit}
          onOpenJob={(jobId) => {
            // A job the app started; Back (or the app's row in the panel) returns to the app, as it was.
            present.exit();
            navigate(`/spaces/${spaceId}/jobs/${encodeURIComponent(jobId)}`);
          }}
        />
      ) : null}
      {present.presenting ? (
        <Button
          size="sm"
          variant="neutral"
          className="absolute right-3 top-3 z-10 opacity-70 hover:opacity-100 focus-visible:opacity-100"
          onClick={present.exit}
        >
          Exit
        </Button>
      ) : null}
    </div>
  );
}
