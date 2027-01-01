import { type UseMutationResult, useQueryClient } from "@tanstack/react-query";
import type { ApiError, DirectorStatus } from "@turnpanel/api";
import { useEffect } from "react";
import { CROSS_SPACE_REFRESH_MS, toolKey, useStream, useTool, useToolMutation } from "../api/hooks";
import type { ToolInput, ToolName } from "../api/tools";

const CANVAS = ["canvas.get"];
/** Each of these asks every space, so they refresh at most once per `CROSS_SPACE_REFRESH_MS`. */
const CROSS_SPACE = ["director.overview", "jobs.recent"];
const OVERVIEW = [...CANVAS, ...CROSS_SPACE];
const ALL = [...OVERVIEW, "director.get", "director.work", "outcomes.list", "outcomes.get"];

/**
 * One subscription in the signed-in shell serves the rail, palette, page and settings.
 * A delegated job can change several times in a burst. Refresh once per window, retaining
 * the widest scope, and queue changes during a fetch instead of cancelling it repeatedly.
 */
export function useDirectorLive(personId: string) {
  const client = useQueryClient();
  const stream = useStream();
  useEffect(() => {
    if (!stream) return;
    let pending: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    let crossSpaceAt = 0;
    let crossSpaceTimer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      if (!pending.length || refreshing || timer !== undefined || document.hidden) return;
      timer = setTimeout(async () => {
        timer = undefined;
        if (document.hidden) return;
        const wait = crossSpaceAt - Date.now();
        const crossSpace = pending.length >= OVERVIEW.length;
        const tools = wait > 0 ? pending.filter((name) => !CROSS_SPACE.includes(name)) : pending;
        pending = [];
        if (crossSpace && wait > 0) {
          crossSpaceTimer ??= setTimeout(() => {
            crossSpaceTimer = undefined;
            if (OVERVIEW.length > pending.length) pending = OVERVIEW;
            schedule();
          }, wait);
        }
        refreshing = true;
        try {
          await client.invalidateQueries({
            predicate: ({ queryKey: [key, name] }) =>
              key === "tool" && typeof name === "string" && tools.includes(name),
          });
        } finally {
          refreshing = false;
          if (crossSpace && wait <= 0) crossSpaceAt = Date.now() + CROSS_SPACE_REFRESH_MS;
          schedule();
        }
      }, 150);
    }
    const unsubscribe = stream.subscribe(`director:${personId}`, undefined, (raw) => {
      const scope = (raw as { scope?: string } | null)?.scope;
      const tools = scope === "canvas" ? CANVAS : scope === "overview" ? OVERVIEW : ALL;
      if (tools.length > pending.length) pending = tools;
      schedule();
    });
    // This topic doesn't resume (api.md section 4): read again what changed while the stream was down, so no job
    // keeps a state it has left and one that started meanwhile shows.
    let wasDown = false;
    const stopStatus = stream.onStatusChange((status) => {
      if (status === "reconnecting") wasDown = true;
      else if (status === "open" && wasDown) {
        wasDown = false;
        pending = ALL;
        schedule();
      }
    });
    document.addEventListener("visibilitychange", schedule);
    return () => {
      unsubscribe();
      stopStatus();
      document.removeEventListener("visibilitychange", schedule);
      clearTimeout(timer);
      clearTimeout(crossSpaceTimer);
      pending = [];
    };
  }, [client, stream, personId]);
}

/** The status shared by every Director view. Polling is the fallback (director.md section 10). */
export function useDirector(enabled = true) {
  return useTool("director.get", {}, { staleTime: 15_000, refetchInterval: 30_000, retry: false, enabled });
}

type DirectorTool =
  | "director.prepare"
  | "director.setup.restart"
  | "director.enable"
  | "director.disable"
  | "director.pause"
  | "director.resume"
  | "director.reset"
  | "director.settings.set";

/** A Director tool that answers the new status: it replaces `director.get`'s answer, so every view follows. */
export function useDirectorAction<N extends DirectorTool & ToolName>(
  name: N,
): UseMutationResult<DirectorStatus, ApiError, ToolInput<N>> {
  const client = useQueryClient();
  return useToolMutation(name, {
    onSuccess: (status) => client.setQueryData<DirectorStatus>(toolKey("director.get", null, {}), status),
  });
}

/** The state in words, for the page's chip. `over budget` is a paused Director whose cap was reached. */
export function directorStateWords(status: Pick<DirectorStatus, "state" | "pausedReason">): string {
  if (status.state === "paused") return status.pausedReason === "budget" ? "Over budget" : "Paused";
  if (status.state === "starting") return "Starting";
  if (status.state === "running") return "Running";
  if (status.state === "idle") return "Idle";
  return "Off";
}

/** Why a paused Director is paused, and what to change, in one sentence. */
export function pausedWords(reason: DirectorStatus["pausedReason"]): string {
  switch (reason) {
    case "budget":
      return "Director reached this month's budget. Raise the budget in settings, or resume to carry on.";
    case "lost_access":
      return "Director is paused because you no longer have access to it. Ask an owner to make you an admin.";
    case "organization":
      return "Director is turned off for this organization. An owner can turn it back on.";
    default:
      return "You paused Director. It does nothing until you resume it.";
  }
}

export const UNAVAILABLE_WORDS: Record<string, string> = {
  not_admin: "Director is for organization admins.",
  host_closed: "Director needs this computer, which is closed to it.",
  organization_off: "Director is turned off for this organization.",
};
