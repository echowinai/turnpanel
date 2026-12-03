import { useQueryClient } from "@tanstack/react-query";
import { type Space, spaceJobsEvent } from "@turnpanel/api";
import { useEffect, useMemo } from "react";
import { invalidateJobSearch, useStreamClient } from "../api/hooks";

export function usePaletteLive(spaces: readonly Space[], selected: string | undefined) {
  const client = useQueryClient();
  const stream = useStreamClient();
  const spacesKey = JSON.stringify(spaces.map(({ id }) => id).sort());
  const ids = useMemo(() => JSON.parse(spacesKey) as string[], [spacesKey]);
  useEffect(() => {
    // SpaceLayout already keeps the selected space's job queries live.
    const unsubs = ids
      .filter((id) => id !== selected)
      .map((id) =>
        stream?.subscribe(`space:${id}:jobs`, undefined, (event) => {
          const parsed = spaceJobsEvent.safeParse(event);
          if (!parsed.success || parsed.data.type === "terminals.changed") return;
          invalidateJobSearch(client);
        }),
      );
    return () => {
      for (const unsub of unsubs) unsub?.();
    };
  }, [client, ids, selected, stream]);
}
