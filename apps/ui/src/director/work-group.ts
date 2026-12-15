import type { DirectorWorkItem } from "@turnpanel/api";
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
