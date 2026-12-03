import { appTools, job, preferencesTools } from "@turnpanel/api";
import { useEffect, useMemo } from "react";
import { z } from "zod";

const prefix = "turnpanel:palette:v1:";
const maxAge = 24 * 60 * 60 * 1000;

export const recentJobsSnapshot = job
  .pick({
    id: true,
    spaceId: true,
    title: true,
    status: true,
    ownerId: true,
    resumesAt: true,
    archivedAt: true,
  })
  .array()
  .max(200);
export type PaletteJob = z.infer<typeof recentJobsSnapshot>[number];

export const appsSnapshot = z.record(
  z.string(),
  appTools.appSummary.pick({ id: true, name: true, description: true, enabled: true, status: true }).array(),
);
export type PaletteApps = z.infer<typeof appsSnapshot>;
export const historySnapshot = preferencesTools.searchHistory;

export function clearPaletteSnapshots() {
  try {
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix)) localStorage.removeItem(key);
    }
  } catch {
    // The browser may have disabled storage.
  }
}

export function usePaletteSnapshot<T>(
  person: string,
  name: string,
  schema: z.ZodType<T>,
  fresh: T | undefined,
  denied: boolean,
): T | undefined {
  const key = `${prefix}${person}:${name}`;
  const snapshot = useMemo(() => {
    try {
      const saved = localStorage.getItem(key);
      if (!saved) return undefined;
      const { at, data } = JSON.parse(saved);
      if (typeof at !== "number" || Date.now() - at >= maxAge) return undefined;
      return schema.safeParse(data).data;
    } catch {
      return undefined;
    }
  }, [key, schema]);
  useEffect(() => {
    try {
      if (denied) localStorage.removeItem(key);
      else if (fresh !== undefined) {
        const parsed = schema.safeParse(fresh);
        if (parsed.success) localStorage.setItem(key, JSON.stringify({ at: Date.now(), data: parsed.data }));
      }
    } catch {
      // The live query still works if storage is unavailable or full.
    }
  }, [denied, fresh, key, schema]);
  return denied ? undefined : (fresh ?? snapshot);
}
