import type { DirectorWaitingRequest, DirectorWorkItem } from "@turnpanel/api";
export const GROUPS = ["Needs attention", "In progress", "Done", "Stopped"] as const;

export function workGroup(item: Pick<DirectorWorkItem, "status" | "background">): (typeof GROUPS)[number] {
  switch (item.status) {
    case "waiting":
    case "paused_usage_limit":
    case "failed":
      return "Needs attention";
    case "running":
    case "starting":
    case "queued":
      return "In progress";
    case "idle":
      return item.background ? "In progress" : "Done";
    case "completed":
      return "Done";
    case "interrupted":
    case "superseded":
    case "stopped":
      return "Stopped";
  }
}

/** Whether a job is still at work: running, waiting on an answer, held by a usage limit or busy in the background. */
export const isActiveWork = (item: Pick<DirectorWorkItem, "status" | "background">): boolean =>
  workGroup(item) === "In progress" || item.status === "waiting" || item.status === "paused_usage_limit";

/** What a waiting job asks for, in a word or two. */
export function requestKindLabel(kind: DirectorWaitingRequest["kind"] | undefined, count: number): string {
  if (count > 1) return `${count} requests`;
  if (kind === "approval") return "Approval";
  if (kind === "question") return "Question";
  if (kind === "worker_need") return "Prerequisite";
  if (kind === "elicitation") return "Input";
  return "Waiting";
}
