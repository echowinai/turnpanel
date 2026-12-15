import { type UseMutationResult, useQueryClient } from "@tanstack/react-query";
import type { ApiError, DirectorStatus } from "@turnpanel/api";
import { toolKey, useStreamTopic, useTool, useToolMutation } from "../api/hooks";
import type { ToolInput, ToolName } from "../api/tools";
import { useSession } from "../auth/session";

/**
 * `director.get` (director.md section 10): whether this person has a Director here, and its state. The person's
 * `director:<personId>` topic says when it changed, so every view follows at once; the poll is the fallback.
 */
export function useDirector(enabled = true) {
  const client = useQueryClient();
  const me = useSession().data?.id;
  useStreamTopic(enabled && me ? `director:${me}` : null, undefined, (raw) => {
    const scope = (raw as { scope?: string } | null)?.scope;
    if (scope === "canvas") {
      void client.invalidateQueries({ queryKey: ["tool", "canvas.get"] });
      return;
    }
    if (scope === "overview") {
      void client.invalidateQueries({ queryKey: ["tool", "director.overview"] });
      void client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] });
      void client.invalidateQueries({ queryKey: ["tool", "canvas.get"] });
      return;
    }
    void client.invalidateQueries({ queryKey: toolKey("director.get", null, {}) });
    // Director's work list, outcomes, canvas, systems overview, and all-spaces jobs follow the same live topic.
    void client.invalidateQueries({ queryKey: ["tool", "director.work"] });
    void client.invalidateQueries({ queryKey: ["tool", "outcomes.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "outcomes.get"] });
    void client.invalidateQueries({ queryKey: ["tool", "canvas.get"] });
    void client.invalidateQueries({ queryKey: ["tool", "director.overview"] });
    void client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] });
  });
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
