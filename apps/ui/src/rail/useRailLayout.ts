import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { toast } from "../design/toast";
import type { RailLayout } from "./layout";

const EMPTY: RailLayout = { order: [], more: [] };

/** The person's saved rail layout (`rail.layout.get`) and a setter that updates the screen first, then saves. */
export function useRailLayout(): { layout: RailLayout; setLayout: (next: RailLayout) => void } {
  const client = useQueryClient();
  const query = useTool("rail.layout.get", {}, { staleTime: 60_000 });
  const key = toolKey("rail.layout.get", null, {});
  const save = useToolMutation("rail.layout.set", {
    onSuccess: (saved) => client.setQueryData(key, saved),
    onError: (error) => {
      void client.invalidateQueries({ queryKey: key });
      toast({ title: "Couldn't save the rail", body: error.message, tone: "error" });
    },
  });
  const setLayout = useCallback(
    (next: RailLayout) => {
      client.setQueryData(key, next);
      save.mutate(next);
    },
    [client, key, save],
  );
  return { layout: query.data ?? EMPTY, setLayout };
}
