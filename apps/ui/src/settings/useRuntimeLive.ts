import { type SpaceRuntimeEvent, spaceRuntimeEvent } from "@turnpanel/api";
import { useState } from "react";
import { useStreamTopic } from "../api/hooks";

type Live = Partial<Pick<SpaceRuntimeEvent, "status" | "metrics" | "ports">>;

/**
 * The latest VM status, metrics and listening ports from `space:<id>:runtime` (api.md §4). Empty until the first
 * event. `enabled` false subscribes to nothing (a space without a VM).
 */
export function useRuntimeLive(spaceId: string, enabled = true): Live {
  const [live, setLive] = useState<Live & { spaceId?: string }>({});
  useStreamTopic(enabled ? `space:${spaceId}:runtime` : null, undefined, (raw) => {
    const parsed = spaceRuntimeEvent.safeParse(raw);
    if (!parsed.success) return;
    setLive((prev) => {
      const same = prev.spaceId === spaceId;
      return {
        spaceId,
        status: parsed.data.status,
        metrics:
          parsed.data.status === "running"
            ? (parsed.data.metrics ?? (same ? prev.metrics : undefined))
            : undefined,
        ports:
          parsed.data.status === "running"
            ? (parsed.data.ports ?? (same ? prev.ports : undefined))
            : undefined,
      };
    });
  });
  // Another space's readings never show under this one.
  return live.spaceId === spaceId ? live : {};
}
