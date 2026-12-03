import { useCallback, useEffect, useMemo } from "react";
import { personKey, usePersisted } from "../shell/persist";
import { normalizePins, type RecentFace, setPinned } from "./select";

/** Looked-at marks are capped so the stored map stays small; the oldest go first. */
const LOOKED_CAP = 200;
const FAR_FUTURE = "9999-12-31T00:00:00.000Z";

/**
 * The card's own memory, per person in this browser (v1 kept the face and space filter in localStorage
 * and pins in settings; v2 has no per-person settings tool, so all
 * of it is browser storage here).
 */
export function useRecentsState(personId: string) {
  const [face, setFace] = usePersisted<RecentFace>(personKey(personId, "recentsFace"), "recent");
  const [storedSpaces, setStoredSpaces] = usePersisted<string[]>(personKey(personId, "recentsSpaces"), []);
  const [pins, setPins] = usePersisted<string[]>(personKey(personId, "recentsPins"), []);
  const [since, setSince] = usePersisted<string | null>(personKey(personId, "recentsSince"), null);
  const [hideApps, setHideApps] = usePersisted<boolean>(personKey(personId, "recentsHideApps"), false);
  const [mine, setMine] = usePersisted<boolean>(personKey(personId, "recentsMine"), false);
  const [looked, setLooked] = usePersisted<Record<string, string>>(personKey(personId, "recentsLooked"), {});

  // A job that settled before this card first ran is not "new": only what finishes after this is unread.
  useEffect(() => {
    if (since === null) setSince(new Date().toISOString());
  }, [since, setSince]);

  const lastSeen = useCallback(
    // Until the first look is recorded nothing is unread, so a fresh card never flashes every job as new.
    (id: string) => looked[id] ?? since ?? FAR_FUTURE,
    [looked, since],
  );
  const markSeen = useCallback(
    (id: string, updatedAt: string) => {
      setLooked((prev) => {
        if ((prev[id] ?? "") >= updatedAt) return prev;
        const next = { ...prev, [id]: updatedAt };
        const keys = Object.keys(next);
        if (keys.length > LOOKED_CAP) {
          keys.sort((a, b) => (next[a] ?? "").localeCompare(next[b] ?? ""));
          for (const k of keys.slice(0, keys.length - LOOKED_CAP)) delete next[k];
        }
        return next;
      });
    },
    [setLooked],
  );

  const spaces = useMemo(
    () => (Array.isArray(storedSpaces) ? storedSpaces.filter((s) => typeof s === "string") : []),
    [storedSpaces],
  );
  const pinned = useMemo(() => normalizePins(pins), [pins]);

  return {
    face,
    toggleFace: () => setFace((f) => (f === "live" ? "recent" : "live")),
    /** Leave out the jobs apps started and every job under them (`isAppWork`). */
    hideApps: hideApps === true,
    setHideApps: (next: boolean) => setHideApps(next),
    /** Show only the jobs assigned to this person (`filterAssignedTo`). */
    mine: mine === true,
    setMine: (next: boolean) => setMine(next),
    storedSpaces: spaces,
    setStoredSpaces,
    pins: pinned,
    setJobPinned: (id: string, pinned: boolean) => setPins((p) => setPinned(p, id, pinned)),
    lastSeen,
    markSeen,
  };
}
