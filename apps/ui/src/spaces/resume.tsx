import { useEffect, useRef } from "react";
import { useLocation } from "react-router";
import { personKey } from "../shell/persist";

/**
 * Where a person was in a space (screens.md section 2, "Coming back"), so opening the space again lands there: the
 * page's address and how far the sheet was scrolled. Kept per person and per space in this browser
 * (`lastPlace.<spaceId>`), with the space they were last in (`lastSpace`) for reopening TurnPanel. Not synced across
 * devices: a scroll position belongs to one window's size, like the other per-space arrangements of the window.
 */
export interface Place {
  /** The page's address inside the space, with its lasting query (one-shot ones dropped). */
  path: string;
  /** The sheet's scroll from the top, in pixels. */
  top: number;
  /** Whether the sheet was at (or within a few pixels of) its end, so a job's transcript keeps following. */
  atEnd: boolean;
}

/** Query values that do something once on arrival (seed a draft, run an action, ring a message): never brought back. */
const ONE_SHOT = ["prompt", "action", "request", "message", "call", "invite", "turnpanel_error"];

/** Within this many pixels of the end the sheet counts as at its end (the transcript's follow threshold). */
export const AT_END_PX = 80;

/** How long a restore waits for the page's content to be tall enough before settling where it can. */
export const RESTORE_WAIT_MS = 5000;

const placeKey = (personId: string, spaceId: string) => personKey(personId, `lastPlace.${spaceId}`);
const lastSpaceKey = (personId: string) => personKey(personId, "lastSpace");

/** The address worth coming back to for a location in a space, or null for the space's own address and elsewhere. */
export function placePath(spaceId: string, pathname: string, search: string): string | null {
  const base = `/spaces/${spaceId}/`;
  if (!pathname.startsWith(base) || pathname.length === base.length) return null;
  const params = new URLSearchParams(search);
  for (const name of ONE_SHOT) params.delete(name);
  const query = params.toString();
  return `${pathname}${query ? `?${query}` : ""}`;
}

/** Whether the address carries something to do once: such an arrival goes where it says, not where the person was. */
export const hasOneShot = (search: string): boolean => {
  const params = new URLSearchParams(search);
  return ONE_SHOT.some((name) => params.has(name));
};

/** What a remembered address needs to still exist: its job or its app. Other pages are always there. */
export function placeTarget(path: string): { kind: "job" | "app"; id: string } | null {
  const job = /^\/spaces\/[^/]+\/jobs\/([^/?]+)/.exec(path);
  if (job?.[1] && job[1] !== "new" && job[1] !== "all") return { kind: "job", id: job[1] };
  const app = /^\/spaces\/[^/]+\/apps\/([^/?]+)/.exec(path);
  if (app?.[1]) return { kind: "app", id: app[1] };
  return null;
}

function parsePlace(raw: string | null, spaceId: string): Place | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Place> | null;
    if (!value || typeof value.path !== "string" || !value.path.startsWith(`/spaces/${spaceId}/`))
      return null;
    const top = typeof value.top === "number" && Number.isFinite(value.top) ? Math.max(0, value.top) : 0;
    return { path: value.path, top, atEnd: value.atEnd !== false };
  } catch {
    return null;
  }
}

/** The person's last place in a space, or null when there is none (or storage can't be read). */
export function readPlace(personId: string, spaceId: string): Place | null {
  try {
    return parsePlace(window.localStorage.getItem(placeKey(personId, spaceId)), spaceId);
  } catch {
    return null;
  }
}

export function writePlace(personId: string, spaceId: string, place: Place): void {
  try {
    window.localStorage.setItem(placeKey(personId, spaceId), JSON.stringify(place));
  } catch {
    // Not remembered; the space opens on its Home app or Jobs.
  }
}

export function forgetPlace(personId: string, spaceId: string): void {
  try {
    window.localStorage.removeItem(placeKey(personId, spaceId));
  } catch {
    // Nothing to forget.
  }
}

/** The space the person was last in, for `/`. */
export function readLastSpace(personId: string): string | null {
  try {
    const raw = window.localStorage.getItem(lastSpaceKey(personId));
    const value: unknown = raw ? JSON.parse(raw) : null;
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

function writeLastSpace(personId: string, spaceId: string): void {
  try {
    window.localStorage.setItem(lastSpaceKey(personId), JSON.stringify(spaceId));
  } catch {
    // Not remembered; `/` opens the first space.
  }
}

/**
 * The place the page now showing is being resumed at, read while it renders (before the keeper writes the new one):
 * the remembered place when it is this address, null otherwise. The job view reads it to keep from following its
 * end when the person had scrolled up.
 */
export function useResumedPlace(personId: string | undefined, spaceId: string): Place | null {
  const location = useLocation();
  const path = placePath(spaceId, location.pathname, location.search);
  const saved = personId && path && !hasOneShot(location.search) ? readPlace(personId, spaceId) : null;
  return saved && saved.path === path ? saved : null;
}

/**
 * Scrolls `el` to `top` once its content is tall enough, waiting for it to load up to RESTORE_WAIT_MS and then
 * settling as near as it can. A wheel, touch, key or press by the person ends the wait, so it never jumps under them.
 * Returns a cancel.
 */
export function restoreScroll(el: HTMLElement, top: number, onDone?: () => void): () => void {
  const GESTURES = ["wheel", "touchstart", "pointerdown"] as const;
  const started = Date.now();
  let frame = 0;
  let over = false;
  const finish = () => {
    if (over) return;
    over = true;
    cancelAnimationFrame(frame);
    for (const type of GESTURES) el.removeEventListener(type, finish);
    window.removeEventListener("keydown", finish);
    onDone?.();
  };
  for (const type of GESTURES) el.addEventListener(type, finish, { passive: true });
  window.addEventListener("keydown", finish);
  const step = () => {
    if (over) return;
    const room = el.scrollHeight - el.clientHeight;
    if (room >= top - 1 || Date.now() - started >= RESTORE_WAIT_MS) {
      el.scrollTop = Math.min(top, Math.max(0, room));
      finish();
      return;
    }
    frame = requestAnimationFrame(step);
  };
  step();
  return finish;
}

/** How long the sheet's scroll waits before it is written, so a fling is one write. */
const WRITE_DEBOUNCE_MS = 200;

/**
 * Remembers where the person is in this space (placed inside the space's sheet): the space itself, the page's
 * address on every change, and the sheet's scroll as it moves. Arriving at the remembered address (opening the
 * space, a reload, coming back from elsewhere) scrolls the sheet back to where it was. Arriving at any other page
 * starts the sheet at its top, since every page shares the one sheet and would otherwise open wherever the last
 * one left it (a job's transcript leaves it at its end, which put the new job page's message box out of sight).
 * A job's view is left alone: it follows its own end.
 */
export function PlaceKeeper({ personId, spaceId }: { personId: string; spaceId: string }) {
  const location = useLocation();
  const path = placePath(spaceId, location.pathname, location.search);
  const fresh = hasOneShot(location.search);
  const anchor = useRef<HTMLSpanElement>(null);
  const shownPathname = useRef<string | null>(null);

  useEffect(() => writeLastSpace(personId, spaceId), [personId, spaceId]);

  useEffect(() => {
    if (!path) return;
    const sheet = anchor.current?.closest("main") ?? null;
    const saved = readPlace(personId, spaceId);
    const resumed = !fresh && saved?.path === path ? saved : null;
    writePlace(personId, spaceId, resumed ?? { path, top: 0, atEnd: true });
    if (!sheet) return;

    let restoring = false;
    let stopRestore = () => {};
    // Only a move to another page starts at the top: a page changing its own query (a tab, a folder) stays put.
    const arrived = shownPathname.current !== location.pathname;
    shownPathname.current = location.pathname;
    if (resumed && resumed.top > 0) {
      restoring = true;
      stopRestore = restoreScroll(sheet, resumed.top, () => {
        restoring = false;
      });
    } else if (arrived && placeTarget(path)?.kind !== "job") {
      sheet.scrollTop = 0;
    }

    let pending: Place | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      if (pending) writePlace(personId, spaceId, pending);
      pending = null;
    };
    const onScroll = () => {
      // The page is still loading toward the remembered spot: its moves are not the person's.
      if (restoring) return;
      const distance = sheet.scrollHeight - sheet.scrollTop - sheet.clientHeight;
      pending = { path, top: Math.round(sheet.scrollTop), atEnd: distance < AT_END_PX };
      clearTimeout(timer);
      timer = setTimeout(flush, WRITE_DEBOUNCE_MS);
    };
    sheet.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", flush);
    return () => {
      stopRestore();
      sheet.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [personId, spaceId, path, fresh, location.pathname]);

  return <span ref={anchor} hidden />;
}
