import { useQueryClient } from "@tanstack/react-query";
import { ApiError, type preferencesTools } from "@turnpanel/api";
import { useEffect, useMemo, useRef } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { frecency, usageKey } from "./filter";
import { historySnapshot, usePaletteSnapshot } from "./snapshot";

type SearchItem = preferencesTools.SearchItem;
const empty: readonly preferencesTools.SearchOpen[] = [];
const historyKey = toolKey("search.history.get", null, {});
const scope = { id: "search-history" };

export function useSearchHistory(person: string) {
  const history = useTool("search.history.get", {}, { refetchInterval: 30_000, retry: false });
  const denied = history.error instanceof ApiError && history.error.code === "forbidden";
  const snapshot = usePaletteSnapshot(person, "history", historySnapshot, history.data, denied);
  const items = snapshot?.items ?? empty;
  const counts = useMemo(() => frecency(items, Date.now()), [items]);
  return { items, counts };
}

export function useRecordSearchOpen() {
  const client = useQueryClient();
  const { mutate } = useToolMutation("search.history.record", {
    scope,
    onSuccess: () => client.invalidateQueries({ queryKey: historyKey }),
  });
  return mutate;
}

export function useClearSearchHistory() {
  const client = useQueryClient();
  return useToolMutation("search.history.clear", {
    scope,
    onSuccess: async () => {
      await client.cancelQueries({ queryKey: historyKey });
      client.setQueryData(historyKey, { items: [] });
      await client.invalidateQueries({ queryKey: historyKey });
    },
  });
}

export function routeSearchItem(pathname: string, search: string, spaceId?: string): SearchItem | undefined {
  const params = new URLSearchParams(search);
  const [, root, segment, page, id] = pathname.split("/");
  if (root === "settings" && segment) return { type: "settings", id: segment };
  if (root !== "spaces" || !spaceId || segment !== spaceId) return;
  if (page === "jobs" && id?.startsWith("job_")) return { type: "job", id, spaceId };
  if (page === "apps" && id) return { type: "app", id, spaceId };
  if (page === "settings" && id) return { type: "settings", id, spaceId };
  const file = page === "files" ? params.get("open") : null;
  if (file?.startsWith("/")) return { type: "file", id: file, spaceId };
  const skill = page === "skills" ? params.get("skill") : null;
  if (skill) return { type: "skill", id: skill, spaceId };
  const terminal = page === "terminal" ? params.get("session") : null;
  if (terminal) return { type: "terminal", id: terminal, spaceId };
}

export function useTrackSearchNavigation(
  current: SearchItem | undefined,
  spaceId: string | undefined,
  record: ReturnType<typeof useRecordSearchOpen>,
) {
  const previous = useRef<{ item?: string; spaceId?: string }>({});
  useEffect(() => {
    const item = current && usageKey(current);
    const items: SearchItem[] = [];
    if (spaceId && previous.current.spaceId !== spaceId) items.push({ type: "space", id: spaceId, spaceId });
    if (current && previous.current.item !== item) items.push(current);
    previous.current = { item, spaceId };
    if (items.length) record({ items });
  }, [current, spaceId, record]);
}
