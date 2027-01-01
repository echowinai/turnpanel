import {
  ApiError,
  type DirectorAnswer,
  findHarness,
  type Job,
  jobTools,
  type PermissionLevel,
  type PersonRef,
  type Principal,
  permissionModeOf,
} from "@turnpanel/api";
import type { PermissionAsk } from "../registry/director-rule.js";
import type { Database } from "../storage/database.js";
import type { DirectorSettings } from "./store.js";

/** The tool whose confirmations are consent for one job's permission mode (director.md section 5.2). */
export const MODE_TOOL = jobTools.jobsSetPermissionMode.name;

/** From changing nothing to never asking. A move down this list is narrower and needs no delegation. */
const RANK: Record<PermissionLevel, number> = { plan: 0, ask: 1, edits: 2, auto: 3, always: 4 };

const rankOf = (harness: string, mode: string): number | undefined => {
  const level = permissionModeOf(harness, mode)?.level;
  return level ? RANK[level] : undefined;
};

/** What decided a job's mode over time, oldest first. A harness switch sets the mode too. */
export interface ModeChange {
  kind: "job.permission_mode" | "job.harness";
  from: string | null;
  /** The Director that changed it; absent for the person's own choice. */
  director: DirectorAnswer | null;
  /** The confirmation the person allowed it with. */
  confirmRequestId: string | null;
}

export function modeChanges(db: Database, jobId: string): ModeChange[] {
  return db
    .all<{ kind: ModeChange["kind"]; data: string }>(
      "select kind, data from job_events where job_id = ? and kind in ('job.permission_mode', 'job.harness') order by seq",
      [jobId],
    )
    .map(({ kind, data }) => {
      const d = JSON.parse(data) as { from?: string; director?: DirectorAnswer; confirmRequestId?: string };
      return {
        kind,
        from: kind === "job.permission_mode" ? (d.from ?? null) : null,
        director: d.director ?? null,
        confirmRequestId: d.confirmRequestId ?? null,
      };
    });
}

/** Whether the mode in force was set through Director, so approvals that are the person's alone still wait. */
export const directorChoseMode = (changes: readonly ModeChange[]): boolean => !!changes.at(-1)?.director;

export type ModeDecision = { rule: jobTools.DirectorModeRule; why?: string };

const person = (why: string): ModeDecision => ({ rule: "person", why });

/**
 * What a person's Director may do about one mode of one job (director.md section 5.2). Decided on the job's own node
 * from the replicated settings, so turning delegation off, pausing or starting over holds there too.
 */
export function directorModeDecision(
  settings: Pick<DirectorSettings, "enabled" | "pausedReason" | "jobId" | "delegateJobDecisions"> | undefined,
  call: { principal: Principal; job: Job; changes: readonly ModeChange[]; mode: string },
): ModeDecision {
  const { principal, job, changes, mode } = call;
  if (!settings?.enabled || settings.pausedReason || !settings.jobId || settings.jobId !== principal.jobId)
    return person("This Director conversation isn't the person's current one.");
  if (
    !principal.personId ||
    job.ownerId !== principal.personId ||
    job.origin?.kind !== "director" ||
    job.origin.directorJobId !== settings.jobId
  )
    return person("Director can change the permission mode only of jobs it started in this conversation.");
  if (job.archivedAt) return person("This job is archived.");
  if (job.permissionMode === mode) return { rule: "allow" };
  const from = rankOf(job.harness, job.permissionMode);
  const to = rankOf(job.harness, mode);
  if (from === undefined || to === undefined)
    return person("TurnPanel can't compare these modes, so only the person can choose.");
  if (to < from) return { rule: "allow" };
  if (!settings.delegateJobDecisions) return person("The person hasn't turned on Delegate job decisions.");
  if (changes.some((c) => c.kind === "job.permission_mode" && !c.director))
    return person("The person set this job's mode themselves, so Director can only narrow it.");
  if (jobTools.isHighRiskModeAnywhere(mode)) return { rule: "ask_once" };
  return { rule: "allow" };
}

/**
 * The mode a job goes back to when its person turns Delegate job decisions off: the one in force before Director
 * widened it on that delegation alone. Undefined when there is nothing to take back. A mode the person allowed on a
 * card, or chose, is theirs and stays.
 */
export function modeWithoutDelegation(
  job: Pick<Job, "harness" | "permissionMode">,
  changes: readonly ModeChange[],
): string | undefined {
  let base: string | undefined;
  for (const change of [...changes].reverse()) {
    if (change.kind !== "job.permission_mode" || !change.director || change.confirmRequestId) break;
    if (change.from === null) break;
    base = change.from;
  }
  if (base === undefined) return undefined;
  const from = rankOf(job.harness, job.permissionMode);
  const to = rankOf(job.harness, base);
  return from !== undefined && to !== undefined && to < from ? base : undefined;
}

/** The jobs on this node whose widened mode rested on a delegation that is off now, put back (section 5.2). */
export async function restoreModes(
  space: {
    db: Database;
    jobs: {
      get(jobId: string): Job;
      setPermissionMode(
        jobId: string,
        mode: string,
        by: PersonRef,
        describe: {
          label: string;
          fromLabel?: string;
          byName?: string;
          director?: DirectorAnswer;
          archived?: boolean;
        },
      ): Promise<{ applies: "now" | "next_turn"; changed: boolean }>;
    };
  },
  personId: string,
  byName: string,
  done: (job: Job, to: string, applies: "now" | "next_turn") => void,
  failed: (error: unknown) => void,
): Promise<void> {
  const rows = space.db.all<{ id: string }>(
    `select id from jobs where owner_id = ? and json_extract(origin, '$.kind') = 'director'
       and exists (select 1 from job_events e where e.job_id = jobs.id and e.kind = 'job.permission_mode')`,
    [personId],
  );
  for (const { id } of rows) {
    try {
      const job = space.jobs.get(id);
      const to = modeWithoutDelegation(job, modeChanges(space.db, id));
      if (!to || job.origin?.kind !== "director") continue;
      const modes = findHarness(job.harness)?.permissionModes;
      const label = (mode: string) => modes?.find((m) => m.id === mode)?.label ?? mode;
      const { applies, changed } = await space.jobs.setPermissionMode(
        id,
        to,
        { type: "person", id: personId },
        {
          label: label(to),
          fromLabel: label(job.permissionMode),
          byName,
          director: { jobId: job.origin.directorJobId, reason: "Delegate job decisions was turned off." },
          archived: true,
        },
      );
      if (changed) done(job, to, applies);
    } catch (error) {
      failed(error);
    }
  }
}

/** What became of the card Director opened for a job's mode in this conversation, newest first. */
export function modeAsks(
  db: Database,
  directorJobId: string,
  jobId: string,
): { requestId: string; mode: string; from?: { harness: string; mode: string }; outcome: string | null }[] {
  return db
    .all<{ data: string; outcome: string | null }>(
      `select e.data, (
          select json_extract(r.data, '$.outcome') from job_events r
           where r.job_id = e.job_id and r.kind = 'request.resolved'
             and json_extract(r.data, '$.requestId') = json_extract(e.data, '$.requestId') limit 1) as outcome
         from job_events e
        where e.job_id = ? and e.kind = 'request.pending'
          and json_extract(e.data, '$.request.kind') = 'director_confirm'
          and json_extract(e.data, '$.request.tool') = ?
          and json_extract(e.data, '$.request.input.jobId') = ?
        order by e.seq desc`,
      [directorJobId, MODE_TOOL, jobId],
    )
    .map(({ data, outcome }) => {
      const e = JSON.parse(data) as {
        requestId: string;
        request: { input: { mode: string; from?: { harness: string; mode: string } } };
      };
      return {
        requestId: e.requestId,
        mode: e.request.input.mode,
        ...(e.request.input.from ? { from: e.request.input.from } : {}),
        outcome,
      };
    });
}

const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

const leave = (why: string) =>
  new ApiError(
    "forbidden",
    `${why} Don't ask again: leave it to your person, who can change it in the job.`,
    {
      reason: "director_never",
    },
  );

/**
 * Before the person is asked to let one job act without asking (director.md section 5.2): the job's own node says
 * whether the mode can be had at all, and this conversation's record says whether it was asked before. An older node
 * doesn't know `jobs.permissionOptions`, so nothing is asked about its jobs. The recorded input names the harness and
 * mode the person was shown.
 */
export async function prepareModeAsk(
  raw: unknown,
  deps: {
    options(jobId: string): Promise<jobTools.JobPermissionOptions>;
    asks(jobId: string): ReturnType<typeof modeAsks>;
    /** Withdraws an open card that no longer describes the job. */
    withdraw(requestId: string): void;
  },
): Promise<{ input: unknown; summary: string; permission: PermissionAsk }> {
  const input = jobTools.jobsSetPermissionMode.input.parse(raw);
  if (!input.reason)
    throw new ApiError("invalid_input", "Say why in one sentence (reason): your person sees it on the card.");
  const now = await deps.options(input.jobId);
  const mode = now.modes.find((m) => m.id === input.mode);
  if (!mode)
    throw leave(
      `${now.harnessLabel} doesn't offer the mode "${clip(input.mode, 40)}" here, or an admin turned it off.`,
    );
  if (now.mode === mode.id) throw new ApiError("conflict", `This job is already in ${mode.label}.`);
  if (now.applies === "new_job_only") throw leave("This job's harness can't change its mode once started.");
  if (mode.director !== "ask_once" && mode.director !== "allow")
    throw leave(mode.why ?? "Only your person can choose this mode.");
  const from = { harness: now.harness, mode: now.mode };
  for (const ask of deps.asks(input.jobId)) {
    if (ask.outcome === "approved" || ask.outcome === "declined")
      throw leave(
        `Your person already ${ask.outcome === "approved" ? "allowed" : "declined"} a mode for this job once.`,
      );
    if (ask.outcome) continue;
    const current = ask.from?.harness === from.harness && ask.from.mode === from.mode;
    if (current)
      throw new ApiError(
        "confirmation_pending",
        "Your person already has a card for this job. You hear the result when they answer.",
        { requestId: ask.requestId },
      );
    deps.withdraw(ask.requestId);
  }
  const title = now.title ? clip(now.title, 80) : "this job";
  return {
    input: { jobId: input.jobId, mode: input.mode, reason: input.reason, from },
    summary: `Use ${mode.label} for "${title}"`,
    permission: {
      jobId: now.jobId,
      title: now.title ? title : null,
      harnessLabel: now.harnessLabel,
      fromLabel: now.modes.find((m) => m.id === now.mode)?.label ?? now.mode,
      toLabel: mode.label,
      description: mode.description,
      unrestricted: mode.unrestricted,
      reason: input.reason,
    },
  };
}

/** Why a recorded mode card no longer fits its job, when the person allows it. */
export async function modeAskProblem(
  raw: unknown,
  options: (jobId: string) => Promise<jobTools.JobPermissionOptions>,
): Promise<string | undefined> {
  const input = jobTools.jobsSetPermissionMode.input.safeParse(raw);
  if (!input.success || !input.data.from) return "This card doesn't say which job state it was for.";
  let now: jobTools.JobPermissionOptions;
  try {
    now = await options(input.data.jobId);
  } catch (error) {
    const { code } = ApiError.from(error);
    if (code === "not_found" || code === "forbidden") return "The job isn't there any more.";
    throw error;
  }
  if (now.harness !== input.data.from.harness || now.mode !== input.data.from.mode)
    return "The job's harness or permission mode changed since Director asked.";
  const mode = now.modes.find((m) => m.id === input.data.mode);
  if (!mode) return "This mode isn't available for the job any more.";
  if (mode.director !== "ask_once" && mode.director !== "allow")
    return mode.why ?? "Director can't change this job's mode any more.";
  return undefined;
}

/**
 * One line for Director when a job it started keeps asking: the modes that would stop it, and what each takes. Said
 * on the second approval and then on every tenth, so the hint never costs more than it saves.
 */
export function quieterModes(
  settings: Parameters<typeof directorModeDecision>[0],
  job: Job,
  facts: { approvals: number; changes: readonly ModeChange[]; asked: boolean; alwaysAllowed: boolean },
): string | undefined {
  if (facts.approvals !== 2 && (facts.approvals === 0 || facts.approvals % 10 !== 0)) return undefined;
  const from = rankOf(job.harness, job.permissionMode);
  if (from === undefined || !settings?.jobId) return undefined;
  const principal = { caller: "director", personId: job.ownerId, jobId: settings.jobId } as Principal;
  const choices = (findHarness(job.harness)?.permissionModes ?? []).flatMap((m) => {
    const to = rankOf(job.harness, m.id);
    if (to === undefined || to <= from || (m.risk === "high" && !facts.alwaysAllowed)) return [];
    const { rule } = directorModeDecision(settings, { principal, job, changes: facts.changes, mode: m.id });
    if (rule === "allow") return [`${m.id} ("${m.label}")`];
    return rule === "ask_once" && !facts.asked ? [`${m.id} ("${m.label}", asks your person once)`] : [];
  });
  return choices.length
    ? `It has asked for ${facts.approvals} approvals. If more routine ones are coming, choose the narrowest mode that covers them with jobs_setPermissionMode (space ${job.spaceId}, jobId ${job.id}, mode, and a reason): ${choices.join(", ")}.`
    : undefined;
}
