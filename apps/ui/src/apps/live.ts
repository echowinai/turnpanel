import { useQueryClient } from "@tanstack/react-query";
import { type SpaceAppsEvent, spaceAppsEvent } from "@turnpanel/api";
import { useCallback, useEffect, useMemo } from "react";
import { toolKey, useStreamClient } from "../api/hooks";

/**
 * Keeps a space's app list current: an app installed, rebuilt or removed (by a job, another person or another tab)
 * says so on `space:<id>:apps` (`app.changed`), and the list is read again, so the sidebar shows it at once.
 */
export function useAppsLive(spaceId: string): void {
  const ids = useMemo(() => [spaceId], [spaceId]);
  useAppListsLive(ids);
}

export function useAppListsLive(spaceIds: readonly string[]): void {
  const stream = useStreamClient();
  const client = useQueryClient();
  useEffect(() => {
    if (!stream) return;
    const unsub = spaceIds.map((spaceId) =>
      stream.subscribe(`space:${spaceId}:apps`, undefined, (raw) => {
        const parsed = spaceAppsEvent.safeParse(raw);
        if (parsed.success && parsed.data.topic === "app.changed")
          void client.invalidateQueries({ queryKey: toolKey("apps.list", spaceId) });
      }),
    );
    return () => {
      for (const stop of unsub) stop();
    };
  }, [stream, client, spaceIds]);
}

/** The `subscribe` an `AppFrame` takes: the space's app events (`space:<id>:apps`), parsed. */
export function useAppsSubscribe(): (
  spaceId: string,
  listener: (event: SpaceAppsEvent) => void,
) => () => void {
  const stream = useStreamClient();
  return useCallback(
    (spaceId, listener) => {
      if (!stream) return () => {};
      return stream.subscribe(`space:${spaceId}:apps`, undefined, (raw) => {
        const parsed = spaceAppsEvent.safeParse(raw);
        if (parsed.success) listener(parsed.data);
      });
    },
    [stream],
  );
}
