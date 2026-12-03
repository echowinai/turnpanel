import { type ActorRef, ApiError, type JobEvent, newId, type Principal } from "@turnpanel/api";
import {
  applyPatch,
  checkOutcome,
  describeIssues,
  describeOutcome,
  type Surface,
  surfaceOutcome,
  surfacePatchSchema,
  validateSurface,
} from "@turnpanel/ui-schema";
import type { JobEventStore } from "../jobs/event-store.js";
import type { JobService } from "../jobs/job-service.js";

export interface SurfaceSpace {
  jobs: Pick<JobService, "get" | "send">;
  events: Pick<JobEventStore, "append" | "read">;
}

export interface SurfaceDeps {
  space(spaceId: string): SurfaceSpace;
  /** How many clients are watching a job's stream, so a harness knows whether anyone saw its surface. */
  watchers(jobId: string): number;
}

interface Tracked {
  surface: Surface;
  answeredBy: string | null;
  jobId: string;
}

const PAGE = 500;

/**
 * Surfaces in jobs (surfaces.md): `ui.show` and `ui.update` from a job or a run, and a person's answer. A
 * surface is only ever job events (`surface.shown`, `surface.updated`, `surface.result`), so the transcript is
 * the one record. The current state of a surface is its first document with every patch applied; it is rebuilt
 * from the events the first time it is needed and kept after that.
 */
export class SurfaceService {
  private readonly known = new Map<string, Tracked>();

  constructor(private readonly deps: SurfaceDeps) {}

  show(
    spaceId: string,
    jobId: string,
    document: unknown,
    title?: string,
  ): { surfaceId: string; seen: boolean } {
    const space = this.deps.space(spaceId);
    this.liveJob(space, jobId);
    const checked = validateSurface(document);
    if (!checked.ok)
      throw new ApiError("invalid_input", describeIssues(checked.issues), { issues: checked.issues });
    const surfaceId = newId("surface");
    space.events.append(jobId, [
      {
        kind: "surface.shown",
        data: {
          surfaceId,
          ...(title ? { title } : {}),
          surface: checked.surface as unknown as Record<string, unknown>,
        },
      },
    ]);
    this.known.set(surfaceId, { surface: checked.surface, answeredBy: null, jobId });
    return { surfaceId, seen: this.deps.watchers(jobId) > 0 };
  }

  /** An installed app, inline (apps.md §5): a surface whose root is the `app` unit. */
  showApp(
    spaceId: string,
    jobId: string,
    app: { appId: string; view?: string | undefined; props?: Record<string, unknown> | undefined },
  ): { surfaceId: string; seen: boolean } {
    return this.show(spaceId, jobId, {
      version: 1,
      root: {
        type: "app",
        appId: app.appId,
        ...(app.view ? { view: app.view } : {}),
        ...(app.props ? { props: app.props } : {}),
      },
    });
  }

  update(spaceId: string, jobId: string, surfaceId: string, rawPatch: unknown): { seen: boolean } {
    const space = this.deps.space(spaceId);
    this.liveJob(space, jobId);
    const patch = surfacePatchSchema.safeParse(rawPatch);
    if (!patch.success) {
      throw new ApiError(
        "invalid_input",
        `The patch isn't valid: ${patch.error.issues[0]?.message ?? "check it"}. A patch is { data?, units?, root? }.`,
      );
    }
    const tracked = this.track(space, jobId, surfaceId);
    const next = applyPatch(tracked.surface, patch.data);
    if (!next.ok) throw new ApiError("invalid_input", describeIssues(next.issues), { issues: next.issues });
    space.events.append(jobId, [
      { kind: "surface.updated", data: { surfaceId, patch: patch.data as Record<string, unknown> } },
    ]);
    tracked.surface = next.surface;
    return { seen: this.deps.watchers(jobId) > 0 };
  }

  /**
   * A person's answer. The outcome must be one this surface offers; the first answer wins and later ones learn
   * who answered. The words go to the job's harness as the next user turn, so a harness with no tool for waiting
   * still hears it.
   */
  async respond(
    spaceId: string,
    jobId: string,
    surfaceId: string,
    rawOutcome: unknown,
    by: Principal,
  ): Promise<{ recorded: boolean; answeredBy: string | null }> {
    if (!by.personId) throw new ApiError("unauthenticated", "Sign in first.");
    const space = this.deps.space(spaceId);
    this.liveJob(space, jobId);
    const outcome = surfaceOutcome.safeParse(rawOutcome);
    if (!outcome.success) {
      throw new ApiError(
        "invalid_input",
        `That isn't an outcome a surface can report: ${outcome.error.issues[0]?.message ?? "check it"}.`,
      );
    }
    const tracked = this.track(space, jobId, surfaceId);
    if (tracked.answeredBy) return { recorded: false, answeredBy: tracked.answeredBy };
    const check = checkOutcome(tracked.surface, outcome.data);
    if (!check.ok) throw new ApiError("invalid_input", check.message ?? "This surface doesn't offer that.");
    tracked.answeredBy = by.personId;
    space.events.append(jobId, [
      {
        kind: "surface.result",
        data: {
          surfaceId,
          outcome: outcome.data as Record<string, unknown>,
          by: { type: "person", id: by.personId },
        },
      },
    ]);
    const actor: ActorRef = { type: "person", id: by.personId };
    const text = describeOutcome(tracked.surface, outcome.data);
    try {
      await space.jobs.send(jobId, { text, attachments: [] }, actor);
    } catch (error) {
      space.events.append(jobId, [
        {
          kind: "notice",
          data: {
            level: "warning",
            code: "surface_result_not_delivered",
            text: `The answer was recorded but couldn't be sent to the harness: ${ApiError.from(error).message}`,
          },
        },
      ]);
    }
    return { recorded: true, answeredBy: by.personId };
  }

  /** The surface as it stands now, for tests and for clients that don't replay events. */
  current(spaceId: string, jobId: string, surfaceId: string): Surface {
    return this.track(this.deps.space(spaceId), jobId, surfaceId).surface;
  }

  private liveJob(space: SurfaceSpace, jobId: string): void {
    const job = space.jobs.get(jobId);
    if (job.archivedAt) {
      throw new ApiError(
        "conflict",
        "This job is archived, so its surfaces are final. Restore the job to change them.",
      );
    }
  }

  private track(space: SurfaceSpace, jobId: string, surfaceId: string): Tracked {
    const cached = this.known.get(surfaceId);
    if (cached) {
      if (cached.jobId !== jobId) throw new ApiError("not_found", "That surface isn't in this job.");
      return cached;
    }
    let after = 0;
    let tracked: Tracked | undefined;
    for (;;) {
      const { events, more } = space.events.read(jobId, after, PAGE);
      for (const e of events) {
        after = e.seq;
        tracked = replay(tracked, e, surfaceId, jobId);
      }
      if (!more || events.length === 0) break;
    }
    if (!tracked)
      throw new ApiError("not_found", "That surface isn't in this job. Use the surfaceId ui.show returned.");
    this.known.set(surfaceId, tracked);
    return tracked;
  }
}

function replay(
  current: Tracked | undefined,
  e: JobEvent,
  surfaceId: string,
  jobId: string,
): Tracked | undefined {
  if (e.kind === "surface.shown" && e.data.surfaceId === surfaceId) {
    return { surface: e.data.surface as unknown as Surface, answeredBy: null, jobId };
  }
  if (!current) return current;
  if (e.kind === "surface.updated" && e.data.surfaceId === surfaceId) {
    const patch = surfacePatchSchema.safeParse(e.data.patch);
    const next = patch.success ? applyPatch(current.surface, patch.data) : undefined;
    return next?.ok ? { ...current, surface: next.surface } : current;
  }
  if (e.kind === "surface.result" && e.data.surfaceId === surfaceId) {
    return { ...current, answeredBy: e.data.by.id };
  }
  return current;
}
