import type {
  appTools,
  automationTools,
  directorTools,
  Job,
  Space,
  serviceTools,
  skillTools,
} from "@turnpanel/api";
import type { CallContext } from "../registry/registry.js";

type Kind = directorTools.OverviewKind;
type Summary = directorTools.OverviewSpace;
type Resource = Summary["resources"][number];

const SPACE_CONCURRENCY = 4;

/** Reuse routed list calls and the caller's access. Never include prompts, commands or environment values. */
export async function overview(ctx: Pick<CallContext, "call">, limit: number, spaceId?: string) {
  const listed = (await ctx.call("spaces.list", {})) as { items: Space[] };
  const targets = listed.items.filter(
    (space) => space.kind !== "director" && (!spaceId || spaceId === space.id),
  );
  const spaces: Summary[] = [];

  async function summarizeSpace(space: Space): Promise<Summary> {
    const unavailable: Kind[] = [];
    const more: Kind[] = [];
    const counts: Partial<Record<Kind, number>> = {};

    async function read<T>(
      kind: Kind,
      tool: string,
      project: (item: T) => Omit<Resource, "kind">,
      input: Record<string, unknown> = {},
    ): Promise<Resource[]> {
      try {
        const page = (await ctx.call(tool, input, space.id)) as { items: T[]; next?: string | null };
        const rows = page.items.slice(0, limit);
        const hasMore = Boolean(page.next) || page.items.length > limit;
        if (hasMore) more.push(kind);
        counts[kind] = hasMore ? rows.length : page.items.length;
        return rows.map((item) => ({ kind, ...project(item) }));
      } catch {
        unavailable.push(kind);
        return [];
      }
    }

    const groups = await Promise.all([
      read<Job>(
        "jobs",
        "jobs.list",
        (j) => ({
          id: j.id,
          name: j.title || "Untitled job",
          status: j.status === "idle" && j.tasks?.some((t) => t.status === "running") ? "running" : j.status,
        }),
        { order: "activity", limit },
      ),
      read<serviceTools.ServiceView>("services", "services.list", (s) => ({
        id: s.id,
        name: s.name,
        status:
          s.authorization.state === "pending"
            ? "needs_consent"
            : s.health === "unhealthy"
              ? "unhealthy"
              : s.status,
      })),
      read<appTools.AppSummary>("apps", "apps.list", (a) => ({
        id: a.id,
        name: a.name,
        status: a.problem ? "invalid" : a.status === "draft" ? "draft" : a.enabled ? "installed" : "disabled",
        detail: a.version,
        ...(a.iconUrl ? { iconUrl: a.iconUrl } : {}),
      })),
      read<automationTools.AutomationView>("automations", "automations.list", (a) => ({
        id: a.id,
        name: a.name,
        status:
          a.status === "active" && ["failed", "interrupted", "timed_out"].includes(a.lastRunStatus ?? "")
            ? "failed"
            : a.status,
        detail: a.triggerSummary,
      })),
      read<skillTools.SkillSummary>(
        "skills",
        "skills.find",
        (s) => ({ id: s.name, name: s.name, status: s.thirdParty ? "unreviewed" : "shared" }),
        { limit: Math.min(100, limit + 1) },
      ),
    ]);

    return {
      id: space.id,
      name: space.name,
      status: space.status,
      resources: groups.flat(),
      unavailable,
      more,
      ...(Object.keys(counts).length ? { counts } : {}),
    };
  }

  for (let i = 0; i < targets.length; i += SPACE_CONCURRENCY) {
    const batch = targets.slice(i, i + SPACE_CONCURRENCY);
    spaces.push(...(await Promise.all(batch.map(summarizeSpace))));
  }
  return { spaces };
}
