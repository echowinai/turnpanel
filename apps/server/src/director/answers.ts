import { type Job, jobTools, type Principal } from "@turnpanel/api";

/** What the answering rules need to know (director.md section 5). */
export interface DirectorAnswerDeps {
  /** The open request in the job, with when it was asked and the harness's own data; undefined once answered. */
  pending(
    spaceId: string,
    jobId: string,
    requestId: string,
  ):
    | {
        kind: "approval" | "question" | "elicitation";
        forPerson: string | null;
        createdAt: string;
        data: Record<string, unknown> | undefined;
      }
    | undefined;
  /** A job in the same space, for walking up to the job Director started. */
  job(spaceId: string, jobId: string): Job | undefined;
  /** How long the Director waits on the person's other jobs; null: it never answers them. */
  answerAfterMinutes(personId: string): number | null;
  /** Whether the person has that job open right now (the space's presence). */
  viewing(personId: string, spaceId: string, jobId: string): boolean;
  delegateJobDecisions?(personId: string): boolean;
  clock?: () => Date;
}

export type AnswerDecision =
  | { allowed: true; startedByDirector: boolean }
  | { allowed: false; code: "forbidden" | "conflict"; message: string };

/** Whether a job, or one it was started under, is one the person's Director started (director.md section 7). */
export function startedByDirector(job: Job, lookup: (jobId: string) => Job | undefined): boolean {
  const seen = new Set<string>();
  let current: Job | undefined = job;
  while (current && !seen.has(current.id)) {
    if (current.origin?.kind === "director") return true;
    seen.add(current.id);
    current = current.parentJobId ? lookup(current.parentJobId) : undefined;
  }
  return false;
}

const never = (message: string): AnswerDecision => ({ allowed: false, code: "forbidden", message });

/**
 * Whether a person's Director may answer one request now (director.md section 5): at once on jobs it started, after
 * `answerAfterMinutes` on the person's other jobs while they aren't looking at the job, and never what is the
 * person's alone. Refusals that are the person's carry `director_never` in the message's guidance.
 */
export function directorMayAnswer(
  deps: DirectorAnswerDeps,
  call: { principal: Principal; spaceId: string; job: Job; requestId: string; optionId?: string },
): AnswerDecision {
  const personId = call.principal.personId;
  if (!personId) return never("A Director acts for a person.");
  const pending = deps.pending(call.spaceId, call.job.id, call.requestId);
  // Nothing open: the job service says so in its own words.
  if (!pending) return { allowed: true, startedByDirector: false };
  if (
    pending.kind === "elicitation" &&
    pending.data?.server === "desktop" &&
    (pending.data.mode !== "form" || call.job.ownerId !== personId || !deps.delegateJobDecisions?.(personId))
  )
    return never("Leave desktop sharing to the owner unless they enabled Delegate job decisions.");
  if (call.job.id === call.principal.jobId || call.spaceId === call.principal.directorSpaceId) {
    if (pending.kind === "elicitation" && pending.data?.server === "terminal")
      return never("Only your person can approve your terminal command.");
    return never("Only your person can answer your own approvals and questions.");
  }
  if (pending.kind === "approval" && pending.data?.delegatedRead === true)
    return never("This approval was not verified as an allowed public read. Leave it for your person.");
  if (pending.kind === "approval" && call.optionId && Array.isArray(pending.data?.options)) {
    const selected = pending.data.options.filter((o) => o?.id === call.optionId);
    if (selected.length !== 1 || !["allow_once", "reject_once"].includes(selected[0].kind))
      return never("Only your person can remember an approval or choose an unrecognized option.");
  }
  if (pending.forPerson)
    return never(
      "This request is about your person's own secrets or sign-ins, so only they can answer it. Tell them it is waiting.",
    );
  if (pending.kind === "elicitation" && pending.data?.mode === "url")
    return never(
      "This asks your person to open a page outside TurnPanel, so only they can answer it. Tell them it is waiting.",
    );
  if (
    pending.kind === "approval" &&
    pending.data?.plan === true &&
    call.optionId &&
    jobTools.isHighRiskModeAnywhere(call.optionId)
  )
    return never(
      "That option carries on in a mode that runs without asking, which only your person can choose. Pick another option or leave it to them.",
    );
  const started = startedByDirector(call.job, (id) => deps.job(call.spaceId, id));
  if (started) return { allowed: true, startedByDirector: true };
  const wait = deps.answerAfterMinutes(personId);
  if (wait === null)
    return never(
      "Your person answers their own jobs' requests: answering them is turned off in Director settings. Tell them it is waiting.",
    );
  const now = (deps.clock ?? (() => new Date()))().getTime();
  const askedAt = Date.parse(pending.createdAt);
  const due = askedAt + wait * 60_000;
  if (Number.isFinite(askedAt) && now < due) {
    const minutes = Math.max(1, Math.ceil((due - now) / 60_000));
    return {
      allowed: false,
      code: "conflict",
      message: `Your person may still answer this themselves. You can answer it in ${minutes} minute${minutes === 1 ? "" : "s"} if it is still waiting.`,
    };
  }
  if (deps.viewing(personId, call.spaceId, call.job.id))
    return {
      allowed: false,
      code: "conflict",
      message: "Your person has this job open now, so leave this request to them.",
    };
  return { allowed: true, startedByDirector: false };
}
