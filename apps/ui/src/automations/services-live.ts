import { useQueryClient } from "@tanstack/react-query";
import { type serviceTools, spaceServicesEvent } from "@turnpanel/api";
import { useEffect, useRef } from "react";
import { toolKey, useStreamClient } from "../api/hooks";

/**
 * Keeps a space's services current (`space:<id>:services`): a change reads the list and that service again, and
 * `onLines` gets the lines a service printed, for a live log view.
 */
export function useServicesLive(
  spaceId: string,
  onLines?: (serviceId: string, lines: serviceTools.ServiceLogLine[]) => void,
): void {
  const stream = useStreamClient();
  const client = useQueryClient();
  const linesRef = useRef(onLines);
  linesRef.current = onLines;
  useEffect(() => {
    if (!stream) return;
    return stream.subscribe(`space:${spaceId}:services`, undefined, (raw) => {
      const event = spaceServicesEvent.safeParse(raw);
      if (!event.success) return;
      if (event.data.type === "service.log") {
        linesRef.current?.(event.data.serviceId, event.data.lines);
        return;
      }
      void client.invalidateQueries({ queryKey: toolKey("services.list", spaceId) });
      void client.invalidateQueries({ queryKey: toolKey("services.get", spaceId) });
    });
  }, [stream, client, spaceId]);
}
