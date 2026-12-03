import { useQueryClient } from "@tanstack/react-query";
import { spaceAutomationsEvent } from "@turnpanel/api";
import { useEffect } from "react";
import { toolKey, useStreamClient } from "../api/hooks";

/**
 * Keeps a space's automations current when a consent is decided somewhere else (a job's card, another person,
 * another tab): `space:<id>:automations` says so and the list is read again, so a pending request on this page
 * settles as soon as it is answered in the chat, and the other way round.
 */
export function useAutomationsLive(spaceId: string): void {
  const stream = useStreamClient();
  const client = useQueryClient();
  useEffect(() => {
    if (!stream) return;
    return stream.subscribe(`space:${spaceId}:automations`, undefined, (raw) => {
      if (spaceAutomationsEvent.safeParse(raw).success)
        void client.invalidateQueries({ queryKey: toolKey("automations.list", spaceId) });
    });
  }, [stream, client, spaceId]);
}
