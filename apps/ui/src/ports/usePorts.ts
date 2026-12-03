import { useQueryClient } from "@tanstack/react-query";
import { portTools, spaceRuntimeEvent, type Topic } from "@turnpanel/api";
import { useMemo, useSyncExternalStore } from "react";
import { useApi, useStreamTopic, useTool } from "../api/hooks";
import { desktopForwards, deviceId, type LocalForward } from "./desktop-forwards";

const NONE: readonly LocalForward[] = [];
const noSubscribe = () => () => {};

/**
 * The space's listening ports and the person's forwards (`ports.list`), kept live: read again when the space's
 * agent reports a change in what listens, and when the person's forwards change anywhere (`space:<id>:ports`).
 */
export function usePortsList(spaceId: string, enabled = true) {
  const client = useQueryClient();
  const list = useTool("ports.list", {}, { space: spaceId, enabled });
  const runtimeTopic = useMemo<Topic | null>(
    () => (enabled ? `space:${spaceId}:runtime` : null),
    [spaceId, enabled],
  );
  const portsTopic = useMemo<Topic | null>(
    () => (enabled ? `space:${spaceId}:ports` : null),
    [spaceId, enabled],
  );
  const refetch = () => void client.invalidateQueries({ queryKey: ["tool", "ports.list", spaceId] });
  useStreamTopic(runtimeTopic, undefined, (event) => {
    const parsed = spaceRuntimeEvent.safeParse(event);
    // A new listener, or the space stopping (its ports went with it).
    if (parsed.success && (parsed.data.ports || parsed.data.status !== "running")) refetch();
  });
  useStreamTopic(portsTopic, undefined, (event) => {
    if (portTools.portsChangedEvent.safeParse(event).success) refetch();
  });
  return list;
}

/** What this app listens on now, live; empty in a browser. */
export function useLocalForwards(): readonly LocalForward[] {
  const fw = desktopForwards();
  return useSyncExternalStore(fw?.subscribe ?? noSubscribe, fw?.list ?? (() => NONE));
}

/** The pieces the forwarding actions need, or null in a browser. */
export function useForwardingContext() {
  const api = useApi();
  const fw = desktopForwards();
  return useMemo(() => (fw ? { api, fw, device: deviceId() } : null), [api, fw]);
}
