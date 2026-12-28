import type { DirectorStatus, DirectorWorkItem, directorTools } from "@turnpanel/api";
import { useTool } from "../api/hooks";
import { workGroup } from "./work-group";

export type OverviewSpace = directorTools.OverviewSpace;
export type OverviewKind = directorTools.OverviewKind;
export type OverviewResource = OverviewSpace["resources"][number];

export const OVERVIEW_KINDS: readonly OverviewKind[] = ["services", "automations", "jobs", "apps", "skills"];

export const OVERVIEW_LABELS: Record<OverviewKind, string> = {
  jobs: "Jobs",
  services: "Services",
  apps: "Apps",
  automations: "Automations",
  skills: "Skills",
};

export const OVERVIEW_ROUTES: Record<OverviewKind, string> = {
  jobs: "jobs",
  services: "automations?view=services",
  apps: "apps",
  automations: "automations",
  skills: "skills",
};

export const ATTENTION_STATUSES = new Set([
  "failed",
  "invalid",
  "unhealthy",
  "interrupted",
  "paused_usage_limit",
  "needs_consent",
  "waiting",
  "unreviewed",
]);

export const ERROR_STATUSES = new Set(["failed", "invalid", "unhealthy", "interrupted", "offline"]);

export const LIVE_STATUSES = new Set(["running", "starting", "installed", "active", "healthy"]);

export function resourcePath(spaceId: string, resource: Pick<OverviewResource, "kind" | "id">): string {
  const id = encodeURIComponent(resource.id);
  const tail =
    resource.kind === "skills"
      ? `skills?skill=${id}`
      : resource.kind === "services"
        ? `automations/services/${id}`
        : `${OVERVIEW_ROUTES[resource.kind]}/${id}`;
  return `/spaces/${spaceId}/${tail}`;
}

export function kindRoute(spaceId: string, kind: OverviewKind): string {
  return `/spaces/${spaceId}/${kind === "jobs" ? "jobs/all" : OVERVIEW_ROUTES[kind]}`;
}

export function humanizeStatus(status: string): string {
  const words = status.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What the floating Inspector inside Director can open without leaving `/director`. */
export type InspectTarget =
  | {
      kind: "space";
      spaceId: string;
      spaceName: string;
      focusKind?: OverviewKind | undefined;
    }
  | {
      kind: "job";
      spaceId: string;
      spaceName?: string | undefined;
      jobId: string;
      title?: string | undefined;
    }
  | {
      kind: "service";
      spaceId: string;
      spaceName?: string | undefined;
      serviceId: string;
      name?: string | undefined;
    }
  | {
      kind: "automation";
      spaceId: string;
      spaceName?: string | undefined;
      automationId: string;
      name?: string | undefined;
    }
  | {
      kind: "outcome";
      outcomeId: string;
      title?: string | undefined;
    };

/** Active and historical Director outcome goals, kept current by `director:<personId>`. */
export function useDirectorOutcomes(enabled = true) {
  return useTool(
    "outcomes.list",
    { includeArchived: false },
    { staleTime: 10_000, refetchInterval: 30_000, retry: false, enabled },
  );
}

/** Director's persistent generative UI Canvas + live `$live.*` bindings, kept current by `director:<personId>`. */
export function useDirectorCanvas(enabled = true) {
  return useTool(
    "canvas.get",
    { includeLive: true, includeBindings: false },
    { staleTime: 10_000, refetchInterval: 30_000, retry: false, enabled },
  );
}

/** The jobs Director started and hasn't archived (director.md section 11), kept current by `director:<personId>`. */
export function useDirectorWork(enabled = true) {
  return useTool("director.work", {}, { staleTime: 10_000, refetchInterval: 30_000, retry: false, enabled });
}

/** Cross-space resource overview across all visible active spaces (director.md section 10). */
export function useDirectorOverview(enabled = true) {
  return useTool(
    "director.overview",
    { limit: 100 },
    { staleTime: 30_000, refetchInterval: 60_000, retry: false, enabled },
  );
}

/** How many of Director's jobs wait on an answer. */
export const waitingCount = (items: readonly DirectorWorkItem[]) =>
  items.filter((i) => i.waiting.length > 0).length;

/** How many delegated jobs are currently active (in progress or waiting). */
export const activeWorkCount = (items: readonly DirectorWorkItem[]) =>
  items.filter((i) => {
    const g = workGroup(i);
    return g === "In progress" || g === "Needs attention";
  }).length;

export interface SystemIssue {
  spaceId: string;
  spaceName: string;
  resource: OverviewResource;
}

/** Extract resources needing attention across all spaces, deduplicated against waiting delegated jobs. */
export function collectSystemIssues(
  spaces: readonly OverviewSpace[],
  delegatedJobIds: ReadonlySet<string>,
): SystemIssue[] {
  const out: SystemIssue[] = [];
  for (const space of spaces) {
    for (const resource of space.resources) {
      if (!ATTENTION_STATUSES.has(resource.status)) continue;
      if (resource.kind === "jobs" && delegatedJobIds.has(resource.id)) continue;
      out.push({ spaceId: space.id, spaceName: space.name, resource });
    }
  }
  return out;
}

/** Aggregate pulse numbers for the Overview strip and navigation badges. */
export function computeDirectorPulse(
  status: DirectorStatus | undefined,
  workItems: readonly DirectorWorkItem[],
  overviewSpaces: readonly OverviewSpace[],
) {
  const waitingJobs = workItems.filter((item) => workGroup(item) === "Needs attention");
  const activeJobs = workItems.filter((item) => workGroup(item) === "In progress");
  const delegatedIds = new Set(workItems.map((i) => i.jobId));
  const serviceReviews = status?.serviceReviews ?? [];
  const reviewServiceIds = new Set(serviceReviews.map((r) => `${r.spaceId}:${r.serviceId}`));

  const systemIssues = collectSystemIssues(overviewSpaces, delegatedIds).filter(
    (issue) =>
      !(issue.resource.kind === "services" && reviewServiceIds.has(`${issue.spaceId}:${issue.resource.id}`)),
  );

  let servicesRunning = 0;
  let servicesTotal = 0;
  let servicesUnhealthy = 0;
  let automationsTotal = 0;
  let automationsFailing = 0;
  let appsTotal = 0;
  let spacesOffline = 0;

  for (const space of overviewSpaces) {
    if (space.status === "offline" || space.status === "error") spacesOffline++;
    for (const r of space.resources) {
      if (r.kind === "services") {
        servicesTotal++;
        if (LIVE_STATUSES.has(r.status)) servicesRunning++;
        if (ATTENTION_STATUSES.has(r.status)) servicesUnhealthy++;
      } else if (r.kind === "automations") {
        automationsTotal++;
        if (ATTENTION_STATUSES.has(r.status)) automationsFailing++;
      } else if (r.kind === "apps") {
        appsTotal++;
      }
    }
  }

  const totalNeedsYou =
    Math.max(status?.attention ?? 0, serviceReviews.length) + waitingJobs.length + systemIssues.length;

  return {
    totalNeedsYou,
    waitingJobs,
    activeJobs,
    serviceReviews,
    systemIssues,
    servicesRunning,
    servicesTotal,
    servicesUnhealthy,
    automationsTotal,
    automationsFailing,
    appsTotal,
    spacesTotal: overviewSpaces.length,
    spacesOffline,
  };
}
