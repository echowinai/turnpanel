/**
 * The widgets' last readings, kept in this browser per person, so the column shows them the moment it draws (after
 * a reload, a space switch, or the app coming back) instead of empty cards until the next poll or stream event.
 * Each is replaced by the live value as soon as one arrives. Memory is read first so a remount never parses again.
 */
import { useEffect } from "react";
import { useSession } from "../auth/session";
import { personKey } from "../shell/persist";

/** A reading older than this (a day) isn't shown: it says too little about now. */
export const WIDGET_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface Kept {
  data: unknown;
  at: number;
}

const memory = new Map<string, Kept>();

const storageKey = (personId: string, name: string) => personKey(personId, `widgets.${name}`);

export function readWidgetCache<T>(
  personId: string,
  name: string,
  now = Date.now(),
  maxAgeMs = WIDGET_CACHE_MAX_AGE_MS,
): T | undefined {
  const key = storageKey(personId, name);
  let kept = memory.get(key);
  if (!kept) {
    try {
      const raw = window.localStorage.getItem(key);
      const parsed = raw === null ? null : (JSON.parse(raw) as Partial<Kept> | null);
      if (parsed && typeof parsed.at === "number" && "data" in parsed)
        kept = { data: parsed.data, at: parsed.at };
    } catch {
      // Storage missing, blocked or damaged: there is just nothing to show early.
    }
    if (kept) memory.set(key, kept);
  }
  if (!kept || now - kept.at > maxAgeMs) return undefined;
  return kept.data as T;
}

export function writeWidgetCache(personId: string, name: string, data: unknown, now = Date.now()): void {
  const key = storageKey(personId, name);
  const kept = { data, at: now };
  memory.set(key, kept);
  try {
    window.localStorage.setItem(key, JSON.stringify(kept));
  } catch {
    // Not remembered past this page; memory still has it.
  }
}

/** Forget every kept reading in memory (sign-out, which also clears the stored copies, and tests). */
export function clearWidgetCacheMemory(): void {
  memory.clear();
}

/**
 * `live` when there is one, else the last one kept under `name` for the signed-in person. Each new live value is
 * kept. `name` null keeps and shows nothing (no space yet). `maxAgeMs` lets a widget show older readings.
 */
export function useRemembered<T>(
  name: string | null,
  live: T | undefined,
  maxAgeMs = WIDGET_CACHE_MAX_AGE_MS,
): T | undefined {
  const personId = useSession().data?.id;
  useEffect(() => {
    if (personId && name && live !== undefined) writeWidgetCache(personId, name, live);
  }, [personId, name, live]);
  if (live !== undefined || !personId || !name) return live;
  return readWidgetCache<T>(personId, name, Date.now(), maxAgeMs);
}
