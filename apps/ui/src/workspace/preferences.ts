import { useQueryClient } from "@tanstack/react-query";
import { preferencesTools } from "@turnpanel/api";
import { useCallback } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { toast } from "../design/toast";

type Preferences = preferencesTools.PersonPreferences;

const KEY = toolKey("preferences.get", null, {});

/**
 * The person's own display preferences (`preferences.get`), kept on the server so every device they sign in on
 * shows the same, and a setter that updates the screen first, then saves. Until they load, and when they can't
 * be read, every preference is at its default.
 */
export function usePreferences(): {
  preferences: Preferences;
  setPreferences: (change: Partial<Preferences>) => void;
  loaded: boolean;
} {
  const client = useQueryClient();
  const query = useTool("preferences.get", {}, { staleTime: 60_000 });
  const save = useToolMutation("preferences.set", {
    onSuccess: (saved) => client.setQueryData(KEY, saved),
    onError: (error) => {
      void client.invalidateQueries({ queryKey: KEY });
      toast({ title: "Couldn't save your preference", body: error.message, tone: "error" });
    },
  });
  const setPreferences = useCallback(
    (change: Partial<Preferences>) => {
      client.setQueryData<Preferences>(KEY, (old) => ({
        ...preferencesTools.DEFAULT_PREFERENCES,
        ...old,
        ...change,
      }));
      save.mutate(change);
    },
    [client, save],
  );
  return {
    preferences: { ...preferencesTools.DEFAULT_PREFERENCES, ...query.data },
    setPreferences,
    loaded: query.isSuccess,
  };
}
