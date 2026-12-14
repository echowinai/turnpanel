import type { DirectorStatus, DirectorWorkItem, Space } from "@turnpanel/api";
import { splitTitleEmoji } from "../design/title-emoji";
import {
  ATTENTION_STATUSES,
  ERROR_STATUSES,
  LIVE_STATUSES,
  type OverviewKind,
  type OverviewResource,
  type OverviewSpace,
} from "./useDirectorData";
import { workGroup } from "./work-group";

export type TopologySignal = "error" | "attention" | "active" | "idle";
export type TopologyFilter = "all" | "active" | "issues";
export type ContainedKind = "job" | "service" | "automation" | "app";

export interface ContainedAsset {
  key: string;
  spaceId: string;
  spaceName: string;
  kind: ContainedKind;
  id: string;
  label: string;
  status: string;
  detail?: string | undefined;
  iconUrl?: string | null | undefined;
  signal: TopologySignal;
  priority: number;
}

export interface SkillBadge {
  id: string;
  name: string;
  status: string;
  unreviewed: boolean;
}

export interface SpaceRoomNode {
  id: string;
  name: string;
  emoji: string | null;
  status: string;
  signal: TopologySignal;
  info: Space | undefined;
  /** Grouped internal resources rendered inside the Space card and Inspector. */
  jobs: ContainedAsset[];
  services: ContainedAsset[];
  apps: ContainedAsset[];
  automations: ContainedAsset[];
  /** Only broken/unreviewed skills are surfaced in the non-nominal tray (healthy skills roll up into the count). */
  brokenSkills: SkillBadge[];
  /** Flat sorted list of active/notable items for search, quick summary and telemetry. */
  satellites: ContainedAsset[];
  runningJobs: number;
  waitingJobs: number;
  failingJobs: number;
  /** Total unarchived jobs in this space (delegated + regular space jobs, deduplicated). */
  openJobsCount: number;
  runningServices: number;
  totalServices: number;
  nonNominalServices: number;
  totalAutomations: number;
  failingAutomations: number;
  failingCount: number;
  /** Total non-nominal items across jobs, services, automations, apps and skills. */
  nonNominalCount: number;
  appsCount: number;
  brokenApps: number;
  skillsCount: number;
  unavailable: OverviewKind[];
  more: OverviewKind[];
}

export interface OperationsSummary {
  spacesTotal: number;
  spacesActive: number;
  spacesWithIssues: number;
  openJobsTotal: number;
  runningJobs: number;
  waitingJobs: number;
  servicesRunning: number;
  servicesTotal: number;
  servicesUnhealthy: number;
  automationsTotal: number;
  automationsActive: number;
  automationsFailing: number;
  appsTotal: number;
  skillsTotal: number;
  nonNominalTotal: number;
}

export interface CampusSceneData {
  nodes: SpaceRoomNode[];
  summary: OperationsSummary;
}

const IMAGE_ICON_RE = /^(https?:\/\/|data:image\/|\/)/;

/** Extract a Space's display emoji icon (matching SpaceTile), or null for image URLs / no icon. */
export function spaceEmoji(space: Space | undefined): string | null {
  if (!space) return null;
  const icon = space.icon?.trim() ?? "";
  if (icon) return IMAGE_ICON_RE.test(icon) ? null : icon;
  return space.kind === "super" ? "🖥️" : null;
}

/** Combine a Space's optional emoji icon and display name without duplicating a leading emoji. */
export function formatSpaceTitle(name: string, emoji: string | null | undefined): string {
  const trimmedName = name.trim();
  const trimmedEmoji = emoji?.trim();
  if (!trimmedEmoji) return trimmedName;
  if (trimmedName.startsWith(trimmedEmoji)) return trimmedName;
  return `${trimmedEmoji} ${trimmedName}`;
}

/**
 * Shorten raw job waiting prompts or last messages into a calm single-line summary.
 * Strips raw command/code payloads (e.g. `Run a command. command: "python3 ..."`) so cards
 * never show a wall of code or prose; the full text stays in the Inspector.
 */
export function compactJobPreview(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  // Clean raw MCP tool call strings (e.g. `Run a command. command: mcp.turnpanel.terminal_start`)
  const mcpMatch = collapsed.match(
    /^([^.!?]{3,60}[.!?])\s+command:\s*(?:mcp\.[a-z0-9_.-]+\.)?([a-z0-9_.-]+)$/i,
  );
  if (mcpMatch?.[1] && mcpMatch[2]) {
    const toolLabel = mcpMatch[2].replaceAll("_", " ");
    return `${mcpMatch[1].replace(/\.$/, "")} · ${toolLabel}`;
  }
  const payloadMatch = collapsed.match(
    /^([^.!?]{3,80}[.!?])\s+(?:command|args|arguments|input|payload|script|code|content)\s*:/i,
  );
  const clean = payloadMatch?.[1]?.trim() ?? collapsed;
  if (clean.length <= 84) return clean;
  return `${clean.slice(0, 81).trimEnd()}…`;
}

export function signalOfStatus(status: string): TopologySignal {
  if (ERROR_STATUSES.has(status)) return "error";
  if (ATTENTION_STATUSES.has(status)) return "attention";
  if (LIVE_STATUSES.has(status)) return "active";
  return "idle";
}

function highestSignal(signals: TopologySignal[]): TopologySignal {
  if (signals.includes("error")) return "error";
  if (signals.includes("attention")) return "attention";
  if (signals.includes("active")) return "active";
  return "idle";
}

/**
 * Build per-space subsystem telemetry and org-wide summary for Director's Systems view.
 * Sorts spaces with errors/attention ahead of active and quiet spaces.
 */
export function buildCampusSceneData(
  overviewSpaces: readonly OverviewSpace[],
  workItems: readonly DirectorWorkItem[],
  spaces: readonly Space[],
  serviceReviews: NonNullable<DirectorStatus["serviceReviews"]>,
): CampusSceneData {
  const spaceById = new Map(spaces.map((s) => [s.id, s]));
  const overviewById = new Map(overviewSpaces.map((s) => [s.id, s]));
  const reviewsBySpace = new Map<string, Set<string>>();
  for (const r of serviceReviews) {
    const set = reviewsBySpace.get(r.spaceId) ?? new Set<string>();
    set.add(r.serviceId);
    reviewsBySpace.set(r.spaceId, set);
  }

  const allIds = new Set<string>(overviewSpaces.map((s) => s.id));
  for (const w of workItems) allIds.add(w.spaceId);

  const nodes: SpaceRoomNode[] = [];

  let totalOpenJobs = 0;
  let totalRunningJobs = 0;
  let totalWaitingJobs = 0;
  let totalServicesRunning = 0;
  let totalServices = 0;
  let totalServicesUnhealthy = 0;
  let totalAutomations = 0;
  let totalAutomationsActive = 0;
  let totalAutomationsFailing = 0;
  let totalApps = 0;
  let totalSkills = 0;
  let totalNonNominal = 0;

  for (const id of allIds) {
    const ov = overviewById.get(id);
    const info = spaceById.get(id);
    const spaceJobs = workItems.filter((w) => w.spaceId === id);
    const name = ov?.name ?? info?.name ?? spaceJobs[0]?.spaceName ?? id;
    const spStatus = ov?.status ?? info?.status ?? "running";
    const reviewIds = reviewsBySpace.get(id);

    const jobs: ContainedAsset[] = [];
    const services: ContainedAsset[] = [];
    const apps: ContainedAsset[] = [];
    const automations: ContainedAsset[] = [];
    const brokenSkills: SkillBadge[] = [];
    let spaceSkillsCount = 0;
    const seenJobIds = new Set<string>();
    const openJobIds = new Set<string>();

    let runningJobs = 0;
    let waitingJobs = 0;
    let failingJobs = 0;
    let runningServices = 0;
    let spaceServices = 0;
    let nonNominalServices = 0;
    let brokenApps = 0;
    let failingCount = 0;

    for (const j of spaceJobs) {
      seenJobIds.add(j.jobId);
      openJobIds.add(j.jobId);
      const grp = workGroup(j);
      if ((grp === "Done" || grp === "Stopped") && !ERROR_STATUSES.has(j.status)) continue;
      const sig: TopologySignal = ERROR_STATUSES.has(j.status)
        ? "error"
        : grp === "Needs attention"
          ? "attention"
          : "active";
      if (sig === "attention") {
        waitingJobs++;
        totalWaitingJobs++;
      } else if (sig === "active") {
        runningJobs++;
        totalRunningJobs++;
      } else if (sig === "error") {
        failingJobs++;
        failingCount++;
      }
      const { label } = splitTitleEmoji(j.title ?? "");
      jobs.push({
        key: `job:${j.jobId}`,
        spaceId: id,
        spaceName: name,
        kind: "job",
        id: j.jobId,
        label: label || "Untitled job",
        status: j.waiting[0] ? "waiting" : j.background ? "background" : j.status,
        detail: compactJobPreview(j.waiting[0]?.text ?? j.lastMessage),
        signal: sig,
        priority: sig === "error" ? 0 : sig === "attention" ? 1 : 2,
      });
    }

    const resources: readonly OverviewResource[] = ov?.resources ?? [];
    for (const r of resources) {
      if (r.kind === "skills") {
        spaceSkillsCount++;
        if (r.status === "unreviewed" || ERROR_STATUSES.has(r.status)) {
          brokenSkills.push({
            id: r.id,
            name: r.name,
            status: r.status,
            unreviewed: r.status === "unreviewed",
          });
        }
        continue;
      }
      if (r.kind === "apps") {
        const sig = signalOfStatus(r.status);
        if (sig === "error" || sig === "attention") {
          brokenApps++;
          failingCount++;
        }
        const { label } = splitTitleEmoji(r.name);
        apps.push({
          key: `app:${r.id}`,
          spaceId: id,
          spaceName: name,
          kind: "app",
          id: r.id,
          label: label || r.name,
          status: r.status,
          detail: r.detail,
          iconUrl: r.iconUrl ?? null,
          signal: sig,
          priority: sig === "error" ? 0 : 6,
        });
        continue;
      }
      if (r.kind === "jobs") {
        openJobIds.add(r.id);
        if (seenJobIds.has(r.id)) continue;
        const sig = signalOfStatus(r.status);
        if (sig === "idle") continue;
        if (sig === "active") {
          runningJobs++;
          totalRunningJobs++;
        } else if (sig === "attention") {
          waitingJobs++;
          totalWaitingJobs++;
        } else if (sig === "error") {
          failingJobs++;
          failingCount++;
        }
        const { label } = splitTitleEmoji(r.name);
        jobs.push({
          key: `job:${r.id}`,
          spaceId: id,
          spaceName: name,
          kind: "job",
          id: r.id,
          label: label || r.name,
          status: r.status,
          detail: compactJobPreview(r.detail),
          signal: sig,
          priority: sig === "error" ? 0 : sig === "attention" ? 1 : 3,
        });
      } else if (r.kind === "services") {
        spaceServices++;
        const hasReview = Boolean(reviewIds?.has(r.id));
        const sig: TopologySignal = hasReview ? "attention" : signalOfStatus(r.status);
        if (sig === "active") {
          runningServices++;
          totalServicesRunning++;
        } else if (sig === "error" || sig === "attention") {
          nonNominalServices++;
          totalServicesUnhealthy++;
          failingCount++;
        }
        services.push({
          key: `service:${r.id}`,
          spaceId: id,
          spaceName: name,
          kind: "service",
          id: r.id,
          label: r.name,
          status: hasReview ? "update pending" : r.status,
          detail: r.detail,
          signal: sig,
          priority: sig === "error" ? 0 : sig === "attention" ? 1 : sig === "active" ? 4 : 6,
        });
      } else if (r.kind === "automations") {
        const sig = signalOfStatus(r.status);
        if (sig === "active") totalAutomationsActive++;
        else if (sig === "error" || sig === "attention") {
          totalAutomationsFailing++;
          failingCount++;
        }
        automations.push({
          key: `automation:${r.id}`,
          spaceId: id,
          spaceName: name,
          kind: "automation",
          id: r.id,
          label: r.name,
          status: r.status,
          detail: compactJobPreview(r.detail),
          signal: sig,
          priority: sig === "error" ? 0 : sig === "attention" ? 1 : sig === "active" ? 5 : 7,
        });
      }
    }

    const byPriority = (a: ContainedAsset, b: ContainedAsset) =>
      a.priority - b.priority || a.label.localeCompare(b.label);
    jobs.sort(byPriority);
    services.sort(byPriority);
    apps.sort(byPriority);
    automations.sort(byPriority);

    const satellites = [...jobs, ...services, ...automations, ...apps].sort(byPriority);
    const spaceSig = highestSignal([
      ERROR_STATUSES.has(spStatus) ? "error" : "idle",
      ...(brokenSkills.length > 0 ? (["attention"] as TopologySignal[]) : []),
      ...satellites.map((s) => s.signal),
    ]);

    const unavailable = ov?.unavailable ?? [];
    const more = ov?.more ?? [];
    const counts = ov?.counts;
    const openJobsCount = Math.max(openJobIds.size, counts?.jobs ?? 0);
    const totalSpaceServices = Math.max(spaceServices, counts?.services ?? 0);
    const totalSpaceAutomations = Math.max(automations.length, counts?.automations ?? 0);
    const appsCount = Math.max(apps.length, counts?.apps ?? 0);
    const skillsCount = Math.max(spaceSkillsCount, counts?.skills ?? 0);

    totalOpenJobs += openJobsCount;
    totalServices += totalSpaceServices;
    totalAutomations += totalSpaceAutomations;
    totalApps += appsCount;
    totalSkills += skillsCount;

    const failingAutomations = automations.filter(
      (a) => a.signal === "error" || a.signal === "attention",
    ).length;
    const nonNominalCount =
      failingJobs + waitingJobs + nonNominalServices + failingAutomations + brokenApps + brokenSkills.length;
    totalNonNominal += nonNominalCount;

    nodes.push({
      id,
      name,
      emoji: spaceEmoji(info),
      status: spStatus,
      signal: spaceSig,
      info,
      jobs,
      services,
      apps,
      automations,
      brokenSkills,
      satellites,
      runningJobs,
      waitingJobs,
      failingJobs,
      openJobsCount,
      runningServices,
      totalServices: totalSpaceServices,
      nonNominalServices,
      totalAutomations: totalSpaceAutomations,
      failingAutomations,
      failingCount,
      nonNominalCount,
      appsCount,
      brokenApps,
      skillsCount,
      unavailable,
      more,
    });
  }

  // Sort urgent/active spaces toward the front so issues jump out immediately
  const rankSignal = (s: TopologySignal) =>
    s === "error" ? 0 : s === "attention" ? 1 : s === "active" ? 2 : 3;
  nodes.sort(
    (a, b) =>
      rankSignal(a.signal) - rankSignal(b.signal) ||
      b.runningJobs - a.runningJobs ||
      a.name.localeCompare(b.name),
  );

  const spacesActive = nodes.filter(
    (n) => n.signal === "active" || n.runningJobs > 0 || n.runningServices > 0,
  ).length;
  const spacesWithIssues = nodes.filter((n) => n.signal === "error" || n.signal === "attention").length;

  return {
    nodes,
    summary: {
      spacesTotal: nodes.length,
      spacesActive,
      spacesWithIssues,
      openJobsTotal: totalOpenJobs,
      runningJobs: totalRunningJobs,
      waitingJobs: totalWaitingJobs,
      servicesRunning: totalServicesRunning,
      servicesTotal: totalServices,
      servicesUnhealthy: totalServicesUnhealthy,
      automationsTotal: totalAutomations,
      automationsActive: totalAutomationsActive,
      automationsFailing: totalAutomationsFailing,
      appsTotal: totalApps,
      skillsTotal: totalSkills,
      nonNominalTotal: totalNonNominal,
    },
  };
}
