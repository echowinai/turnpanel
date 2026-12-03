import { useCallback, useEffect, useState } from "react";

/** Reads are guarded: storage can be missing, full or blocked (private windows), and the page must still work. */
function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not remembered; nothing else depends on it.
  }
}

/** The key for something this person arranged in this browser (open panels, folded sections). */
export const personKey = (personId: string, name: string) => `turnpanel.ui.${personId}.${name}`;

/** State that survives reloads in this browser, per person. */
export function usePersisted<T>(key: string, fallback: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(key, fallback));
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        write(key, resolved);
        return resolved;
      });
    },
    [key],
  );
  return [value, set];
}

/**
 * The key for something this person arranged for one space in this browser (the right column's state). Outside
 * a space there is no such key and the plain `personKey` stands.
 */
export const spaceKey = (personId: string, name: string, spaceId: string | undefined) =>
  spaceId ? personKey(personId, `${name}.${spaceId}`) : personKey(personId, name);

/**
 * State remembered per space: `usePersistedForSpace(person, "recentsOpen", spaceId, true)`. Each space keeps its own
 * value and switching spaces re-reads it. A space that has none yet starts from the person's global value for that
 * name (what they had before it was kept per space, or what they last chose anywhere), and every change is also
 * written to the global key so that value stays the latest choice. Outside a space only the global key is used.
 */
export function usePersistedForSpace<T>(
  personId: string,
  name: string,
  spaceId: string | undefined,
  fallback: T,
): [T, (next: T | ((prev: T) => T)) => void] {
  const globalKey = personKey(personId, name);
  const key = spaceKey(personId, name, spaceId);
  const load = () => read<T>(key, read<T>(globalKey, fallback));
  const [state, setState] = useState(() => ({ key, value: load() }));
  let current = state;
  if (state.key !== key) {
    current = { key, value: load() };
    setState(current);
  }
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      setState((prev) => {
        const base = prev.key === key ? prev.value : read<T>(key, read<T>(globalKey, fallback));
        const resolved = typeof next === "function" ? (next as (p: T) => T)(base) : next;
        write(key, resolved);
        if (key !== globalKey) write(globalKey, resolved);
        return { key, value: resolved };
      });
    },
    [key, globalKey],
  );
  return [current.value, set];
}

/** Whether a media query matches now and as the window changes. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia?.(query).matches ?? false);
  const [lastQuery, setLastQuery] = useState(query);
  if (lastQuery !== query) {
    setLastQuery(query);
    setMatches(window.matchMedia?.(query).matches ?? false);
  }
  useMediaListener(query, setMatches);
  return matches;
}

function useMediaListener(query: string, set: (m: boolean) => void) {
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return;
    // Re-read layout media, not visualViewport.width: pinch zoom and the keyboard must not pick a phone layout.
    const onChange = () => set(window.matchMedia?.(query).matches ?? false);
    const folds = [
      "(horizontal-viewport-segments: 2)",
      "(vertical-viewport-segments: 2)",
      "(spanning: single-fold-vertical)",
      "(spanning: single-fold-horizontal)",
    ].map((feature) => window.matchMedia?.(feature));
    onChange();
    list.addEventListener("change", onChange);
    for (const fold of folds) fold?.addEventListener("change", onChange);
    window.addEventListener("resize", onChange);
    window.addEventListener("orientationchange", onChange);
    window.screen?.orientation?.addEventListener("change", onChange);
    window.visualViewport?.addEventListener("resize", onChange);
    return () => {
      list.removeEventListener("change", onChange);
      for (const fold of folds) fold?.removeEventListener("change", onChange);
      window.removeEventListener("resize", onChange);
      window.removeEventListener("orientationchange", onChange);
      window.screen?.orientation?.removeEventListener("change", onChange);
      window.visualViewport?.removeEventListener("resize", onChange);
    };
  }, [query, set]);
}
