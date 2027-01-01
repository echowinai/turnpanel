import {
  type ActorRef,
  ApiError,
  type envTools,
  findHarness,
  type harnessTools,
  newId,
  type Principal,
  type RequestOutcome,
  type RequestSubject,
  type requestTools,
  type SpaceRole,
} from "@turnpanel/api";
import type { JobEventStore } from "../jobs/event-store.js";
import type { JobService } from "../jobs/job-service.js";
import { SPACE_OWNER } from "../jobs/space-owner.js";
import type { CallContext } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import { personalRequests } from "./personal.js";

type Need = ReturnType<typeof requestTools.workerNeed.parse>;
export interface RequestSpace {
  db: Database;
  jobs: Pick<JobService, "get" | "send">;
  events: Pick<JobEventStore, "append">;
}

export interface RequestDeps {
  space(spaceId: string): RequestSpace;
}

export interface PendingRequest {
  requestId: string;
  jobId: string;
  request: RequestSubject;
}

type Decider = { type: "person"; id: string } | "system";

/**
 * The id a decision about the subject carries: the app's, the automation's, the job's for a cleanup, or the exact
 * call's hash for a Director confirmation (director.md §4.1).
 */
const subjectKey = (r: RequestSubject): string => {
  switch (r.kind) {
    case "worker_need":
      return r.key;
    case "app_install":
      return r.appId;
    case "automation_consent":
      return r.automationId;
    case "job_cleanup":
      return r.jobId;
    case "director_confirm":
      return r.inputHash;
  }
};

/** The field of the subject `subjectKey` reads. */
const SUBJECT_FIELD: Record<RequestSubject["kind"], string> = {
  worker_need: "key",
  app_install: "appId",
  automation_consent: "automationId",
  job_cleanup: "jobId",
  director_confirm: "inputHash",
};

/** What the job is told, in plain words, as the next message from the person who decided. */
function wordsFor(outcome: RequestOutcome, r: RequestSubject): string {
  // Closing or keeping what a job left open is the person's housekeeping, not something to start a turn over.
  if (r.kind === "worker_need")
    return outcome === "approved"
      ? `Verified ${r.need.kind} ${r.need.name} in this space. Continue the assigned task.`
      : `The request for ${r.need.name} was declined. Do not request it again.`;
  if (r.kind === "job_cleanup") return "";
  // Director hears the outcome of a confirmation as a system note from the Director module, with the call's result.
  if (r.kind === "director_confirm") return "";
  if (r.kind === "app_install") {
    if (outcome === "approved") return `Approved: "${r.name}" is installed. You can carry on.`;
    if (outcome === "declined") return `Declined: "${r.name}" was not installed.`;
    if (outcome === "dismissed")
      return `Not now: "${r.name}" was not installed. Ask again if it is still needed.`;
    return "";
  }
  if (outcome === "approved") return `Allowed: "${r.name}" may run as ${r.runAsName}. You can carry on.`;
  if (outcome === "declined")
    return `Declined: ${r.runAsName} did not allow "${r.name}" to run as them, so it will not run.`;
  return "";
}

/**
 * Requests a job's tool call leaves for a person to decide elsewhere in the app (job-events.md, `request.pending`
 * and `request.resolved`): an app install that needs its capabilities approved, an automation that needs a member's
 * consent to run as them. The job events are the whole record; "pending" means a `request.pending` with no
 * `request.resolved`. The decision itself is made by the tools the pages already use (`apps.install` with the hash
 * shown, `automations.consent`), which call `resolve` here, so approving on a page or on the card closes both.
 */
export class RequestService {
  constructor(private readonly deps: RequestDeps) {}

  reviews(spaceId: string, personId: string, role: SpaceRole) {
    type Review = requestTools.PendingReview;
    const db = this.deps.space(spaceId).db;
    const admin = role === "admin";
    const { from, params } = personalRequests(personId, admin);
    const items: Review[] =
      role === "viewer"
        ? []
        : db.all<Review>(
            `select r.id, r.job_id as jobId, j.last_seq as lastSeq, r.kind ${from} order by r.created_at,r.id`,
            params,
          );
    // Force a per-job seek on the two request kinds. Never walk message or tool output rows.
    const cards = db.all<{
      id: string;
      jobId: string;
      lastSeq: number;
      owner: string;
      kind: RequestSubject["kind"];
      runAs: string | null;
      automationId: string | null;
    }>(
      `select j.id as jobId, j.owner_id as owner, j.last_seq as lastSeq,
          json_extract(e.data,'$.requestId') as id, json_extract(e.data,'$.request.kind') as kind,
          json_extract(e.data,'$.request.runAs.id') as runAs, json_extract(e.data,'$.request.automationId') as automationId
       from jobs j cross join job_events e indexed by job_events_kind_idx
       where j.archived_at is null and e.job_id=j.id and e.kind in ('request.pending','request.resolved')
       group by j.id, json_extract(e.data,'$.requestId')
       having count(*) filter (where e.kind='request.resolved') = 0
       order by e.at,e.seq,j.id`,
    );
    for (const { id, jobId, lastSeq, kind, owner, runAs, automationId } of cards) {
      // Director decides a delegated worker's prerequisites (requests.decideHelp), so nothing waits on the person.
      if (kind === "worker_need") continue;
      if (kind === "automation_consent") {
        if (runAs === personId && automationId) items.push({ id, jobId, lastSeq, kind, automationId });
      } else if (
        role !== "viewer" &&
        (kind === "app_install" ||
          owner === personId ||
          (admin && (kind === "job_cleanup" || owner === SPACE_OWNER)))
      )
        items.push({ id, jobId, lastSeq, kind });
    }
    return items;
  }

  /**
   * Records that a job's call is waiting on a decision. A job asking again for the same thing reuses the open
   * request; one whose subject changed (a new manifest hash) replaces it.
   */
  open(spaceId: string, jobId: string, request: RequestSubject): string {
    const space = this.deps.space(spaceId);
    for (const p of this.pending(spaceId, request.kind, subjectKey(request))) {
      if (p.jobId !== jobId) continue;
      if (sameAsk(p.request, request)) return p.requestId;
      this.close(space, p, "superseded", "system");
    }
    const requestId = newId("request");
    space.events.append(jobId, [{ kind: "request.pending", data: { requestId, request } }]);
    return requestId;
  }

  /** The open requests about one app or automation, in every job of the space. */
  pending(spaceId: string, kind: RequestSubject["kind"], subjectId: string): PendingRequest[] {
    const field = SUBJECT_FIELD[kind];
    return this.deps
      .space(spaceId)
      .db.all<{ job_id: string; data: string }>(
        `select e.job_id, e.data from job_events e
          where e.kind = 'request.pending'
            and json_extract(e.data, '$.request.kind') = ?
            and json_extract(e.data, '$.request.${field}') = ?
            and not exists (
              select 1 from job_events r
               where r.job_id = e.job_id and r.kind = 'request.resolved'
                 and json_extract(r.data, '$.requestId') = json_extract(e.data, '$.requestId'))
          order by e.at, e.seq`,
        [kind, subjectId],
      )
      .map((row) => {
        const data = JSON.parse(row.data) as { requestId: string; request: RequestSubject };
        return { requestId: data.requestId, jobId: row.job_id, request: data.request };
      });
  }

  /** The newest open request about a subject, if any (for a notification's link). */
  latest(spaceId: string, kind: RequestSubject["kind"], subjectId: string): PendingRequest | undefined {
    return this.pending(spaceId, kind, subjectId).at(-1);
  }

  /**
   * A decision was made about an app or automation: close every open request about it and tell each job. Called by
   * the tools that decide, whoever made the call, so a page and a card never disagree.
   */
  async resolve(
    spaceId: string,
    kind: RequestSubject["kind"],
    subjectId: string,
    outcome: RequestOutcome,
    by: Decider,
  ): Promise<void> {
    const space = this.deps.space(spaceId);
    for (const p of this.pending(spaceId, kind, subjectId)) {
      this.close(space, p, outcome, by);
      await this.tell(space, p, outcome, by);
    }
  }

  // This lock covers concurrent decisions. The durable request remains open until verification succeeds.
  private readonly preparing = new Set<string>();

  askForHelp(spaceId: string, principal: Principal, need: Need) {
    const { jobId, personId } = principal;
    if (principal.caller !== "job" || !jobId || !personId)
      throw new ApiError("forbidden", "Only a delegated worker can ask for help.");
    const space = this.deps.space(spaceId);
    const job = space.jobs.get(jobId);
    if (
      job.ownerId !== personId ||
      job.origin?.kind !== "director" ||
      job.archivedAt ||
      !["running", "waiting", "starting"].includes(job.status)
    )
      throw new ApiError("forbidden", "This job is not an active Director delegation.");
    if (need.kind === "harness" && !findHarness(need.name))
      throw new ApiError("invalid_input", "Choose an agent from the catalogue.");
    const key = `${need.kind}/${need.name}`;
    const pending = this.pending(spaceId, "worker_need", key).find((p) => p.jobId === jobId);
    if (pending) return pending.requestId;
    const count = space.db.get<{ total: number; attempts: number }>(
      `select count(*) total, count(case when json_extract(data,'$.request.key')=? then 1 end) attempts
      from job_events where job_id=? and kind='request.pending' and json_extract(data,'$.request.kind')='worker_need'`,
      [key, jobId],
    );
    if (count && (count.attempts >= 3 || count.total >= 12))
      throw new ApiError("rate_limited", "The job has reached its prerequisite request limit.");
    return this.open(spaceId, jobId, {
      kind: "worker_need",
      need,
      key,
      ownerId: personId,
      directorJobId: job.origin.directorJobId,
    });
  }

  cancelHelp(spaceId: string, jobId: string) {
    const space = this.deps.space(spaceId);
    const rows = space.db.all<{ id: string }>(
      `select json_extract(data,'$.requestId') id from job_events where job_id=? and kind='request.pending' and json_extract(data,'$.request.kind')='worker_need'`,
      [jobId],
    );
    for (const row of rows) this.decideOne(spaceId, jobId, row.id, "superseded", "system");
  }

  async decideHelp(
    ctx: CallContext,
    { jobId, requestId, decision }: ReturnType<typeof requestTools.requestsDecideHelp.input.parse>,
  ): Promise<ReturnType<typeof requestTools.requestsDecideHelp.output.parse>> {
    const spaceId = ctx.spaceId as string;
    const p = ctx.principal;
    const open = this.find(spaceId, jobId, requestId);
    if (open?.request.kind !== "worker_need")
      throw new ApiError("not_found", "This prerequisite request is no longer open.");
    const { ownerId, directorJobId, need } = open.request;
    if (
      ownerId !== p.personId ||
      !(p.caller === "session" || (p.caller === "director" && p.jobId === directorJobId))
    )
      throw new ApiError("forbidden", "Only the original Director or this job's owner may decide.");
    const space = this.deps.space(spaceId);
    const active = () => {
      const job = space.jobs.get(jobId);
      return (
        !job.archivedAt &&
        job.ownerId === ownerId &&
        job.origin?.kind === "director" &&
        job.origin.directorJobId === directorJobId &&
        ["running", "waiting", "starting", "idle"].includes(job.status)
      );
    };
    const cancelled = {
      status: "cancelled" as const,
      need,
      next: "The job is no longer active. No reply was sent.",
    };
    if (!active()) {
      this.decideOne(spaceId, jobId, requestId, "superseded", "system");
      return cancelled;
    }
    if (decision === "inspect")
      return {
        status: "pending",
        need,
        next: "Check this request against the original assignment before deciding.",
      };
    if (this.preparing.has(requestId))
      throw new ApiError("conflict", "This request is already being decided.");
    this.preparing.add(requestId);
    try {
      let blocker: string | undefined;
      if (decision === "prepare") {
        if (need.kind === "package") {
          const state = (await ctx.call("space.env.add", { packages: [need.name] })) as ReturnType<
            typeof envTools.spaceEnvInfo.parse
          >;
          if (state.pending || state.error || !Object.hasOwn(state.installed ?? {}, need.name))
            blocker = "Check the package in space.env.get and retry when installed.";
        } else {
          const state = (await ctx.call("harnesses.prepare", {
            harness: need.name,
            forWorker: true,
          })) as harnessTools.PreparedHarness;
          if (state.status !== "ready") blocker = state.next;
        }
      }
      if (!active()) {
        this.decideOne(spaceId, jobId, requestId, "superseded", "system");
        return cancelled;
      }
      if (blocker !== undefined) return { status: "blocked", need, next: blocker };
      const status = decision === "prepare" ? "approved" : "declined";
      const by = { type: "person" as const, id: ownerId };
      const resolved = this.decideOne(spaceId, jobId, requestId, status, by);
      if (!resolved) return cancelled;
      await this.tell(space, resolved, status, by);
      return { status, need, next: "The decision is recorded in the worker chat." };
    } finally {
      this.preparing.delete(requestId);
    }
  }

  /** "Not now" on an app card: the same close, for one request. */
  async dismiss(spaceId: string, jobId: string, requestId: string, by: Decider): Promise<void> {
    const space = this.deps.space(spaceId);
    space.jobs.get(jobId);
    const open = this.openIn(space, jobId, requestId);
    if (!open)
      throw new ApiError("not_found", "That request isn't open any more. It may already be decided.");
    if (open.request.kind !== "app_install")
      throw new ApiError(
        "invalid_input",
        "Only an app install can be put off here. An automation is allowed or declined by the member it runs as.",
      );
    this.close(space, open, "dismissed", by);
    await this.tell(space, open, "dismissed", by);
  }

  /**
   * Decides one open request in a job, without telling the job in words: the caller reports the outcome its own way
   * (a Director confirmation's result goes to Director as a system note, director.md §4.1). Answers the request as
   * it was, or undefined when it isn't open any more.
   */
  decideOne(
    spaceId: string,
    jobId: string,
    requestId: string,
    outcome: RequestOutcome,
    by: Decider,
  ): PendingRequest | undefined {
    const space = this.deps.space(spaceId);
    const open = this.openIn(space, jobId, requestId);
    if (!open) return undefined;
    this.close(space, open, outcome, by);
    return open;
  }

  /** One request in a job while it is still open. */
  find(spaceId: string, jobId: string, requestId: string): PendingRequest | undefined {
    return this.openIn(this.deps.space(spaceId), jobId, requestId);
  }

  private openIn(space: RequestSpace, jobId: string, requestId: string): PendingRequest | undefined {
    const row = space.db.get<{ data: string }>(
      `select e.data from job_events e
        where e.job_id = ? and e.kind = 'request.pending' and json_extract(e.data, '$.requestId') = ?
          and not exists (
            select 1 from job_events r
             where r.job_id = e.job_id and r.kind = 'request.resolved' and json_extract(r.data, '$.requestId') = ?)`,
      [jobId, requestId, requestId],
    );
    if (!row) return undefined;
    const data = JSON.parse(row.data) as { requestId: string; request: RequestSubject };
    return { requestId, jobId, request: data.request };
  }

  private close(space: RequestSpace, p: PendingRequest, outcome: RequestOutcome, by: Decider): void {
    space.events.append(p.jobId, [
      { kind: "request.resolved", data: { requestId: p.requestId, outcome, by } },
    ]);
  }

  /** The job learns it as the next message from the person who decided, the way a surface's answer does. */
  private async tell(
    space: RequestSpace,
    p: PendingRequest,
    outcome: RequestOutcome,
    by: Decider,
  ): Promise<void> {
    if (by === "system") return;
    const text = wordsFor(outcome, p.request);
    if (!text) return;
    const actor: ActorRef = { type: "person", id: by.id };
    try {
      await space.jobs.send(p.jobId, { text, attachments: [] }, actor);
    } catch (error) {
      space.events.append(p.jobId, [
        {
          kind: "notice",
          data: {
            level: "info",
            code: "request_result_not_delivered",
            text: `The decision was recorded but couldn't be sent to the job: ${ApiError.from(error).message}`,
          },
        },
      ]);
    }
  }
}

function sameAsk(a: RequestSubject, b: RequestSubject): boolean {
  if (a.kind === "worker_need" && b.kind === "worker_need") return a.key === b.key;
  if (a.kind === "app_install" && b.kind === "app_install") return a.manifestHash === b.manifestHash;
  if (a.kind === "automation_consent" && b.kind === "automation_consent") {
    return a.runAs.id === b.runAs.id && a.triggerSummary === b.triggerSummary && a.name === b.name;
  }
  if (a.kind === "job_cleanup" && b.kind === "job_cleanup")
    return JSON.stringify(a.items) === JSON.stringify(b.items);
  if (a.kind === "director_confirm" && b.kind === "director_confirm")
    return a.tool === b.tool && a.spaceId === b.spaceId && a.inputHash === b.inputHash;
  return false;
}
