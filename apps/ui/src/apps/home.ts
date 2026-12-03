import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { toast } from "../design/toast";

type AppRow = ToolOutput<"apps.list">["items"][number];

/**
 * The address that opens a space (apps.md section 3a, "Home app"). The space's index decides where it lands: the
 * person's Home app when they chose one that still works, the new job page otherwise.
 */
export const spaceOpenPath = (spaceId: string) => `/spaces/${spaceId}`;

/**
 * The address a double click on a space's rail tile opens: the space's Home app straight away, skipping where the
 * person left off, and the same as `spaceOpenPath` when there is no Home app (ticket #52).
 */
export const spaceHomePath = (spaceId: string) => `/spaces/${spaceId}?home`;

/** Whether a space index address asks for the Home app first (`spaceHomePath`). */
export const opensHomeApp = (search: string) => new URLSearchParams(search).has("home");

/** Navigation state a Home app is opened with, so the page can fall back when the app doesn't open. */
export interface HomeAppState {
  homeApp: true;
}

export const isHomeAppState = (state: unknown): state is HomeAppState =>
  typeof state === "object" && state !== null && (state as Partial<HomeAppState>).homeApp === true;

/** The Home app to open, or null when there is none or it can't load (uninstalled, turned off, broken). */
export function usableHomeApp(appId: string | null | undefined, apps: readonly AppRow[]): string | null {
  if (!appId) return null;
  const app = apps.find((a) => a.id === appId);
  return app && app.status === "installed" && app.enabled && !app.problem ? app.id : null;
}

/**
 * The person's Home app in a space (`apps.home`), kept by the server so it follows them to every device, and a
 * setter that moves the marker at once and settles on the server's answer.
 */
export function useHomeApp(spaceId: string): {
  homeAppId: string | null;
  isHome: (appId: string) => boolean;
  setHome: (appId: string | null) => void;
} {
  const client = useQueryClient();
  const key = useMemo(() => toolKey("apps.home", spaceId, {}), [spaceId]);
  const query = useTool("apps.home", {}, { space: spaceId });
  const save = useToolMutation("apps.setHome", {
    space: spaceId,
    onSuccess: (saved) => client.setQueryData(key, saved),
    onError: (error, input) => {
      void client.invalidateQueries({ queryKey: key });
      toast({
        title: input.appId ? "Couldn't set the Home app" : "Couldn't remove the Home app",
        body: error.message,
        tone: "error",
      });
    },
  });
  const homeAppId = query.data?.appId ?? null;
  const { mutate } = save;
  const setHome = useCallback(
    (appId: string | null) => {
      client.setQueryData<{ appId: string | null }>(key, { appId });
      mutate({ appId });
    },
    [client, key, mutate],
  );
  const isHome = useCallback((appId: string) => homeAppId === appId, [homeAppId]);
  return { homeAppId, isHome, setHome };
}
