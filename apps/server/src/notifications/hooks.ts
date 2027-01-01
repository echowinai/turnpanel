import { type JobEvent, providerFailureMessage } from "@turnpanel/api";
import { SPACE_OWNER } from "../jobs/space-owner.js";
import type { Hub } from "../stream/hub.js";
import type { NotificationService } from "./service.js";

export interface JobFacts {
  ownerId: string;
  title: string | null;
  /** People added to the job besides its owner (notifications.md §4). */
  participants?: readonly string[];
  /**
   * A sub-agent its parent's harness ran (jobs.md section 3): it finishes or fails inside the parent's run, which
   * is what people hear about, so it sends nothing of its own.
   */
  subagent?: boolean;
  /**
   * Set while TurnPanel answers this approval itself in the job's mode (Always allow, Allow edits; harnesses.md §7):
   * settles to whether it allowed it. Nobody is asked unless it couldn't.
   */
  autoAllowing?(approvalId: string): Promise<boolean> | undefined;
  /** The person's own Director job: what it asks them is `director.needs_you` (director.md section 9). */
  director?: boolean;
}

export interface NotificationHookDeps {
  hub: Hub;
  service: NotificationService;
  /** What the job service knows about a job; undefined when it no longer exists. */
  job(spaceId: string, jobId: string): JobFacts | undefined;
  /** The people who may answer any job's approvals in a space (jobs.md §4). */
  spaceAdmins(spaceId: string): readonly string[];
  clock?(): Date;
}

const FAILURE_DEDUPE_MS = 10_000;

const jobRoute = (spaceId: string, jobId: string, request?: string) =>
  `/spaces/${spaceId}/jobs/${jobId}${request ? `?request=${request}` : ""}`;

/**
 * Turns job events into notifications for the right people: approvals and questions to those who
 * may answer, failures and usage pauses to the job's people. Returns a function that detaches it.
 * The job service publishes job events on `job:<id>` and summaries on `space:<id>:jobs`; this
 * reads both through the hub's tap, so the job service needs no knowledge of notifications.
 */
export function attachNotificationHooks(deps: NotificationHookDeps): () => void {
  const { hub, service } = deps;
  const clock = deps.clock ?? (() => new Date());
  const recentFailures = new Map<string, number>();

  const people = (job: JobFacts) => [job.ownerId, ...(job.participants ?? [])];
  /** Who may answer a job's requests (jobs.md §4): its owner, or the space's admins when it runs as the space. */
  const answerers = (spaceId: string, job: JobFacts) =>
    job.ownerId === SPACE_OWNER ? deps.spaceAdmins(spaceId) : [job.ownerId];

  const failed = (spaceId: string, jobId: string, job: JobFacts, detail?: string) => {
    const now = clock().getTime();
    const last = recentFailures.get(jobId);
    // A failing turn also moves the job to "failed"; one notification is enough.
    if (last !== undefined && now - last < FAILURE_DEDUPE_MS) return;
    recentFailures.set(jobId, now);
    service.send({
      to: people(job),
      kind: "job.failed",
      spaceId,
      title: "A job failed",
      body: [job.title, detail].filter(Boolean).join(": ") || undefined,
      link: { route: jobRoute(spaceId, jobId) },
      source: { kind: "job", id: jobId },
    });
  };

  const onJobEvent = (event: JobEvent) => {
    const { spaceId, jobId } = event;
    const job = deps.job(spaceId, jobId);
    if (!job || job.subagent) return;
    switch (event.kind) {
      case "approval.requested":
      case "question.asked":
      case "elicitation.requested": {
        const approval = event.kind === "approval.requested";
        const id = approval
          ? event.data.approvalId
          : event.kind === "question.asked"
            ? event.data.questionId
            : event.data.elicitationId;
        // An approval about one person's own secrets or logins is for that person alone.
        const forPerson = approval ? event.data.forPerson?.id : undefined;
        const d = approval ? event.data : undefined;
        const ask = () =>
          service.send({
            to: forPerson ? [forPerson] : answerers(spaceId, job),
            kind: job.director
              ? "director.needs_you"
              : approval
                ? "job.needs_approval"
                : event.kind === "question.asked"
                  ? "job.question"
                  : "job.input",
            spaceId,
            title: job.director
              ? approval
                ? "Your Director needs your approval"
                : "Your Director has a question for you"
              : approval
                ? "A job needs your approval"
                : event.kind === "elicitation.requested"
                  ? `${event.data.server} is asking you for input`
                  : "A job has a question for you",
            body: job.title ?? undefined,
            link: { route: job.director ? "/director" : jobRoute(spaceId, jobId, id) },
            source: { kind: "job", id: jobId },
            // What the inbox needs to answer it there (notifications.md §3a). A plan is read in the job, not approved blind.
            request: {
              kind: approval ? "approval" : event.kind === "question.asked" ? "question" : "input",
              jobId,
              requestId: id,
              summary: d ? (d.command ?? d.path ?? d.title) : null,
              options: d && !d.plan ? d.options : [],
            },
          });
        // An approval the job's mode answers by itself needs nobody: it is sent only if that fails.
        const auto = approval ? job.autoAllowing?.(id) : undefined;
        if (auto) void auto.then((allowed) => allowed || ask());
        else ask();
        return;
      }
      case "job.owner": {
        // The person whose job it was hears that someone took it over (jobs.md section 9).
        const from = event.data.from;
        if (from === "space" || from === event.data.to.id) return;
        service.send({
          to: [from],
          kind: "job.taken_over",
          spaceId,
          title: `${event.data.toName ?? "Someone"} took over your job`,
          body: [
            job.title,
            "It runs on their accounts from now on, not yours. You can still read it, or fork it to carry on yourself.",
          ]
            .filter(Boolean)
            .join(". "),
          link: { route: jobRoute(spaceId, jobId) },
          source: { kind: "job", id: jobId },
        });
        return;
      }
      case "approval.resolved":
        service.settle(jobRoute(spaceId, jobId, event.data.approvalId));
        return;
      case "question.answered":
        service.settle(jobRoute(spaceId, jobId, event.data.questionId));
        return;
      case "elicitation.resolved":
        service.settle(jobRoute(spaceId, jobId, event.data.elicitationId));
        return;
      case "notice": {
        if (event.data.code !== "usage_paused") return;
        service.send({
          to: people(job),
          kind: "job.usage_paused",
          spaceId,
          title: "Paused: usage limit",
          body: event.data.text,
          link: { route: jobRoute(spaceId, jobId) },
          source: { kind: "job", id: jobId },
        });
        return;
      }
      case "turn.ended": {
        if (["rate_limited", "billing_error", "usage_limit"].includes(event.data.error?.code ?? "")) return;
        if (event.data.outcome === "failed") {
          failed(
            spaceId,
            jobId,
            job,
            event.data.error?.code === "provider_error"
              ? providerFailureMessage(event.data.error.message)
              : event.data.error?.message,
          );
        }
        return;
      }
      default:
        return;
    }
  };

  return hub.tap((topic, raw) => {
    if (topic.startsWith("job:")) {
      const event = raw as JobEvent;
      if (event && typeof event === "object" && "kind" in event) onJobEvent(event);
      return;
    }
    const summary = /^space:([^:]+):jobs$/.exec(topic);
    const spaceId = summary?.[1];
    if (!spaceId) return;
    const update = raw as { type?: string; job?: { id: string; status: string } };
    if (update.type === "job.updated" && update.job?.status === "failed") {
      const job = deps.job(spaceId, update.job.id);
      // A harness's own sub-agent that failed is told in its parent's run, not as a job of its own.
      if (job && !job.subagent) failed(spaceId, update.job.id, job);
    }
  });
}
