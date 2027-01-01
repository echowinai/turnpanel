import { createHash } from "node:crypto";
import {
  type ActorRef,
  ApiError,
  type DirectorAnswer,
  type ElicitationAction,
  elicitationFields,
  HARNESS_DEFAULT_MODEL,
  type HarnessCommand,
  type HelperEventKind,
  type HelperReport,
  harnessInputId,
  type harnessTools,
  hasReasoningMarkup,
  inheritedPermissionMode,
  injectSystemNote,
  isAlwaysAllow,
  isHarnessTurnInput,
  type Job,
  type JobEvent,
  type JobEventData,
  type JobEventDraft,
  type JobOrigin,
  type JobStatus,
  type JobTask,
  type jobTools,
  type ModelOptions,
  type NotifyParent,
  newId,
  normalizeToolName,
  type PersonRef,
  permissionModeOf,
  readSystemNote,
  type SystemNote,
  sameCommands,
  splitReasoning,
  USAGE_WAIT_TASK,
  type UserMessage,
  validateElicitation,
  withoutReasoning,
} from "@turnpanel/api";
import {
  ACTIONS_GUIDANCE,
  CLEANUP_GUIDANCE,
  FILES_GUIDANCE,
  NAMING_GUIDANCE,
  SKILLS_GUIDANCE,
  SPOKEN_REPLY_NOTE,
  SUBAGENT_GUIDANCE,
  SURFACES_GUIDANCE,
} from "../agent/guidance.js";
import { readTarget } from "../director/public-reads.js";
import type {
  HarnessAdapter,
  HarnessEvent,
  HarnessSession,
  JobLaunch,
  PastMessage,
  RequestAnswer,
  SubagentRef,
} from "../harnesses/types.js";
import type { BackgroundModel } from "../models/background.js";
import type { JobModelChoice } from "../models/job-model.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { type DraftRedactor, effectiveEvents, type JobEventStore, transcript } from "./event-store.js";
import {
  composeHelperMessage,
  cutResult,
  HELPER_REPORT_CODE,
  notifies,
  PENDING_REPORT_CODES,
  type PendingReport,
  PROGRESS_INTERVAL_MS,
  reportNotice,
  summarize,
  wakes,
} from "./helper-reports.js";
import {
  activityCursor,
  ftsQuery,
  LIVE_RANK_SQL,
  liveActivityCursor,
  parseActivityCursor,
  parseLiveActivityCursor,
} from "./job-search.js";
import { SPACE_OWNER } from "./space-owner.js";
import { heuristicTitle, normalizeTitle, suggestTitle, type TitleSource } from "./titles.js";

export interface JobSettings {
  /** Where a job starts when it names no harness, and the model it uses when it names no model either. */
  defaultHarnessModel(): { harness: string; model: string | null; modelOptions?: ModelOptions };
  permissionMode(harness: string): string | undefined;
  /** How many jobs may run a turn at once; 0 means no limit, never "no jobs". */
  concurrentLimit(): number;
  /** Independent space-wide cap on TurnPanel sub-jobs. Absent or zero: unlimited. */
  maxSubagents?(): number;
  idleTimeoutMs(): number;
  /**
   * Whether a job whose account ran out continues by itself after automatic switching, and how many times in a row
   * (harnesses.md §6, "Continuing by itself"). Absent: it doesn't, as before.
   */
  autoContinue?(): { enabled: boolean; limit: number };
  /**
   * Whether a mode that acts without asking (Always allow) may be used: an organization or space admin can turn it
   * off (harnesses.md §7). Absent: it may.
   */
  alwaysAllow?(): boolean;
}

const ALWAYS_ALLOW_OFF =
  "Always allow is turned off in this space by an admin. Choose a mode that asks first.";

/** What automatic switching between a person's accounts did (harnesses.md §6, "Several accounts"). */
export type AccountSwitch =
  | {
      kind: "switched";
      label: string;
      from: string;
      to: string;
      /** The account now in use bills extra usage: a job doesn't continue on it by itself. */
      billsExtra?: boolean;
    }
  | {
      kind: "exhausted";
      label: string;
      accounts: string[];
      /** When the first of them is free again, as far as TurnPanel knows. */
      resumeAt?: string | null;
    };

/** Which of the owner's accounts: the one with the job's harness, or with GitHub. */
export type AccountService = "harness" | "github";

/** A person's several accounts, as a job sees them: switched only at safe points (a process start, a turn's end). */
export interface JobAccounts {
  /** Whether automatic switching is on for the owner's account, with another account to move to. */
  rotates(job: Job, service: AccountService): boolean;
  /**
   * The account the job used ran out of usage or hit a rate limit: move to the next, or say every one has.
   * `resetsAt` is when the harness said it resets; `continuing`, that the job carries on by itself if it can.
   */
  limited(
    job: Job,
    service: AccountService,
    opts?: { resetsAt?: string; continuing?: boolean },
  ): Promise<AccountSwitch | undefined>;
  /** A process of the job is about to start: switch from an account known to be out, and note which one it uses. */
  starting(job: Job): Promise<AccountSwitch[]>;
  /** For a job waiting for usage: null when it may go on now, else when the first account is free again. */
  nextFree?(job: Job): string | null;
  /** Whether the selected account may be resumed without unapproved extra charges. */
  mayResume?(job: Job): boolean;
  /** The job's harness account is billing extra usage (overage). */
  billsExtra?(job: Job): void;
  /** Someone's accounts with a service changed (a switch, one added, a limit marked): usage may be back. */
  onChange?(listener: (personId: string, service: string) => void): () => void;
}

/**
 * A turn failed because the account ran out of usage or hit a rate or usage limit. Each harness's adapter says so
 * with the code from the harness's own error or event (harnesses.md §6); other failures (sign-in, network, the
 * model's own errors) have codes of their own and never count.
 */
export function isUsageLimit(error: { code: string; message: string } | undefined): boolean {
  return error?.code === "rate_limited" || error?.code === "billing_error" || error?.code === "usage_limit";
}

/** GitHub's words when a token hit its rate limit, as git and gh print them. */
const GITHUB_LIMIT =
  /API rate limit exceeded|exceeded a secondary rate limit|secondary rate limit|rate limit exceeded for (user|installation)/i;

export interface JobServiceDeps {
  spaceId: string;
  db: Database;
  events: JobEventStore;
  hub: Hub;
  settings: JobSettings;
  adapter(id: string): HarnessAdapter | undefined;
  /** Everything about a launch that depends on the runtime, tokens and secrets. */
  launchFor(job: Job): Promise<Omit<JobLaunch, "resumeFrom">>;
  redactorFor?(job: Job): DraftRedactor | undefined;
  /** Space admins may answer any job's approvals (jobs.md §4). */
  isSpaceAdmin(personId: string): boolean;
  /** A turn failed because the person isn't signed in to the harness: record it (harnesses.md section 5). */
  signedOut?(personId: string, harness: string): void;
  /** The harness started (`problem` null) or didn't, for the Tools page's health of its install (harnesses.md §6). */
  harnessStarted?(harness: string, problem: string | null): void;
  /** The owner's several accounts and automatic switching between them. Absent: one account, never switched. */
  accounts?: JobAccounts;
  /** A brokered allowance read while several descendants run, even with no UI open. */
  checkUsage?(job: Job): Promise<void>;
  /**
   * The owner's account with the job's harness may have used some of its allowance: read it again (paced by the
   * usage tool), so open Usage widgets follow a turn's end without each of them asking (harnesses.md §9).
   */
  usageAfterTurn?(job: Job): Promise<void>;
  /** Starts loading a local model a job just chose, reporting progress for `model.loading`. Optional: tests have no models. */
  prewarm?(
    model: string,
    report: (e: { model: string; node: string; progress?: number; queuePosition?: number }) => void,
  ): Promise<void>;
  clock?: () => Date;
  /**
   * How long an approval in this job may wait before TurnPanel rejects it (jobs.md §4). Interactive
   * jobs return undefined and wait for a person indefinitely; automations may choose a limit.
   */
  approvalTimeoutMs?(job: Job): number | undefined;
  /** The model that suggests a title after a job's first turn (jobs.md section 3); undefined while there is none. */
  titleModel?(job: Job): BackgroundModel | undefined;
  /** Grace period between a stop request and killing the process (jobs.md §5). */
  stopGraceMs?: number;
  /**
   * Continue the jobs a TurnPanel restart cut off mid-turn by themselves (jobs.md section 6), instead of waiting for a
   * message. `endLeftovers` ends a job's harness processes the previous server left running (a space VM keeps them, and
   * a second harness must not resume the same session beside one); it throws while the space can't be reached yet and
   * is tried again until `waitMs` (5 minutes) runs out. Absent: a cut-off job waits for a message.
   */
  resumeAfterRestart?: { endLeftovers(job: Job): Promise<void>; waitMs?: number; retryMs?: number };
  /**
   * Ends every process of a job still running in its space (background commands the harness left behind), for a
   * takeover: nothing of the previous owner's may go on running in the job (jobs.md section 9).
   */
  endProcesses?(job: Job): Promise<void>;
  /**
   * The current Director job gets conversational guidance and pre-approved TurnPanel tools
   * (director.md sections 10 and 12). Absent for ordinary jobs.
   */
  publicRead?(person: string, space: string, job: string, url: string): DirectorAnswer | undefined;
  isDirectorJob?(job: Job): boolean;
  /**
   * Whether a job's model is one this space has, for harnesses that take any model (pi), and what stands in
   * when it isn't (jobs.md section 3, "A job's model"). Without it the model goes to the harness as stored.
   */
  chooseModel?(job: Job): Promise<JobModelChoice>;
  /** A person's name, for a helper's report of who can answer it. Absent: "its owner". */
  personName?(personId: string): string;
  /**
   * How long a parent's helper reports gather before they are delivered, so helpers finishing together arrive as one
   * message (jobs.md section 3, "Helpers report back"). Default 2 seconds.
   */
  helperBatchMs?: number;
}

export interface StartJob {
  owner: string;
  createdBy: ActorRef;
  message: UserMessage;
  harness?: string;
  model?: string;
  modelOptions?: ModelOptions;
  workdir?: string;
  permissionMode?: string;
  parentJobId?: string;
  title?: string;
  /** Set by the server from the caller (an app), never from a request's input. */
  origin?: JobOrigin;
  /** The job archives itself once it settles. */
  temporary?: boolean;
  /** What a sub-job reports to its parent by itself, and whether that wakes an idle parent (default "final", true). */
  notifyParent?: NotifyParent;
  wakeParent?: boolean;
  /**
   * `unknown` when a shared job token started it while several harness sub-agents ran and none could be told apart:
   * it was attached to the token's job, not necessarily the agent that asked (jobs.md section 3, ticket #138).
   */
  spawnedBy?: "unknown";
}

interface Turn {
  spoken?: boolean;
  turnId: string;
  messageId: string;
}

/** A sub-agent the job's harness runs, recorded as a read-only child job (jobs.md section 3). */
interface SubagentRun {
  jobId: string;
  /** The child's open turn; a later event for the sub-agent opens another. */
  turn: Turn | undefined;
}

interface Live {
  /** Re-arm only after the harness reports that it freed context. */
  directorContext?: "due" | "requested";
  session: HarnessSession;
  /** The harness's own sub-agents in this process, by the adapter's key. */
  subagents: Map<string, SubagentRun>;
  /** Child job ids by the parent call that runs them, so the call's row links to its child. */
  subagentCalls: Map<string, string>;
  /**
   * TurnPanel MCP tools a sub-agent has started but not ended yet (by the tool call id). Harness sub-agents share the
   * parent's job token, so the HTTP call that follows needs this to bind to the child (ticket #116).
   */
  pendingSelfTools: Map<string, PendingSelfTool>;
  turn: Turn | undefined;
  /** Messages sent while a turn ran, for harnesses that can't steer (jobs.md §3). */
  queue: { message: UserMessage; by: ActorRef }[];
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  stopTimer: ReturnType<typeof setTimeout> | undefined;
  closing: boolean;
  /** The permission mode changed to one the process can't take: end it after this turn (jobs.setPermissionMode). */
  restartAfterTurn?: boolean;
  /** GitHub's rate limit showed in this process's output and was acted on: once per process is enough. */
  githubLimited?: boolean;
  /** Calls whose output so far showed GitHub's rate limit; it counts if the call then fails. */
  githubSuspects: Set<string>;
}

/**
 * Tools that act on "this job" through a job token. On a shared MCP connection a harness sub-agent's call must not
 * hit the parent (ticket #116).
 */
export const SHARED_MCP_SELF_TOOLS = [
  "jobs.start",
  "jobs.setTitle",
  "jobs.setModel",
  "jobs.compact",
  "jobs.archive",
  "jobs.stop",
  "jobs.stopTask",
] as const;

export type SharedMcpSelfTool = (typeof SHARED_MCP_SELF_TOOLS)[number];

/**
 * The registry name of a TurnPanel "this job" tool as a harness reports the call: Claude Code lists it as
 * `mcp__turnpanel__jobs_setTitle`, Codex as `turnpanel.jobs_setTitle` (its MCP server, a dot, the tool); the
 * registry and HTTP API use dots.
 */
export function turnpanelToolName(raw: string): SharedMcpSelfTool | undefined {
  const identity = normalizeToolName(raw);
  return identity.source === "turnpanel" ? SHARED_MCP_SELF_TOOLS.find((t) => t === identity.id) : undefined;
}

export type SharedMcpCaller = { jobId: string } | { ignored: string };

/** Why a shared connection's call that would change the calling job was not applied, and what to do instead. */
export const AMBIGUOUS_CALLER =
  "Several harness sub-agents are running under this job and TurnPanel could not tell which conversation made this call, so it was ignored: it could have changed the parent job instead of the caller.";

/** A TurnPanel "this job" tool a conversation of the job has started, by the job of the conversation that called it. */
interface PendingSelfTool {
  childJobId: string;
  tool: string;
  /** The arguments the harness reported, to tell apart conversations calling the same tool at once. */
  input: unknown;
}

/**
 * Whether the call's input could be the pending call's: every argument the harness reported is in the input as
 * given. The registry may add defaults, so the input can hold more; a call reported without arguments fits any.
 */
function sameCallInput(reported: unknown, input: Record<string, unknown>): boolean {
  if (!reported || typeof reported !== "object" || Array.isArray(reported)) return true;
  return Object.entries(reported as Record<string, unknown>).every(
    ([key, value]) => JSON.stringify(input[key]) === JSON.stringify(value),
  );
}

interface JobRow {
  id: string;
  title: string | null;
  harness: string;
  model: string | null;
  model_options?: string | null;
  owner_id: string;
  created_by: string;
  status: JobStatus;
  resumes_at?: string | null;
  parent_job_id: string | null;
  origin?: string | null;
  temporary?: number | null;
  tasks?: string | null;
  workdir: string | null;
  permission_mode: string | null;
  last_seq: number;
  harness_session: string | null;
  previous_owners?: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const MAX_CRASHES = 3;
/** The statuses a job rests in once its turn is over (a temporary job archives itself in these). */
const SETTLED: ReadonlySet<JobStatus> = new Set<JobStatus>(["idle", "failed", "interrupted"]);
/** How long after a wake-up was due its job still keeps its harness process for it. */
const WAKEUP_GRACE_MS = 5 * 60_000;

/** The most background tasks a job lists (running ones always stay). */
const MAX_TASKS = 10;

/** How much of a transcript a harness without a session of its own gets (jobs.md section 3). */
const HISTORY_MESSAGES = 40;
const HISTORY_CHARS = 60_000;
const HISTORY_MESSAGE_CHARS = 8_000;
const HISTORY_TOOL_TITLES = 20;

/** The names a shared-credential `jobs.start` call has in a harness transcript. */
const JOBS_START_NAMES: ReadonlySet<string> = new Set([
  "jobs.start",
  "jobs_start",
  "mcp__turnpanel__jobs_start",
  "mcp__turnpanel__jobs.start",
]);
/** How many events a startup repair reads before it lets the server answer requests again. */
const REPAIR_PAGE = 500;

/** What a job a restart cut off is told when it continues by itself (jobs.md section 6). */
export const CONTINUE_AFTER_RESTART =
  "TurnPanel restarted while you were working on this, so your last turn was cut off partway. Continue from where you left off. Check the state of anything you were in the middle of (files, commands, background tasks) before doing it again.";

/**
 * What a job is told when it continues by itself after its account ran out of usage (harnesses.md §6, "Continuing by
 * itself"). Its last tool call may have been cut off, so it checks before doing anything again.
 */
export const CONTINUE_AFTER_LIMIT =
  "Your last turn was cut off because the account ran out of usage, and TurnPanel has moved this job to an account with usage left (or waited until usage came back). Continue from where you left off, without repeating work that is already done. Your last tool call may not have finished: check the state of anything you were in the middle of (files, commands, background tasks) before doing it again.";

/**
 * Backoff for checks without a reliable reset. The last interval repeats while accounts remain limited.
 */
const USAGE_WAIT_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000, 2 * 60 * 60_000];
/** setTimeout's longest delay. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What a job that was busy when someone took it over is told as it continues under them (jobs.md section 9). */
export function continueAfterTakeover(name: string | undefined): string {
  return `${name ?? "Someone else"} took over this job, so your last turn was stopped partway and you now run on their accounts (harness sign-in, GitHub and secrets). Continue from where you left off. Check the state of anything you were in the middle of (files, commands, background tasks) before doing it again, and say so if something needs an account they haven't connected.`;
}

/** The job's model isn't set up here and nothing can stand in: the person picks one. Not a crash. */
class ModelMissing extends ApiError {}

/** What a fork copies from the source's history: the conversation, not its bookkeeping (jobs.md section 5b). */
const FORKED_KINDS: ReadonlySet<string> = new Set([
  "turn.started",
  "turn.ended",
  "message.user",
  "message.assistant",
  "steer.user",
  "system.note",
  "thinking",
  "tool.started",
  "tool.output",
  "tool.ended",
  "approval.requested",
  "approval.resolved",
  "question.asked",
  "question.answered",
  "elicitation.requested",
  "elicitation.resolved",
  "surface.shown",
  "surface.updated",
  "surface.result",
  "plan.updated",
  "notice",
  "error",
]);

/**
 * The lifecycle of every job in one space (jobs.md). The only code that
 * changes a job's status; harness adapters only report what happened.
 */
export class JobService {
  private readonly live = new Map<string, Live>();
  /**
   * Approvals the job service is answering itself in the job's mode (`autoAllow`), keyed `<jobId>:<approvalId>`:
   * each settles to whether it was allowed, so a notification waits for that and is sent only if a person must answer.
   */
  private readonly autoAllows = new Map<string, Promise<boolean>>();
  /** The slash commands each harness last reported in this space (`commands`). */
  private readonly lastCommands = new Map<string, { commands: HarnessCommand[]; at: string }>();
  private readonly crashes = new Map<string, number>();
  /**
   * Jobs whose harness ended mid-turn or with an error. Its process may still be running in the space (the
   * connection to it was lost, not the process), so it is ended before another harness resumes the same session.
   */
  private readonly strays = new Set<string>();
  private readonly reportingHelpers = new Set<string>();
  private readonly stoppingTurns = new WeakSet<Turn>();
  /** Jobs whose harness is being started, with the messages that came in meanwhile; they go after the first turn. */
  private readonly launching = new Map<string, { message: UserMessage; by: ActorRef }[]>();
  /** Jobs whose process was still starting when its owner signed in again: it restarts once it is up. */
  private readonly restartWhenStarted = new Set<string>();
  /** Jobs whose process was restarted after a refused sign-in and hasn't had a turn done or a new sign-in since. */
  private readonly authRestarted = new Set<string>();
  /** Jobs stopped while their harness was starting: their turn ends as soon as it has started. */
  private readonly stopWhenStarted = new Set<string>();
  private readonly approvalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Elicitations TurnPanel asks itself, for an integration's MCP server (integrations.md, "What a server asks of a
   * person"): answered here, not by the harness, so they work whatever the harness supports.
   */
  private readonly asks = new Map<
    string,
    (answer: { action: ElicitationAction; content?: Record<string, unknown> }) => void
  >();
  /** Jobs whose account is being switched after a usage limit: they carry on by themselves, or say why not. */
  private readonly switching = new Set<string>();
  /** Jobs waiting for usage (every account out), with who continues them and how many checks they waited. */
  private readonly usageWaits = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; by: ActorRef; checks: number }
  >();
  /** How many times in a row each job continued by itself after a usage limit; a turn that ends well clears it. */
  private readonly autoContinued = new Map<string, number>();
  private readonly clock: () => Date;
  private readonly stopGraceMs: number;
  private paused = false;
  private usageMonitor: ReturnType<typeof setInterval> | undefined;
  private checkingUsage = false;

  constructor(private readonly deps: JobServiceDeps) {
    this.clock = deps.clock ?? (() => new Date());
    this.stopGraceMs = deps.stopGraceMs ?? 10_000;
    this.recoverAfterRestart();
    // Reports a stopped server didn't deliver wake their parents now (jobs.md section 3, "Helpers report back").
    if (deps.resumeAfterRestart) queueMicrotask(() => this.wakeAfterRestart());
    if (deps.checkUsage) {
      this.usageMonitor = setInterval(() => void this.checkUsageBurn().catch(() => {}), 60_000);
      this.usageMonitor.unref?.();
    }
    deps.accounts?.onChange?.((personId, service) => this.usageMayBeBack(personId, service));
  }

  /**
   * A new service has no processes, so a job the store still shows as busy (TurnPanel stopped mid-turn, or while
   * the job waited for a slot) is left as it was cut off: its open turn ends as interrupted, open questions are
   * cancelled, and a message continues it (jobs.md section 6). Without this a stale "queued" job swallowed messages.
   */
  private recoverAfterRestart(): void {
    const busy = this.deps.db.all<JobRow>(
      "select * from jobs where status in ('queued', 'starting', 'running', 'waiting')",
    );
    const cutOff: { jobId: string; by: ActorRef | undefined }[] = [];
    // Whatever process ran a job's background tasks went with the old server.
    for (const row of this.deps.db.all<JobRow>("select * from jobs where tasks is not null")) {
      this.settleTasks(row.id);
    }
    for (const row of busy) {
      const job = this.toJob(row);
      const open = this.deps.db.get<{ turn_id: string | null }>(
        `select turn_id from job_events where job_id = ? and kind = 'turn.started'
           and turn_id not in (select turn_id from job_events where job_id = ? and kind = 'turn.ended' and turn_id is not null)
         order by seq desc limit 1`,
        [job.id, job.id],
      );
      this.cancelPending(job, "cancelled");
      if (open?.turn_id) {
        // After the constructor: a report asks for the harness adapters, which need this service to exist (a space's
        // context builds them from it). Asked for here, every start recursed until the stack ran out (2026-11-12).
        queueMicrotask(() =>
          this.reportHelperDeath(
            job,
            "TurnPanel restarted and the helper process was interrupted.",
            "stopped",
          ),
        );
        const by = this.resumableBy(job, open.turn_id);
        cutOff.push({ jobId: job.id, by });
        this.append(job, [
          { kind: "turn.ended", turnId: open.turn_id, data: { outcome: "interrupted" } },
          {
            kind: "notice",
            data: {
              level: "warning",
              code: "turn_interrupted",
              // A sub-agent's job takes no messages: its parent's harness ran it, and it went with that process.
              text: isSubagent(job)
                ? "TurnPanel restarted, so this sub-agent was cut off."
                : by
                  ? "TurnPanel restarted, so this turn was cut off. It continues by itself once the space is back."
                  : "TurnPanel restarted, so this turn was cut off. Send a message to continue.",
            },
          },
        ]);
      }
      this.setStatus(this.get(job.id), open?.turn_id ? "interrupted" : "idle", "restarted");
    }
    this.rearmUsageWaits();
    // After the constructor, so whoever made this service has it before a turn starts.
    if (cutOff.length > 0 && this.deps.resumeAfterRestart)
      queueMicrotask(() => void this.resumeCutOff(cutOff));
  }

  /**
   * Who continues a job a restart cut off: the one who started its turn, or undefined when it waits for a message
   * instead. A sub-agent's parent runs it again; a temporary or archived job is done with; and a turn that was itself
   * the continuation of an earlier one (TurnPanel went down again during it) is left for a person, so a server that
   * keeps crashing can't keep restarting the work.
   */
  private resumableBy(job: Job, turnId: string): ActorRef | undefined {
    if (!this.deps.resumeAfterRestart || isSubagent(job) || job.temporary || job.archivedAt) return undefined;
    const started = this.deps.db.get<{ seq: number; by: string | null }>(
      "select seq, json_extract(data, '$.by') as by from job_events where job_id = ? and turn_id = ? and kind = 'turn.started' order by seq limit 1",
      [job.id, turnId],
    );
    if (!started?.by) return undefined;
    const continued = this.deps.db.get<{ n: number }>(
      `select count(*) as n from job_events where job_id = ? and kind = 'notice'
         and json_extract(data, '$.code') = 'continuing_after_restart' and seq < ?
         and seq > coalesce((select max(seq) from job_events where job_id = ? and kind = 'turn.ended' and seq < ?), 0)`,
      [job.id, started.seq, job.id, started.seq],
    );
    if (continued && continued.n > 0) return undefined;
    return JSON.parse(started.by) as ActorRef;
  }

  /**
   * Ends what the previous server left running for each cut-off job, once its space can be reached, then sends each
   * one that may continue a message to carry on (jobs.md section 6). A job a person continued, stopped or archived
   * meanwhile is theirs; one whose space doesn't come back in time waits for a message, and says so.
   */
  private async resumeCutOff(cutOff: { jobId: string; by: ActorRef | undefined }[]): Promise<void> {
    const resume = this.deps.resumeAfterRestart;
    if (!resume) return;
    const waitMs = resume.waitMs ?? 5 * 60_000;
    await Promise.all(
      cutOff.map(async ({ jobId, by }) => {
        const deadline = Date.now() + waitMs;
        let delay = resume.retryMs ?? 2_000;
        for (;;) {
          let job: Job;
          try {
            job = this.get(jobId);
          } catch {
            return; // deleted meanwhile
          }
          try {
            await resume.endLeftovers(job);
            break;
          } catch (err) {
            if (Date.now() + delay > deadline) {
              if (by && job.status === "interrupted")
                this.append(job, [
                  {
                    kind: "notice",
                    data: {
                      level: "warning",
                      code: "resume_failed",
                      text: `TurnPanel couldn't continue this after the restart (${(err as Error).message}). Send a message to continue.`,
                    },
                  },
                ]);
              return;
            }
            await new Promise((r) => setTimeout(r, delay));
            delay = Math.min(delay * 2, 30_000);
          }
        }
        if (!by) return;
        let job: Job;
        try {
          job = this.get(jobId);
        } catch {
          return;
        }
        if (job.status !== "interrupted" || job.archivedAt) return;
        this.append(job, [
          {
            kind: "notice",
            data: {
              level: "info",
              code: "continuing_after_restart",
              text: "Continuing where this left off before TurnPanel restarted.",
            },
          },
        ]);
        try {
          await this.send(
            jobId,
            this.agentMessage("space.restarted", "Resumed after a restart", CONTINUE_AFTER_RESTART),
            by,
            { background: true },
          );
        } catch (err) {
          this.append(this.get(jobId), [
            {
              kind: "notice",
              data: {
                level: "warning",
                code: "resume_failed",
                text: `TurnPanel couldn't continue this after the restart (${(err as Error).message}). Send a message to continue.`,
              },
            },
          ]);
        }
      }),
    );
  }

  // Reading

  hasDesktopGrant(jobId: string, owner: string, serviceId: string): boolean {
    return !!this.deps.db.get(
      "select id from jobs where id = ? and owner_id = ? and desktop_service_id = ? and archived_at is null",
      [jobId, owner, serviceId],
    );
  }

  grantDesktop(jobId: string, owner: string, serviceId: string): void {
    this.deps.db.run(
      "update jobs set desktop_service_id = ? where id = ? and owner_id = ? and archived_at is null",
      [serviceId, jobId, owner],
    );
  }

  /** A job's record; a job made before it had a permission mode (an imported one) is in the space's default. */
  private toJob(row: JobRow): Job {
    const job = toJob(row, this.deps.spaceId);
    if (row.permission_mode) return job;
    return {
      ...job,
      permissionMode: this.spaceMode(row.harness) ?? job.permissionMode,
    };
  }

  /** Whether Always allow may be used in this space now (harnesses.md §7): neither the organization nor the space turned it off. */
  alwaysAllowed(): boolean {
    return this.deps.settings.alwaysAllow?.() !== false;
  }

  /**
   * The mode a job on `harness` starts in when nobody chose one: the space's, or the harness's safest when the
   * space has none or its choice is Always allow and an admin has turned that off.
   */
  private spaceMode(harness: string): string | undefined {
    const fallback = this.deps.adapter(harness)?.defaultPermissionMode;
    const chosen = this.deps.settings.permissionMode(harness);
    if (!chosen || (isAlwaysAllow(harness, chosen) && !this.alwaysAllowed())) return fallback;
    return chosen;
  }

  activeTurnId(jobId: string): string | undefined {
    const live = this.live.get(jobId);
    return live?.turn && !live.closing && !this.stoppingTurns.has(live.turn) ? live.turn.turnId : undefined;
  }

  get(jobId: string): Job {
    const row = this.deps.db.get<JobRow>("select * from jobs where id = ?", [jobId]);
    if (!row) throw new ApiError("not_found", "That job doesn't exist in this space.");
    return this.toJob(row);
  }

  list(opts: {
    includeArchived: boolean;
    archivedOnly?: boolean;
    includeSuperseded?: boolean;
    parentJobId?: string;
    descendants?: boolean;
    appIds?: string[];
    excludeAppIds?: string[];
    ownerId?: string;
    ids?: string[];
    order?: "created" | "activity";
    cursor?: string;
    limit: number;
  }): {
    items: Job[];
    next: string | null;
  } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.ids) {
      where.push(opts.ids.length ? `id in (${opts.ids.map(() => "?").join(", ")})` : "0");
      params.push(...opts.ids);
    }
    if (opts.archivedOnly) where.push("archived_at is not null");
    else if (!opts.includeArchived) where.push("archived_at is null");
    if (opts.ownerId) {
      where.push("owner_id = ?");
      params.push(opts.ownerId);
    }
    // An app's work is the jobs it started and everything under them, down to a job another app started (that one
    // is the other app's), as `ancestorAppId` reads it. Filtering here, before the limit, keeps app jobs from
    // taking the page's room (an app that starts many jobs once hid every other job past the first 50).
    const appWork = (ids: string[]) => {
      params.push(...ids);
      return `id in (with recursive work(id) as (
          select id from jobs where json_extract(origin, '$.kind') = 'app'
            and json_extract(origin, '$.appId') in (${ids.map(() => "?").join(", ")})
          union
          select j.id from jobs j join work w on j.parent_job_id = w.id
            where json_extract(j.origin, '$.kind') is not 'app'
        ) select id from work)`;
    };
    if (opts.appIds) where.push(opts.appIds.length ? appWork(opts.appIds) : "0");
    if (opts.excludeAppIds?.length) where.push(`not ${appWork(opts.excludeAppIds)}`);
    if (!opts.includeSuperseded) where.push("status != 'superseded'");
    if (opts.parentJobId) {
      where.push(
        opts.descendants
          ? `id in (with recursive tree(id) as (select id from jobs where parent_job_id = ? union select j.id from jobs j join tree t on j.parent_job_id = t.id) select id from tree)`
          : "parent_job_id = ?",
      );
      params.push(opts.parentJobId);
    }
    // Activity order is the one the job lists show (live work, then latest activity), so a job created long ago
    // but busy today is on the first page rather than past the newest-created 50 (ticket #221).
    const byActivity = opts.order === "activity";
    if (opts.cursor && byActivity) {
      const at = parseLiveActivityCursor(opts.cursor);
      if (!at) throw new ApiError("invalid_input", "That cursor isn't valid. Start again without one.");
      where.push(
        `(${LIVE_RANK_SQL} > ? or (${LIVE_RANK_SQL} = ? and (updated_at < ? or (updated_at = ? and id < ?))))`,
      );
      params.push(at.rank, at.rank, at.at, at.at, at.id);
    } else if (opts.cursor) {
      where.push("id < ?");
      params.push(opts.cursor);
    }
    const order = byActivity ? `${LIVE_RANK_SQL}, updated_at desc, id desc` : "id desc";
    const rows = this.deps.db.all<JobRow>(
      `select * from jobs ${where.length ? `where ${where.join(" and ")}` : ""} order by ${order} limit ${opts.limit + 1}`,
      params,
    );
    const items = this.withAncestorApps(rows.slice(0, opts.limit).map((r) => this.toJob(r)));
    const last = items.at(-1);
    const next = rows.length > opts.limit && last ? (byActivity ? liveActivityCursor(last) : last.id) : null;
    return { items, next };
  }

  /** Jobs by most recent activity (updated_at), newest first; the cursor is the last job's `activityCursor`. */
  recent(opts: { includeArchived: boolean; cursor?: string; limit: number }): {
    items: Job[];
    next: string | null;
  } {
    const where: string[] = [];
    const params: string[] = [];
    if (!opts.includeArchived) where.push("archived_at is null");
    where.push("status != 'superseded'");
    if (opts.cursor) {
      const at = parseActivityCursor(opts.cursor);
      if (!at) throw new ApiError("invalid_input", "That cursor isn't valid. Start again without one.");
      where.push("(updated_at < ? or (updated_at = ? and id < ?))");
      params.push(at.at, at.at, at.id);
    }
    const rows = this.deps.db.all<JobRow>(
      `select * from jobs ${where.length ? `where ${where.join(" and ")}` : ""} order by updated_at desc, id desc limit ${opts.limit + 1}`,
      params,
    );
    const items = this.withAncestorApps(rows.slice(0, opts.limit).map((r) => this.toJob(r)));
    const last = items.at(-1);
    return { items, next: rows.length > opts.limit && last ? activityCursor(last) : null };
  }

  /**
   * Marks each child job with the app whose job it descends from (`ancestorAppId`), walking `parent_job_id` up in
   * one query, so a list knows a sub-agent of an app's job is app work even when the parent is not in the page.
   */
  private withAncestorApps(items: Job[]): Job[] {
    const children = items.filter((j) => j.parentJobId && j.origin?.kind !== "app");
    if (children.length === 0) return items;
    const rows = this.deps.db.all<{ id: string; app_id: string }>(
      `with recursive up(id, parent, depth) as (
         select id, parent_job_id, 0 from jobs where id in (${children.map(() => "?").join(", ")})
         union all
         select up.id, j.parent_job_id, up.depth + 1 from up join jobs j on j.id = up.parent
         where up.depth < 32 and json_extract(j.origin, '$.kind') is not 'app'
       )
       select up.id as id, json_extract(j.origin, '$.appId') as app_id
       from up join jobs j on j.id = up.parent
       where json_extract(j.origin, '$.kind') = 'app'`,
      children.map((j) => j.id),
    );
    if (rows.length === 0) return items;
    const appOf = new Map(rows.map((r) => [r.id, r.app_id]));
    return items.map((j) => {
      const appId = appOf.get(j.id);
      return appId ? { ...j, ancestorAppId: appId } : j;
    });
  }

  /** Best match first, one hit per job, over titles and message text (job_search, migration 0006). */
  search(query: string, limit: number): jobTools.JobSearchHit[] {
    const match = ftsQuery(query);
    if (!match) return [];
    // A window over the FTS scan keeps each job's best hit; bm25 and snippet must be read in the scan's own query.
    const rows = this.deps.db.all<JobRow & { hit_kind: string; snip: string; rank: number }>(
      `with hits as (
         select job_id, kind, snippet(job_search, 2, '', '', '…', 16) as snip, bm25(job_search) as rank
         from job_search where job_search match ?
       ), best as (
         select job_id, kind, snip, rank, row_number() over (partition by job_id order by rank) as n from hits
       )
       select j.*, b.kind as hit_kind, b.snip, b.rank
       from best b join jobs j on j.id = b.job_id
       where b.n = 1 and j.status != 'superseded'
       order by b.rank, j.updated_at desc, j.id desc
       limit ?`,
      [match, limit],
    );
    return rows.map((r) => ({
      job: this.toJob(r),
      spaceId: this.deps.spaceId,
      snippet: r.snip.replace(/\s+/g, " ").trim(),
      matchedIn: r.hit_kind === "title" ? "title" : "message",
      rank: r.rank,
    }));
  }

  // Pausing, for moving the space to another node (cluster.md section 6)

  /** While paused no new job or turn starts; running turns are not touched. */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  /** How many jobs have a turn in progress. */
  runningTurns(): number {
    let n = 0;
    for (const live of this.live.values()) if (live.turn) n += 1;
    return n;
  }

  private assertNotPaused(): void {
    if (this.paused) {
      throw new ApiError(
        "unavailable",
        "This space is being moved to another node, so new work waits. Try again in a minute.",
      );
    }
  }

  // Starting and messaging

  /** `background`: answer once the message is recorded, with the harness still starting (see `beginTurn`). */
  async start(input: StartJob, opts: { background?: boolean } = {}): Promise<Job> {
    if (input.parentJobId && this.moving.has(input.parentJobId))
      throw new ApiError("conflict", "The parent job is moving. Wait for it to finish.");
    this.assertNotPaused();
    const fallback = this.deps.settings.defaultHarnessModel();
    const harness = input.harness ?? fallback.harness;
    // The default model belongs to the default harness: a job on another harness starts on that harness's own.
    const byDefault = input.model === undefined && fallback.harness === harness ? fallback : undefined;
    const model = input.model ?? byDefault?.model ?? undefined;
    const modelOptions = input.modelOptions ?? byDefault?.modelOptions;
    const adapter = this.deps.adapter(harness);
    if (!adapter) {
      throw new ApiError(
        "invalid_input",
        `${harness} isn't installed in this space. Install it from the Tools page first.`,
      );
    }
    if (input.parentJobId) this.get(input.parentJobId);
    const now = this.now();
    const id = newId("job");
    const title = input.title ?? heuristicTitle(input.message.text);
    if (input.permissionMode && isAlwaysAllow(harness, input.permissionMode) && !this.alwaysAllowed())
      throw new ApiError("forbidden", ALWAYS_ALLOW_OFF);
    const permissionMode =
      input.permissionMode ??
      this.inheritedMode(input.parentJobId, harness) ??
      this.spaceMode(harness) ??
      adapter.defaultPermissionMode;
    this.deps.db.run(
      `insert into jobs (id, title, title_source, harness, model, owner_id, created_by, status, parent_job_id, workdir, permission_mode, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      [
        id,
        title,
        input.title ? "manual" : "first_line",
        harness,
        model ?? null,
        input.owner,
        JSON.stringify(input.createdBy),
        input.parentJobId ?? null,
        input.workdir ?? "/work",
        permissionMode,
        now,
        now,
      ],
    );
    if (input.origin) {
      this.deps.db.run("update jobs set origin = ? where id = ?", [JSON.stringify(input.origin), id]);
    }
    if (input.temporary) this.deps.db.run("update jobs set temporary = 1 where id = ?", [id]);
    if (modelOptions && Object.keys(modelOptions).length > 0) {
      this.deps.db.run("update jobs set model_options = ? where id = ?", [JSON.stringify(modelOptions), id]);
    }
    const job = this.get(id);
    this.append(job, [
      {
        kind: "job.created",
        data: {
          harness,
          model,
          ...(modelOptions ? { modelOptions } : {}),
          createdBy: input.createdBy,
          title,
          parentJobId: input.parentJobId,
          ...(input.origin ? { origin: input.origin } : {}),
          ...(input.temporary ? { temporary: true } : {}),
          ...(input.parentJobId && input.notifyParent ? { notifyParent: input.notifyParent } : {}),
          ...(input.parentJobId && input.wakeParent !== undefined ? { wakeParent: input.wakeParent } : {}),
          ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
        },
      },
    ]);
    this.publishSummary(job);
    await this.beginTurn(job, input.message, input.createdBy, opts);
    return this.get(id);
  }

  private readonly moving = new Set<string>();

  /** Reserve the whole tree before yielding, so no new turn can race a transfer. */
  async reserveMove<T>(ids: string[], run: () => Promise<T>): Promise<T> {
    for (const id of ids) {
      const job = this.get(id);
      if (
        this.moving.has(id) ||
        this.launching.has(id) ||
        this.live.get(id)?.turn ||
        this.waiting.some((w) => w.jobId === id) ||
        ["queued", "starting", "running", "waiting", "paused_usage_limit"].includes(job.status)
      )
        throw new ApiError(
          "conflict",
          "Stop the current turn and its helpers, or wait for them to finish, before moving this job.",
        );
    }
    for (const id of ids) this.moving.add(id);
    try {
      return await run();
    } finally {
      for (const id of ids) this.moving.delete(id);
    }
  }

  /** The same fork boundary used by archiving and helper reporting also governs moves. */
  moveTree(jobId: string): Job[] {
    const root = this.get(jobId);
    if (root.parentJobId && !this.isFork(jobId))
      throw new ApiError("conflict", "Move the parent job to bring its helpers along.");
    return [root, ...this.subAgentIds(jobId).map((id) => this.get(id))];
  }

  /** Called after validating the move request, with its tree still reserved. */
  async prepareMove(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (!this.moving.has(id)) throw new Error("Reserve the job before preparing its move.");
      await this.closeProcess(id);
      // A stopped source runtime may no longer have a guest. No session or process is carried to the target.
      await this.deps.endProcesses?.(this.get(id)).catch(() => {});
    }
  }

  /** Track spoken steers so forwarded messages leave pending prompts open. */
  isSpokenTurn(jobId: string): boolean {
    return this.live.get(jobId)?.turn?.spoken === true;
  }

  async send(
    jobId: string,
    message: UserMessage,
    by: ActorRef,
    opts: {
      background?: boolean;
      spoken?: boolean;
      /** A forwarded instruction must not dismiss prompts or create a new voice transcript. */
      fromSpokenDirector?: boolean;
      voiceView?: import("@turnpanel/api/voice-live").VoiceView;
      voiceAlert?: string;
    } = {},
  ): Promise<"turn" | "steer" | "queued"> {
    if (this.moving.has(jobId))
      throw new ApiError("conflict", "This job is moving. Wait until the move finishes.");
    let job = this.get(jobId);
    this.refuseSubagent(job, "send it messages");
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to continue.");
    if (job.status === "failed") this.crashes.delete(jobId);
    if (
      job.status === "paused_usage_limit" &&
      this.usageChildren(job.id).some(isSubagent) &&
      !message.text.includes(CONTINUE_AFTER_LIMIT)
    ) {
      const note: SystemNote = {
        noteId: newId("message"),
        kind: "usage.resumed",
        summary: "Resuming sub-agents after a usage limit",
        agentText: this.usageContinuation(job),
      };
      this.turnNotes.set(message, note);
    }
    if (opts.spoken) {
      const earlier = this.turnNotes.get(message);
      this.turnNotes.set(message, {
        noteId: newId("message"),
        kind: "voice.spoken",
        summary: "Spoken message",
        agentText: [
          earlier?.agentText,
          SPOKEN_REPLY_NOTE,
          opts.voiceView &&
            `Visible job when speech ended: ${opts.voiceView.jobId} in ${opts.voiceView.spaceId}. Verify access and status before referring to it.`,
          opts.voiceAlert &&
            `Last spoken Inbox alert: ${opts.voiceAlert}. Check the current notification before answering.`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      });
    }
    // A message to a job waiting for usage goes now, instead of the wait.
    if (this.usageWaits.has(jobId)) {
      this.endUsageWait(jobId, "stopped");
      job = this.get(jobId);
    }
    const live = this.live.get(jobId);
    if (!live?.turn) this.assertNotPaused();
    if (live?.turn) {
      const adapter = this.deps.adapter(job.harness);
      if (adapter?.capabilities.steering && live.session.steer) {
        if (opts.spoken) live.turn.spoken = true;
        if (!opts.spoken && !opts.fromSpokenDirector && !readSystemNote(message.text))
          await this.declineQuestions(job, live, by);
        const messageId = newId("message");
        const continuation = this.turnNotes.get(message);
        this.append(job, [
          {
            kind: "steer.user",
            turnId: live.turn.turnId,
            data: {
              messageId,
              text: message.text,
              ...(message.attachments.length ? { attachments: message.attachments } : {}),
            },
          },
          ...(continuation
            ? [
                {
                  kind: "system.note" as const,
                  turnId: live.turn.turnId,
                  data: { ...continuation, input: "context" as const, messageId },
                },
              ]
            : []),
        ]);
        const delivered = this.withTurnNotes(message);
        await live.session.steer(delivered, { turnId: live.turn.turnId, messageId });
        return "steer";
      }
      live.queue.push({ message, by });
      // The message is named on the notice, with the id its turn will record it under, so everyone watching the job
      // sees it waiting (a parent agent's message to its helper too), not only the tab that sent it.
      const queuedId = newId("message");
      this.queuedIds.set(message, queuedId);
      this.append(job, [
        {
          kind: "notice",
          turnId: live.turn.turnId,
          data: {
            level: "info",
            code: "message_queued",
            text: "This harness can't take messages mid-turn, so yours will be sent when this turn ends.",
            ...(readSystemNote(message.text) ? {} : { queued: { messageId: queuedId, text: message.text } }),
          },
        },
      ]);
      return "queued";
    }
    // The harness is still starting for an earlier message: a second message must not start a second process.
    const starting = this.launching.get(jobId);
    if (starting) {
      starting.push({ message, by });
      return "queued";
    }
    // Waiting for a free slot: the message waits with it. A job only marked queued, with nothing waiting for it
    // here, starts a turn now rather than dropping the message.
    if (job.status === "queued" && this.waiting.some((w) => w.jobId === jobId)) {
      this.waiting.push({ jobId, message, by });
      return "queued";
    }
    await this.beginTurn(job, message, by, opts);
    return "turn";
  }

  /**
   * Whether a message sent to this job still waits to be handed to its harness: behind the turn that is going, a
   * harness that is starting, or in the line for a free slot. A message is recorded in the transcript only once its
   * turn starts, so this is how a sender (an automation run) learns that a stop dropped it.
   */
  holdsMessage(jobId: string, message: UserMessage): boolean {
    return (
      Boolean(this.live.get(jobId)?.queue.some((q) => q.message === message)) ||
      Boolean(this.launching.get(jobId)?.some((q) => q.message === message)) ||
      this.waiting.some((w) => w.jobId === jobId && w.message === message)
    );
  }

  /**
   * `background`: answer once the message is recorded, with the harness still starting behind it (the UI, which
   * shows the job starting); a failure to start then ends that turn instead of being thrown.
   */
  private async beginTurn(
    job: Job,
    message: UserMessage,
    by: ActorRef,
    opts: { background?: boolean } = {},
  ): Promise<void> {
    if (this.moving.has(job.id)) throw new ApiError("conflict", "This job is moving. Wait for it to finish.");
    // One turn at a time: a message that arrives while one runs (two in the slot queue) waits behind it.
    const running = this.live.get(job.id);
    if (running?.turn) {
      running.queue.push({ message, by });
      return;
    }
    const starting = this.launching.get(job.id);
    if (starting) {
      starting.push({ message, by });
      return;
    }
    if (!this.hasFreeSlot(job.id)) {
      this.setStatus(job, "queued", "capacity");
      this.waiting.push({ jobId: job.id, message, by });
      this.append(job, [
        {
          kind: "notice",
          data: {
            level: "info",
            code: "queue_position",
            text: "Queued: waiting for a free slot",
          },
        },
      ]);
      return;
    }

    const systemNote = readSystemNote(message.text, newId("message"));
    if (systemNote) {
      const carried = this.wakeReports.get(message);
      const context = this.turnNotes.get(message);
      message = { ...message, text: injectSystemNote(systemNote) };
      if (carried) this.wakeReports.set(message, carried);
      if (context) this.turnNotes.set(message, context);
    }
    const turn: Turn = { turnId: newId("turn"), messageId: this.queuedIds.get(message) ?? newId("message") };
    const continuation = this.turnNotes.get(message);
    if (continuation?.kind === "voice.spoken") turn.spoken = true;
    this.dropEndedTasks(job);
    // The message is in the transcript before the harness starts, which can take a while.
    this.append(job, [
      { kind: "turn.started", turnId: turn.turnId, data: { by, messageId: turn.messageId } },
      {
        kind: "message.user",
        turnId: turn.turnId,
        data: { messageId: turn.messageId, text: message.text, attachments: message.attachments },
      },
      ...(continuation
        ? [
            {
              kind: "system.note" as const,
              turnId: turn.turnId,
              data: { ...continuation, input: "context" as const, messageId: turn.messageId },
            },
          ]
        : []),
    ]);
    const live = this.live.get(job.id);
    if (live) return this.sendTurn(job, live, message, turn);
    this.setStatus(job, "starting");
    this.launching.set(job.id, []);
    const started = this.launch(job, { sending: turn.messageId }, by).then(
      (launched) => this.sendTurn(job, launched, message, turn),
      (err) => this.launchFailed(job, turn, err),
    );
    if (!opts.background) return started;
    started.catch(() => {});
  }

  /** The harness didn't start: the turn ends failed with the reason, and messages queued behind it are named. */
  private launchFailed(job: Job, turn: Turn, err: unknown): never {
    const unsent = this.launching.get(job.id)?.length ?? 0;
    this.launching.delete(job.id);
    this.stopWhenStarted.delete(job.id);
    this.restartWhenStarted.delete(job.id);
    const label = this.deps.adapter(job.harness)?.label ?? job.harness;
    this.append(job, [
      ...(err instanceof Object && startFailures.has(err)
        ? [
            {
              kind: "notice" as const,
              turnId: turn.turnId,
              data: {
                level: "warning" as const,
                code: "harness_start_failed",
                text: `${label} didn't start. If it keeps happening, check it or reinstall it on the space's Tools page.`,
              },
            },
          ]
        : []),
      ...(unsent
        ? [
            {
              kind: "notice" as const,
              turnId: turn.turnId,
              data: {
                level: "warning" as const,
                code: "queued_not_sent",
                text:
                  unsent === 1
                    ? "The message queued behind this one wasn't sent. Send it again."
                    : `The ${unsent} messages queued behind this one weren't sent. Send them again.`,
              },
            },
          ]
        : []),
      // A missing model has its notice already, which says what to do.
      {
        kind: "turn.ended",
        turnId: turn.turnId,
        data:
          err instanceof ModelMissing ? { outcome: "failed" } : { outcome: "failed", error: errorOf(err) },
      },
    ]);
    this.reportHelperDeath(job, `Could not start or resume: ${errorOf(err).message}`);
    if (errorOf(err).code === "auth_required") this.deps.signedOut?.(job.ownerId, job.harness);
    if (err instanceof ModelMissing || isSandboxFailure(err)) {
      this.setStatus(this.get(job.id), "failed");
      this.admitWaiting();
    } else this.noteCrash(job, err);
    throw ApiError.from(err);
  }

  /** Hands a recorded turn to a running harness; messages that came while it started wait behind it. */
  private async sendTurn(job: Job, live: Live, message: UserMessage, turn: Turn): Promise<void> {
    this.clearIdle(live);
    live.turn = turn;
    live.queue.push(...(this.launching.get(job.id) ?? []));
    this.launching.delete(job.id);
    // Stopped while the harness was starting: the turn ends before anything is sent, and what the person queued
    // behind it goes next.
    if (this.stopWhenStarted.delete(job.id)) {
      this.endTurn(job, live, "stopped");
      return;
    }
    this.setStatus(job, "running");
    try {
      const current = () =>
        live.turn === turn &&
        !live.closing &&
        !this.stoppingTurns.has(turn) &&
        this.live.get(job.id) === live;
      await this.resumeHelpers(job, current);
      if (!current()) return;
      // A message that woke the job for its helpers carries their reports already; anything newer goes with it.
      const carried = this.wakeReports.get(message) ?? [];
      const reports = this.helperReports(job.id).filter(
        (r) => !carried.some((c) => c.job_id === r.job_id && c.seq === r.seq),
      );
      const promptText = this.withTurnNotes(message).text;
      const note = readSystemNote(promptText);
      const helperContext: SystemNote | undefined = reports.length
        ? {
            noteId: newId("message"),
            kind: "helper.delivered",
            summary: "Helpers reported back",
            agentText: composeHelperMessage(reports),
            input: "context",
            messageId: turn.messageId,
          }
        : undefined;
      const context = helperContext ? [helperContext] : [];
      // Events queued while the harness was launching (or unable to steer) can go in
      // the first available prompt. Never overtake a person or a different kind of note.
      while (live.queue.length) {
        const next = live.queue[0];
        const event = next && this.directorEvents.get(next.message);
        if (!event) break;
        context.push({ ...event, input: "context", messageId: turn.messageId });
        live.queue.shift();
      }
      let text = promptText;
      if (context.length) {
        this.append(
          job,
          context.map((data) => ({ kind: "system.note" as const, turnId: turn.turnId, data })),
        );
        text = note
          ? injectSystemNote({ ...note, agentText: [note, ...context].map((n) => n.agentText).join("\n\n") })
          : [promptText, ...context.map(injectSystemNote)].join("\n\n");
      }
      await live.session.send({ ...message, text }, turn);
      if (reports.length || carried.length) this.markHelperReports([...carried, ...reports]);
    } catch (err) {
      this.endTurn(job, live, "failed", errorOf(err));
    }
  }

  private async launch(
    original: Job,
    /** `sending`: the message about to go as the first turn, already recorded and left out of the history. */
    from: { forkFrom?: string; rewindTo?: number; sending?: string } = {},
    by?: ActorRef,
  ): Promise<Live> {
    const adapter = this.deps.adapter(original.harness);
    if (!adapter)
      throw new ApiError("unavailable", `${original.harness} is no longer installed in this space.`);
    const job =
      adapter.capabilities.anyModel && !from.forkFrom ? await this.settleModel(original, by) : original;
    const row = this.deps.db.get<{ harness_session: string | null }>(
      "select harness_session from jobs where id = ?",
      [job.id],
    );
    // A job with a transcript but no session of the harness's own (one imported from v1) continues from its
    // transcript, so the harness knows the conversation so far.
    const history =
      !from.forkFrom && !row?.harness_session && from.rewindTo === undefined
        ? this.history(job.id, from.sending)
        : [];
    // A process start is a safe point to move off an account known to be out of usage (harnesses.md §6).
    const switched = (await this.deps.accounts?.starting(job).catch(() => [])) ?? [];
    for (const s of switched) this.noteAccountSwitch(job, undefined, s, "starting");
    const launch = await this.deps.launchFor(job);
    // Two harnesses must never resume one session side by side (jobs.md section 6).
    if (this.strays.has(job.id)) {
      try {
        await this.deps.endProcesses?.(job);
        this.strays.delete(job.id);
      } catch {
        // The space can't be reached yet; the start below fails the same way, and the next one tries again.
      }
    }
    // Until a person names the job it is asked to name itself, and to rename itself when its subject changes
    // (jobs.md section 3).
    const named = this.titleSource(job.id) === "manual";
    const director = this.deps.isDirectorJob?.(job);
    let session: Awaited<ReturnType<HarnessAdapter["start"]>>;
    try {
      session = await adapter.start({
        ...launch,
        guidance: [
          ...(launch.guidance ?? []),
          ...(named || director ? [] : [NAMING_GUIDANCE]),
          ...(director ? [] : [SURFACES_GUIDANCE]),
          FILES_GUIDANCE,
          ACTIONS_GUIDANCE,
          // Every harness, whether or not it loads skills itself, saves them in the space (memory-and-skills.md §9).
          SKILLS_GUIDANCE,
          // Sub-agents go through jobs_start on the model asked for (jobs.md section 3). MCP instructions alone don't
          // carry this: Claude Code cuts a server's instructions short, well before this part.
          ...(director ? [] : [SUBAGENT_GUIDANCE]),
          // Stop terminals and close tabs it opened before the final reply (terminal.md, "When the job is done"), for
          // the same reason.
          CLEANUP_GUIDANCE,
        ],
        ...(from.forkFrom
          ? { forkFrom: from.forkFrom }
          : row?.harness_session
            ? { resumeFrom: row.harness_session }
            : {}),
        ...(from.rewindTo !== undefined ? { rewindTo: from.rewindTo } : {}),
        ...(history.length > 0 ? { history } : {}),
      });
    } catch (err) {
      // Account and sandbox configuration failures do not indicate a broken installation.
      if (errorOf(err).code !== "auth_required" && !isSandboxFailure(err) && !isSandboxCheckFailure(err)) {
        this.deps.harnessStarted?.(job.harness, errorOf(err).message);
        if (err instanceof Object) startFailures.add(err);
      }
      throw err;
    }
    this.deps.harnessStarted?.(job.harness, null);
    if (session.resumeRef) {
      this.deps.db.run("update jobs set harness_session = ? where id = ?", [session.resumeRef, job.id]);
    }
    if (session.continuedFrom) {
      const label = adapter.label;
      this.append(job, [
        {
          kind: "notice",
          data: {
            level: "info",
            code: "continued_from_transcript",
            text: `${label} had no session of its own for this job, so it picks up from the transcript: the last ${session.continuedFrom === 1 ? "message" : `${session.continuedFrom} messages`}.`,
          },
        },
      ]);
    }
    const live: Live = {
      session,
      subagents: new Map(),
      subagentCalls: new Map(),
      pendingSelfTools: new Map(),
      turn: undefined,
      queue: [],
      idleTimer: undefined,
      stopTimer: undefined,
      closing: false,
      githubSuspects: new Set(),
    };
    for (const { id } of this.deps.db.all<{ id: string }>(
      `with recursive tree(id) as (select ? union select j.id from jobs j join tree t on j.parent_job_id = t.id
      where json_extract(j.origin, '$.kind') = 'harness_subagent' and j.archived_at is null and j.status != 'superseded') select id from tree where id != ?`,
      [job.id, job.id],
    )) {
      const child = this.get(id);
      if (!isSubagent(child) || child.archivedAt || child.origin?.kind !== "harness_subagent") continue;
      const keys = [child.origin.agentId, child.origin.callId, ...(child.origin.callIds ?? [])].filter(
        (key): key is string => Boolean(key),
      );
      if (!keys.length) continue;
      const run: SubagentRun = { jobId: id, turn: undefined };
      for (const key of keys) live.subagents.set(key, run);
      for (const callId of [child.origin.callId, ...(child.origin.callIds ?? [])])
        if (callId) live.subagentCalls.set(callId, id);
    }
    if (this.restartWhenStarted.delete(job.id)) live.restartAfterTurn = true;
    this.live.set(job.id, live);
    void this.pump(job.id, live);
    return live;
  }

  /**
   * Makes sure a job that takes any model runs on one this space has (jobs.md section 3). A model named the way
   * v1 named it becomes the same model here; one that isn't set up gives way to the space's default model, with a
   * notice; with no default the person is asked to pick one, and nothing starts.
   */
  private async settleModel(job: Job, by?: ActorRef): Promise<Job> {
    const choice = this.deps.chooseModel ? await this.deps.chooseModel(job) : { kind: "keep" as const };
    if (choice.kind === "keep") return job;
    if (choice.kind === "missing") {
      const text = `This job used ${choice.from}, which isn't set up here. Choose a model in the model picker, then send your message again.`;
      const last = this.deps.db.get<{ kind: string; code: string | null }>(
        "select kind, json_extract(data, '$.code') as code from job_events where job_id = ? and kind != 'job.status' order by seq desc limit 1",
        [job.id],
      );
      if (!(last?.kind === "notice" && last.code === "model_unavailable")) {
        this.append(job, [{ kind: "notice", data: { level: "warning", code: "model_unavailable", text } }]);
      }
      throw new ModelMissing("invalid_input", text);
    }
    this.deps.db.run("update jobs set model = ?, model_options = null where id = ?", [choice.to, job.id]);
    const person = by?.type === "person" ? { type: "person" as const, id: by.id } : undefined;
    this.append(job, [
      {
        kind: "job.model",
        data: { from: choice.from, to: choice.to, by: person ?? { type: "person", id: job.ownerId } },
      },
      {
        kind: "notice",
        data:
          choice.kind === "match"
            ? {
                level: "info",
                code: "model_renamed",
                text: `This job used ${choice.from}, which is ${choice.to} here.`,
              }
            : {
                level: "warning",
                code: "model_fallback",
                text: `This job used ${choice.from}, which isn't set up here; continuing with ${choice.to}.`,
              },
      },
    ]);
    const updated = this.get(job.id);
    this.publishSummary(updated);
    return updated;
  }

  /**
   * The conversation as plain messages, for a harness that has no session of its own to resume: the people's
   * messages and the replies, each reply with a short line naming the steps taken for it. The last messages
   * only, within a size budget.
   */
  private history(jobId: string, leaveOut?: string): PastMessage[] {
    const out: PastMessage[] = [];
    let steps: string[] = [];
    const clip = (text: string) =>
      text.length > HISTORY_MESSAGE_CHARS ? `${text.slice(0, HISTORY_MESSAGE_CHARS)}\n[cut short]` : text;
    const historyEvents = this.effective(jobId);
    const sendingNote = historyEvents.find((e) => e.kind === "system.note" && e.data.messageId === leaveOut);
    const sendingNoteId = sendingNote?.kind === "system.note" ? sendingNote.data.noteId : undefined;
    const notes = new Set<string>();
    for (const e of historyEvents) {
      if (e.kind === "system.note") {
        if (
          (!e.data.input && e.data.kind !== "job.moved") ||
          notes.has(e.data.noteId) ||
          e.data.noteId === sendingNoteId ||
          e.data.messageId === leaveOut
        )
          continue;
        notes.add(e.data.noteId);
        out.push({ role: "user", text: clip(injectSystemNote(e.data)), at: e.at });
        continue;
      }
      if (e.kind === "message.user" && e.data.messageId === leaveOut) continue;
      if (e.kind === "message.user" || e.kind === "steer.user") {
        steps = [];
        const files = (e.data.attachments ?? []).map((a) => `- ${a.path} (${a.name})`);
        const text = [e.data.text.trim(), files.length ? `Attached files:\n${files.join("\n")}` : ""]
          .filter(Boolean)
          .join("\n\n");
        if (text) out.push({ role: "user", text: clip(text), at: e.at });
      } else if (e.kind === "tool.started") {
        steps.push(e.data.title || e.data.name);
      } else if (e.kind === "message.assistant") {
        const reply = withoutReasoning(e.data.text).trim();
        const named = steps.slice(0, HISTORY_TOOL_TITLES).join("; ");
        const more =
          steps.length > HISTORY_TOOL_TITLES ? `; and ${steps.length - HISTORY_TOOL_TITLES} more` : "";
        const line = steps.length ? `[Steps taken: ${named}${more}]` : "";
        steps = [];
        const text = [line, reply].filter(Boolean).join("\n\n");
        if (text) out.push({ role: "assistant", text: clip(text), at: e.at });
      }
    }
    const kept: PastMessage[] = [];
    let size = 0;
    for (const m of out.slice(-HISTORY_MESSAGES).reverse()) {
      size += m.text.length;
      if (size > HISTORY_CHARS && kept.length > 0) break;
      kept.unshift(m);
    }
    // A conversation picks up after a person's message, not in the middle of a reply.
    while (kept[0]?.role === "assistant") kept.shift();
    return kept;
  }

  /** Moves a harness's events into the store, deriving the job's status from them. */
  private async pump(jobId: string, live: Live): Promise<void> {
    let crashed: unknown;
    try {
      for await (const draft of live.session.events) {
        if (live.closing || this.live.get(jobId) !== live) continue;
        const job = this.get(jobId);
        this.ingest(job, live, draft);
      }
    } catch (err) {
      crashed = err;
    }
    // The process is gone, and the sub-agents it ran with it.
    this.settleSubagents(live, crashed ? "failed" : "stopped");
    this.settleTasks(jobId);
    if (this.live.get(jobId) !== live) return;
    this.live.delete(jobId);
    this.clearIdle(live);
    if (live.stopTimer) clearTimeout(live.stopTimer);
    const job = this.get(jobId);
    if (live.closing) {
      if (live.turn) this.endTurn(job, live, "stopped");
      return;
    }
    // The process ended on its own: a crash if it was mid-turn or threw.
    if (live.turn || crashed) {
      this.strays.add(jobId);
      if (live.turn)
        this.endTurn(
          job,
          live,
          "failed",
          errorOf(crashed ?? new Error("The harness process ended during the turn.")),
        );
      this.noteCrash(job, crashed);
    }
  }

  private ingest(job: Job, live: Live, event: HarnessEvent): void {
    const { subagent, ...rest } = event;
    if (subagent) {
      this.ingestSubagent(job, live, subagent, rest as JobEventDraft);
      return;
    }
    if (rest.kind === "harness.turn_started") {
      this.harnessTurn(job, live, rest.turnId);
      return;
    }
    let draft = rest as JobEventDraft;
    if (draft.kind === "message.user" || draft.kind === "steer.user") {
      const note = readSystemNote(draft.data.text);
      if (
        note &&
        this.deps.db.get(
          "select 1 from job_events where job_id = ? and kind = 'system.note' and json_extract(data, '$.noteId') = ? limit 1",
          [job.id, note.noteId],
        )
      )
        return;
    }
    // The root conversation's own "this job" calls, so they are told apart from its sub-agents' (tickets #116, #138).
    const selfTool = draft.kind === "tool.started" ? turnpanelToolName(draft.data.name) : undefined;
    if (draft.kind === "tool.started" && selfTool) {
      live.pendingSelfTools.set(draft.data.callId, {
        childJobId: job.id,
        tool: selfTool,
        input: draft.data.input,
      });
    } else if (draft.kind === "tool.ended") {
      live.pendingSelfTools.delete(draft.data.callId);
    }
    // The call that runs a sub-agent links to the sub-agent's job.
    if (draft.kind === "tool.started" || draft.kind === "tool.ended") {
      const childJobId = live.subagentCalls.get(draft.data.callId);
      if (childJobId) draft = { ...draft, data: { ...draft.data, childJobId } } as JobEventDraft;
    }
    if (draft.kind === "error" && isUsageLimit(draft.data)) {
      if (!live.turn) this.harnessTurn(job, live, newId("turn"));
      this.endTurn(this.get(job.id), live, "failed", draft.data);
      return;
    }
    if (draft.kind === "task.updated") {
      this.recordTask(job, draft);
      return;
    }
    if (draft.kind === "commands.available") {
      this.recordCommands(job, draft.data.commands);
      return;
    }
    // Adapters tag events with the turn they belong to only if they know it.
    const tagged = (
      draft.turnId || !live.turn ? draft : { ...draft, turnId: live.turn.turnId }
    ) as JobEventDraft;
    if (tagged.kind === "context.updated" && this.deps.isDirectorJob?.(job)) {
      const ratio = tagged.data.usedTokens / tagged.data.windowTokens;
      if (ratio < 0.65 || (ratio < 0.7 && live.directorContext === "due")) delete live.directorContext;
      else if (ratio >= 0.7 && !live.directorContext) {
        live.directorContext = "due";
        // Some adapters deliver the usage snapshot just after the turn ends.
        if (!live.turn && this.deps.events.latest(job.id, "turn.ended")?.data.outcome === "done")
          setImmediate(() => this.compactDirector(job, live));
      }
    }
    if (
      tagged.kind === "notice" &&
      live.directorContext === "due" &&
      (tagged.data.code === "compaction_started" || tagged.data.code === "compacted")
    ) {
      live.directorContext = "requested";
    }
    if (tagged.kind === "turn.ended") {
      this.endTurn(job, live, tagged.data.outcome, tagged.data.error);
      return;
    }
    // A harness's own name for the thread yields to a person's title and to a generated one.
    if (tagged.kind === "job.title" && !["first_line", "harness"].includes(this.titleSource(job.id))) return;
    const limit = tagged.kind === "approval.requested" ? this.deps.approvalTimeoutMs?.(job) : undefined;
    // Decided before the request is published, so whoever hears of it (notifications) knows nobody is asked.
    const request = tagged.kind === "approval.requested" ? tagged.data : undefined;
    const target = (request as { [readTarget]?: string } | undefined)?.[readTarget];
    const once = request?.options.filter((o) => o.kind === "allow_once");
    const option = once?.length === 1 ? once[0]?.id : undefined;
    const grant =
      target &&
      request &&
      !request.plan &&
      !request.forPerson &&
      option &&
      request.options.filter((o) => o.id === option).length === 1
        ? this.deps.publicRead?.(job.ownerId, job.spaceId, job.id, target)
        : undefined;
    const auto = grant
      ? option
      : request?.delegatedRead
        ? undefined
        : request
          ? this.autoAllowOption(this.get(job.id), request)
          : undefined;
    let settleAuto: ((allowed: boolean) => void) | undefined;
    if (tagged.kind === "approval.requested" && auto) {
      const key = `${job.id}:${tagged.data.approvalId}`;
      this.autoAllows.set(
        key,
        new Promise<boolean>((resolve) => {
          settleAuto = (allowed) => {
            this.autoAllows.delete(key);
            resolve(allowed);
          };
        }),
      );
    }
    if (tagged.kind === "approval.requested" && limit && !tagged.data.expiresAt) {
      const expiresAt = new Date(this.clock().getTime() + limit).toISOString();
      this.append(job, [{ ...tagged, data: { ...tagged.data, expiresAt } }]);
    } else if (tagged.kind === "message.assistant" && hasReasoningMarkup(tagged.data.text)) {
      this.append(job, splitInlineReasoning(tagged));
    } else {
      this.append(job, [tagged]);
    }
    if (tagged.kind === "tool.output" || tagged.kind === "tool.ended")
      this.watchGithubLimit(job, live, tagged);
    if (tagged.kind === "notice" && tagged.data.code === "bills_extra") this.deps.accounts?.billsExtra?.(job);
    if (tagged.kind === "approval.requested" && limit) {
      this.armApprovalTimeout(job.id, tagged.data.approvalId, tagged.data.options, limit);
    }
    if (
      tagged.kind === "approval.requested" ||
      tagged.kind === "question.asked" ||
      tagged.kind === "elicitation.requested"
    ) {
      const [id, kind] =
        tagged.kind === "approval.requested"
          ? [tagged.data.approvalId, "approval"]
          : tagged.kind === "question.asked"
            ? [tagged.data.questionId, "question"]
            : [tagged.data.elicitationId, "elicitation"];
      const forPerson = tagged.kind === "approval.requested" ? (tagged.data.forPerson?.id ?? null) : null;
      this.deps.db.run(
        "insert into pending_requests (id, job_id, kind, for_person, created_at) values (?, ?, ?, ?, ?)",
        [id, job.id, kind, forPerson, this.now()],
      );
      if (auto) void this.autoAllow(job.id, id, auto, grant).then((allowed) => settleAuto?.(allowed));
      else {
        this.setStatus(job, "waiting");
        this.reportNeedsInput(job, tagged);
      }
    }
    if (tagged.kind === "plan.updated") this.reportProgress(job, tagged.data.entries);
    if (tagged.kind === "job.title") {
      this.deps.db.run("update jobs set title = ?, title_source = 'harness' where id = ?", [
        tagged.data.title,
        job.id,
      ]);
      this.publishSummary(this.get(job.id));
    }
  }

  /**
   * The harness started a turn by itself (jobs.md section 3, "Turns a harness starts by itself"): it is recorded as a
   * turn, started by whoever started the job's latest turn, so the job runs until the harness ends it. A turn of ours
   * that opened first already holds what the harness does.
   */
  private harnessTurn(job: Job, live: Live, turnId: string): void {
    if (live.turn || live.closing) return;
    const latest = this.deps.db.get<{ by: string | null }>(
      "select json_extract(data, '$.by') as by from job_events where job_id = ? and kind = 'turn.started' order by seq desc limit 1",
      [job.id],
    );
    const by = latest?.by ? (JSON.parse(latest.by) as ActorRef) : job.createdBy;
    const turn: Turn = { turnId, messageId: newId("message") };
    live.turn = turn;
    this.clearIdle(live);
    this.dropEndedTasks(job);
    this.append(job, [{ kind: "turn.started", turnId, data: { by, messageId: turn.messageId } }]);
    this.setStatus(this.get(job.id), "running");
  }

  // The harness's own sub-agents (jobs.md section 3, "Built-in sub-agents")

  /**
   * An event that belongs to one of the harness's sub-agents goes to that sub-agent's job, made on its first event:
   * a child of this job on the same harness, owned by the same person, that takes no messages. The child's turn
   * opens with its first event and ends with the tagged `turn.ended`. Approvals and questions stay in the parent,
   * whose process answers them and whose people are asked.
   */
  private ingestSubagent(parent: Job, live: Live, ref: SubagentRef, draft: JobEventDraft): void {
    if (
      draft.kind === "approval.requested" ||
      draft.kind === "question.asked" ||
      draft.kind === "elicitation.requested"
    ) {
      this.ingest(parent, live, draft);
      return;
    }
    // A child job's record and status are TurnPanel's to keep; the harness says only what the sub-agent did.
    if (draft.kind.startsWith("job.") || draft.kind === "turn.started") return;
    let run = live.subagents.get(ref.key);
    if (!run) {
      if (draft.kind === "turn.ended") return;
      run = this.createSubagentJob(parent, live, ref, draft);
      if (!run) return;
    }
    const child = this.get(run.jobId);
    if (child.origin?.kind === "harness_subagent") {
      if (
        parent.harness === "codex" &&
        (draft.kind === "message.user" || draft.kind === "notice") &&
        ref.title &&
        this.titleSource(child.id) === "harness" &&
        child.title !== ref.title
      ) {
        this.deps.db.run("update jobs set title = ? where id = ?", [ref.title, child.id]);
        this.append(child, [{ kind: "job.title", data: { title: ref.title } }]);
        this.publishSummary(this.get(child.id));
      }
      // The model the harness says it runs on, which may come after its job was made on its parent's.
      if (ref.model && child.model !== ref.model) {
        this.deps.db.run("update jobs set model = ? where id = ?", [ref.model, child.id]);
        this.publishSummary(this.get(child.id));
      }
      const origin = child.origin;
      const callIds = [
        ...new Set([
          ...(origin.callIds ?? []),
          ...(origin.callId ? [origin.callId] : []),
          ...(ref.callId ? [ref.callId] : []),
        ]),
      ];
      if (
        (ref.agentId && origin.agentId !== ref.agentId) ||
        callIds.length !== (origin.callIds?.length ?? 0)
      ) {
        this.deps.db.run("update jobs set origin = ? where id = ?", [
          JSON.stringify({ ...origin, ...(ref.agentId ? { agentId: ref.agentId } : {}), callIds }),
          child.id,
        ]);
      }
    }
    if (draft.kind === "tool.started" || draft.kind === "tool.ended") {
      const childJobId = live.subagentCalls.get(draft.data.callId);
      if (childJobId) draft = { ...draft, data: { ...draft.data, childJobId } } as JobEventDraft;
    }
    if (draft.kind === "turn.ended") {
      this.endSubagentTurn(child, run, draft.data.outcome, draft.data.error);
      return;
    }
    if (!run.turn) {
      // A sub-agent that finished and is given more work just goes on; one that was cut off says it resumed.
      if (child.status !== "running" && child.status !== "completed") {
        const code = this.deps.db.get<{ code: string | null }>(
          "select json_extract(data, '$.error.code') as code from job_events where job_id = ? and kind = 'turn.ended' order by seq desc limit 1",
          [child.id],
        )?.code;
        this.append(child, [
          {
            kind: "notice",
            data: {
              level: "info",
              code: "subagent_resumed",
              text:
                code === "rate_limited" || code === "billing_error"
                  ? "Resumed after usage limit"
                  : "Resumed after interruption",
            },
          },
        ]);
      }
      const turn: Turn = {
        turnId: newId("turn"),
        messageId: draft.kind === "message.user" ? draft.data.messageId : newId("message"),
      };
      run.turn = turn;
      this.append(child, [
        {
          kind: "turn.started",
          turnId: turn.turnId,
          data: { by: parent.createdBy, messageId: turn.messageId },
        },
      ]);
      if (child.status === "paused_usage_limit") this.noteUsageResumed(parent, child.title);
      this.setStatus(this.get(child.id), "running");
      if (child.status !== "running")
        void this.resumeHelpers(this.get(child.id), () => run.turn === turn && !live.closing).catch(
          (err: unknown) => {
            this.reportHelperDeath(child, `Helpers could not resume: ${String(err)}`);
          },
        );
    }
    if (draft.kind === "tool.output") this.attributeStartedHelper(child, draft.data.callId, draft.data.text);
    const stamped = { ...draft, turnId: run.turn.turnId } as JobEventDraft;
    if (stamped.kind === "tool.started") {
      const tool = turnpanelToolName(stamped.data.name);
      if (tool)
        live.pendingSelfTools.set(stamped.data.callId, {
          childJobId: run.jobId,
          tool,
          input: stamped.data.input,
        });
    } else if (stamped.kind === "tool.ended") {
      live.pendingSelfTools.delete(stamped.data.callId);
    }
    if (stamped.kind === "message.assistant" && hasReasoningMarkup(stamped.data.text)) {
      this.append(child, splitInlineReasoning(stamped));
    } else {
      this.append(child, [stamped]);
    }
  }

  private createSubagentJob(
    parent: Job,
    live: Live,
    ref: SubagentRef,
    first: JobEventDraft,
  ): SubagentRun | undefined {
    const rootId = parent.id;
    if (ref.parentKey) {
      const owner = live.subagents.get(ref.parentKey);
      if (!owner) throw new Error(`Missing spawning sub-agent ${ref.parentKey}`);
      parent = this.get(owner.jobId);
    }
    const resumed = ref.agentId
      ? this.deps.db.get<JobRow>(
          `with recursive tree(id) as (select ? union select j.id from jobs j join tree t on j.parent_job_id = t.id
      where json_extract(j.origin, '$.kind') = 'harness_subagent' and j.status != 'superseded')
      select j.* from jobs j join tree t on j.id = t.id where j.harness = ? and json_extract(j.origin, '$.agentId') = ? order by j.created_at desc limit 1`,
          [rootId, parent.harness, ref.agentId],
        )
      : undefined;
    const existing =
      resumed ??
      this.deps.db.get<JobRow>(
        `select * from jobs where parent_job_id = ? and harness = ?
       and json_extract(origin, '$.kind') = 'harness_subagent' and status != 'superseded'
       and (json_extract(origin, '$.agentId') = ? or json_extract(origin, '$.callId') = ?
         or exists (select 1 from json_each(json_extract(origin, '$.callIds')) where value = ?))
       order by created_at desc, id desc limit 1`,
        [parent.id, parent.harness, ref.agentId ?? ref.key, ref.callId ?? null, ref.callId ?? null],
      );
    if (existing) {
      const run: SubagentRun = [...live.subagents.values()].find((r) => r.jobId === existing.id) ?? {
        jobId: existing.id,
        turn: undefined,
      };
      live.subagents.set(ref.key, run);
      if (ref.callId) live.subagentCalls.set(ref.callId, existing.id);
      if (existing.archived_at) this.setArchived(this.get(existing.id), parent.createdBy, true);
      return run;
    }
    if (ref.resumeOnly) return undefined;
    const id = newId("job");
    const now = this.now();
    const prompt = first.kind === "message.user" ? first.data.text : "";
    const title = (ref.title?.trim() || heuristicTitle(prompt) || "Sub-agent").slice(0, 200);
    const model = ref.model ?? parent.model;
    const origin: JobOrigin = {
      kind: "harness_subagent",
      agentId: ref.agentId ?? ref.key,
      ...(ref.callId ? { callId: ref.callId } : {}),
    };
    this.deps.db.run(
      `insert into jobs (id, title, title_source, harness, model, owner_id, created_by, status, parent_job_id, origin, workdir, permission_mode, created_at, updated_at)
       values (?, ?, 'harness', ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        title,
        parent.harness,
        model ?? null,
        parent.ownerId,
        JSON.stringify(parent.createdBy),
        parent.id,
        JSON.stringify(origin),
        parent.workdir,
        parent.permissionMode,
        now,
        now,
      ],
    );
    const job = this.get(id);
    this.append(job, [
      {
        kind: "job.created",
        data: {
          harness: parent.harness,
          ...(model ? { model } : {}),
          createdBy: parent.createdBy,
          title,
          parentJobId: parent.id,
          origin,
        },
      },
      { kind: "job.status", data: { status: "running" } },
    ]);
    const run: SubagentRun = { jobId: id, turn: undefined };
    live.subagents.set(ref.key, run);
    if (ref.callId) live.subagentCalls.set(ref.callId, id);
    this.publishSummary(job);
    return run;
  }

  /** A sub-agent finished, failed or was cut off: its job's turn ends, and the job settles (jobs.md section 3). */
  private endSubagentTurn(
    child: Job,
    run: SubagentRun,
    outcome: "done" | "stopped" | "failed" | "interrupted",
    error?: { code: string; message: string; retryable: boolean; resetsAt?: string },
  ): void {
    const turnId = run.turn?.turnId;
    if (!turnId) return;
    run.turn = undefined;
    for (const live of this.live.values()) {
      if (![...live.subagents.values()].some((r) => r === run)) continue;
      for (const [callId, pending] of live.pendingSelfTools) {
        if (pending.childJobId === child.id) live.pendingSelfTools.delete(callId);
      }
      if (outcome !== "done")
        for (const nested of live.subagents.values()) {
          if (nested.turn && this.get(nested.jobId).parentJobId === child.id) {
            this.endSubagentTurn(this.get(nested.jobId), nested, outcome, error);
          }
        }
    }
    if (outcome !== "done" && !isUsageLimit(error))
      this.reportHelperDeath(child, error?.message ?? `The harness reported ${outcome}.`);
    this.append(child, [{ kind: "turn.ended", turnId, data: { outcome, ...(error ? { error } : {}) } }]);
    if (outcome === "failed" && isUsageLimit(error)) {
      this.pauseUsage(child, error?.resetsAt);
      if (child.parentJobId) this.queueUsagePause(child.parentJobId, error);
      return;
    }
    this.setStatus(
      this.get(child.id),
      outcome === "failed"
        ? "failed"
        : outcome === "interrupted"
          ? "interrupted"
          : outcome === "done"
            ? "completed"
            : "stopped",
      error?.message,
    );
  }

  /**
   * One-time repairs of this space's stored jobs (jobs.md, "Nested helper ownership and recovery"). The server runs
   * them in the background once it listens (SpaceContexts), never in the constructor: a large space.db once kept a
   * whole node from starting (ticket #134). They read in short pages and yield between them, so requests are answered
   * meanwhile. A repair that finished is recorded in `startup_repairs` and doesn't run again; one that failed, or was
   * stopped because the space closed, runs again at the next start.
   */
  async runStartupRepairs(
    opts: { log?: (line: string) => void; stopped?: () => boolean } = {},
  ): Promise<void> {
    const name = "subagent_parents";
    if (this.deps.db.get("select 1 as x from startup_repairs where name = ?", [name])) return;
    const log = opts.log ?? (() => {});
    const began = Date.now();
    log(`Space ${this.deps.spaceId}: checking stored helper parents`);
    const repaired = await this.repairSubagentParents(opts.stopped ?? (() => false), log);
    if (repaired === undefined) {
      log(`Space ${this.deps.spaceId}: the helper parent check stopped because the space closed`);
      return;
    }
    this.deps.db.run("insert or replace into startup_repairs (name, completed_at) values (?, ?)", [
      name,
      this.clock().toISOString(),
    ]);
    log(
      `Space ${this.deps.spaceId}: helper parent check done in ${((Date.now() - began) / 1000).toFixed(1)} s, ${repaired} repaired`,
    );
  }

  /**
   * Repair only unambiguous transcript evidence, within the existing tree and without creating cycles. Resolves to
   * how many helpers moved, or undefined when `stopped` said to give up. Each job's `tool.started` events are read
   * once, by `job_events_kind_idx`, in pages; nothing scans the whole table per helper.
   */
  private async repairSubagentParents(
    stopped: () => boolean,
    log: (line: string) => void,
  ): Promise<number | undefined> {
    const db = this.deps.db;
    const helpers = () =>
      db.all<{ id: string; parent_job_id: string | null; call_id: unknown }>(
        "select id, parent_job_id, json_extract(origin, '$.callId') as call_id from jobs where json_extract(origin, '$.kind') = 'harness_subagent'",
      );
    const before = helpers();
    if (before.length === 0) return 0;
    const helperIds = new Set(before.map((h) => h.id));
    const spawnCalls = new Set<unknown>(
      before.map((h) => h.call_id).filter((c) => c !== null && c !== undefined),
    );
    const jobs = db.all<{ id: string }>("select id from jobs order by id");
    // `jobs.start` calls each helper made, and every job whose tool call has a helper's spawning call id.
    const startCalls = new Map<string, Set<unknown>>();
    const callers = new Map<unknown, Set<string>>();
    const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
    let lastReport = Date.now();
    for (const [index, job] of jobs.entries()) {
      for (let after = 0; ; ) {
        const page = db.all<{ seq: number; call_id: unknown; name: unknown }>(
          `select seq, json_extract(data, '$.callId') as call_id, json_extract(data, '$.name') as name
           from job_events indexed by job_events_kind_idx
           where job_id = ? and kind = 'tool.started' and seq > ? order by seq limit ?`,
          [job.id, after, REPAIR_PAGE],
        );
        for (const row of page) {
          if (
            helperIds.has(job.id) &&
            row.call_id !== null &&
            typeof row.name === "string" &&
            JOBS_START_NAMES.has(row.name)
          ) {
            const calls = startCalls.get(job.id) ?? new Set();
            calls.add(row.call_id);
            startCalls.set(job.id, calls);
          }
          if (spawnCalls.has(row.call_id)) {
            const owners = callers.get(row.call_id) ?? new Set();
            owners.add(job.id);
            callers.set(row.call_id, owners);
          }
        }
        await pause();
        if (stopped()) return undefined;
        if (page.length < REPAIR_PAGE) break;
        after = page.at(-1)?.seq ?? after;
      }
      if (Date.now() - lastReport > 10_000) {
        lastReport = Date.now();
        log(`Space ${this.deps.spaceId}: checked helper parents in ${index + 1} of ${jobs.length} jobs`);
      }
    }
    let repaired = 0;
    // A helper's `jobs.start` result names the job it started.
    for (const [jobId, calls] of startCalls) {
      for (let after = 0; ; ) {
        const page = db.all<{ seq: number; call_id: unknown }>(
          `select seq, json_extract(data, '$.callId') as call_id from job_events indexed by job_events_kind_idx
           where job_id = ? and kind = 'tool.output' and seq > ? order by seq limit ?`,
          [jobId, after, REPAIR_PAGE],
        );
        for (const row of page) {
          if (!calls.has(row.call_id)) continue;
          const text = db.get<{ text: string }>(
            "select json_extract(data, '$.text') as text from job_events where job_id = ? and seq = ?",
            [jobId, row.seq],
          )?.text;
          if (this.attributeStartedHelper(this.get(jobId), row.call_id as string, text as string))
            repaired += 1;
        }
        await pause();
        if (stopped()) return undefined;
        if (page.length < REPAIR_PAGE) break;
        after = page.at(-1)?.seq ?? after;
      }
    }
    // A native helper flattened onto an ancestor moves under the one other job that made its spawning call.
    for (const child of helpers()) {
      if (child.call_id === null || child.call_id === undefined) continue;
      const owners = [...(callers.get(child.call_id) ?? [])].filter((id) => id !== child.id);
      if (owners.length !== 1) continue;
      const owner = owners[0];
      if (!owner) continue;
      let current: string | null = owner;
      const seen = new Set([child.id]);
      while (current && current !== child.parent_job_id && !seen.has(current)) {
        seen.add(current);
        current =
          db.get<{ parent_job_id: string | null }>("select parent_job_id from jobs where id = ?", [current])
            ?.parent_job_id ?? null;
      }
      if (current === child.parent_job_id && owner !== current) {
        db.run("update jobs set parent_job_id = ? where id = ?", [owner, child.id]);
        repaired += 1;
      }
    }
    return repaired;
  }

  /** Native threads share the harness MCP credential. Its result identifies the exact job they started. */
  private attributeStartedHelper(parent: Job, callId: string, output: string): boolean {
    const call = this.deps.db.get<{ name: string }>(
      "select json_extract(data, '$.name') as name from job_events where job_id = ? and kind = 'tool.started' and json_extract(data, '$.callId') = ? order by seq desc limit 1",
      [parent.id, callId],
    );
    if (!call || turnpanelToolName(call.name) !== "jobs.start") return false;
    let value: unknown;
    try {
      value = JSON.parse(output);
    } catch {
      return false;
    }
    const ids = new Set<string>();
    const collect = (v: unknown, depth = 0): void => {
      if (!v || typeof v !== "object" || depth > 5) return;
      const record = v as Record<string, unknown>;
      if (typeof record.id === "string" && record.id.startsWith("job_")) ids.add(record.id);
      if (record.structuredContent) collect(record.structuredContent, depth + 1);
      if (Array.isArray(record.content))
        for (const block of record.content) {
          if (block?.type === "text" && typeof block.text === "string") {
            try {
              collect(JSON.parse(block.text), depth + 1);
            } catch {
              /* Plain text is not identity evidence. */
            }
          }
        }
    };
    collect(value);
    if (ids.size !== 1) return false;
    const id = [...ids][0];
    if (!id) return false;
    const row = this.deps.db.get<JobRow>("select * from jobs where id = ?", [id]);
    if (!row || row.owner_id !== parent.ownerId || this.isFork(id)) return false;
    let cursor: Job | undefined = parent;
    const seen = new Set([id]);
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (cursor.parentJobId === row.parent_job_id) {
        this.deps.db.run("update jobs set parent_job_id = ? where id = ?", [parent.id, id]);
        this.publishSummary(this.get(id));
        return true;
      }
      cursor = cursor.parentJobId ? this.get(cursor.parentJobId) : undefined;
    }
    return false;
  }

  private isFork(jobId: string): boolean {
    return Boolean(
      this.deps.db.get<{ fork: string | null }>(
        "select json_extract(data, '$.forkedFrom') as fork from job_events where job_id = ? and kind = 'job.created' order by seq limit 1",
        [jobId],
      )?.fork,
    );
  }

  /**
   * A helper ended without finishing. A harness's own sub-agent says so to its root's harness as before; a helper
   * started with `jobs.start` reports it to its parent like its other news (jobs.md section 3, "Helpers report back").
   */
  private reportHelperDeath(child: Job, reason: string, event: "failed" | "stopped" = "failed"): void {
    if (!child.parentJobId || this.isFork(child.id)) return;
    if (!isSubagent(child)) {
      this.reportToParent(child, event, { summary: reason });
      return;
    }
    const parent = this.get(child.parentJobId);
    this.append(parent, [
      {
        kind: "notice",
        data: {
          level: "warning",
          code: "helper_stopped",
          text: `${parent.title}: helper ${child.title} (${child.id}) stopped: ${reason}`,
        },
      },
    ]);
    void this.deliverHelperReports(this.reportOwner(parent).id);
  }

  /** Jobs being archived: they report being archived, not the stop that archiving does. */
  private readonly archiving = new Set<string>();
  /** When each helper last reported progress, so it is reported at most once a minute. */
  private readonly progressReported = new Map<string, number>();
  /** Parents whose helper reports are gathering before delivery, with when the first came. */
  private readonly helperDeliveries = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; first: number }
  >();
  /** The reports a message that woke its job carries already (jobs.md section 3, "Helpers report back"). */
  private readonly wakeReports = new WeakMap<UserMessage, PendingReport[]>();
  /** Agent-only guidance accompanying a person's turn never becomes part of their recorded words. */
  private readonly turnNotes = new WeakMap<UserMessage, SystemNote>();
  // Only server-generated Director events can ride with another input.
  private readonly directorEvents = new WeakMap<UserMessage, SystemNote>();
  /** The id a message queued behind a turn was announced with (`message_queued`), which its turn records it under. */
  private readonly queuedIds = new WeakMap<UserMessage, string>();
  private closingAll = false;

  /** A helper's own settings for reporting to its parent, from its `job.created`. */
  private helperSettings(jobId: string): { notify?: NotifyParent; wake?: boolean } {
    const row = this.deps.db.get<{ notify: string | null; wake: number | null }>(
      `select json_extract(data, '$.notifyParent') as notify, json_extract(data, '$.wakeParent') as wake
         from job_events where job_id = ? and kind = 'job.created' order by seq limit 1`,
      [jobId],
    );
    return {
      ...(row?.notify ? { notify: row.notify as NotifyParent } : {}),
      ...(row?.wake === null || row?.wake === undefined ? {} : { wake: Boolean(row.wake) }),
    };
  }

  /**
   * A helper started with `jobs.start` tells its direct parent what happened (jobs.md section 3, "Helpers report
   * back"): recorded on the parent as a notice, so nothing is lost while the parent is busy, paused, restarting or
   * moving, and delivered to the parent's harness shortly after, together with whatever else came meanwhile.
   */
  private reportToParent(
    child: Job,
    event: HelperEventKind,
    details: { summary: string; result?: string; resetsAt?: string; answeredBy?: string },
  ): void {
    if (!child.parentJobId || isSubagent(child) || this.isFork(child.id)) return;
    let parent: Job;
    try {
      parent = this.get(child.parentJobId);
    } catch {
      return;
    }
    if (parent.archivedAt) return;
    const settings = this.helperSettings(child.id);
    if (!notifies(settings.notify, event)) return;
    if (event === "progress") {
      const now = this.clock().getTime();
      if (now - (this.progressReported.get(child.id) ?? Number.NEGATIVE_INFINITY) < PROGRESS_INTERVAL_MS)
        return;
      this.progressReported.set(child.id, now);
    }
    const current = this.get(child.id);
    const helper: HelperReport = {
      jobId: child.id,
      title: current.title,
      harness: this.deps.adapter(current.harness)?.label ?? current.harness,
      ...(current.model ? { model: current.model } : {}),
      event,
      status: current.status,
      summary: details.summary,
      ...(details.result !== undefined ? cutResult(details.result) : {}),
      ...(details.resetsAt ? { resetsAt: details.resetsAt } : {}),
      ...(details.answeredBy ? { answeredBy: details.answeredBy } : {}),
      wake: wakes(settings.wake, event),
    };
    this.append(parent, [
      {
        kind: "notice",
        data: {
          level: event === "completed" || event === "progress" ? "info" : "warning",
          code: HELPER_REPORT_CODE[event],
          text: reportNotice(helper),
          helper,
        },
      },
    ]);
    this.queueHelperDelivery(parent.id);
  }

  /** The job whose harness process gets a job's reports: a harness's own sub-agents share their root's. */
  private reportOwner(job: Job): Job {
    let owner = job;
    while (isSubagent(owner) && owner.parentJobId) owner = this.get(owner.parentJobId);
    return owner;
  }

  /**
   * Gathers a parent's reports for a moment before delivering them, so helpers that finish together arrive as one
   * message. Each new report waits the batch time again, but never past five of them from the first.
   */
  private queueHelperDelivery(parentId: string): void {
    if (this.closingAll) return;
    const id = this.reportOwner(this.get(parentId)).id;
    const wait = this.deps.helperBatchMs ?? 2_000;
    const now = this.clock().getTime();
    const pending = this.helperDeliveries.get(id);
    if (pending) {
      if (now - pending.first >= wait * 4) return;
      clearTimeout(pending.timer);
    }
    const timer = setTimeout(() => {
      this.helperDeliveries.delete(id);
      void this.deliverHelperReports(id);
    }, wait);
    timer.unref?.();
    this.helperDeliveries.set(id, { timer, first: pending?.first ?? now });
  }

  /**
   * Hands a job's pending reports to its harness in the most direct way it has: into the running turn where the
   * harness takes messages mid-turn (Claude Code, Codex, pi); otherwise they wait for the turn's end. An idle job is
   * woken with a new turn when a report asks to wake it; anything else goes with the job's next turn.
   */
  private async deliverHelperReports(jobId: string): Promise<void> {
    if (this.reportingHelpers.has(jobId)) return;
    const live = this.live.get(jobId);
    const turn = live?.turn;
    if (!live || !turn) {
      this.wakeForHelpers(jobId);
      return;
    }
    if (this.stoppingTurns.has(turn) || !live.session.steer) return;
    let job: Job;
    try {
      job = this.get(jobId);
    } catch {
      return;
    }
    if (this.deps.adapter(job.harness)?.capabilities.steering === false) return;
    this.reportingHelpers.add(jobId);
    try {
      while (live.turn === turn && !this.stoppingTurns.has(turn)) {
        const reports = this.helperReports(jobId);
        if (!reports.length) break;
        const messageId = newId("message");
        const note: SystemNote = {
          noteId: newId("message"),
          kind: "helper.delivered",
          summary: "Helpers reported back",
          agentText: composeHelperMessage(reports),
          input: "steer",
          messageId,
        };
        this.append(job, [
          { kind: "system.note", data: { ...note, input: undefined, messageId: undefined } },
        ]);
        await live.session.steer(
          { text: injectSystemNote(note), attachments: [] },
          { turnId: turn.turnId, messageId },
        );
        this.append(job, [{ kind: "system.note", turnId: turn.turnId, data: note }]);
        this.markHelperReports(reports);
      }
    } catch {
      // Reports remain pending for the next turn if steering fails.
    } finally {
      this.reportingHelpers.delete(jobId);
    }
  }

  /**
   * An idle job with a report that asks to wake it gets a new turn with its pending reports, started by whoever
   * started its latest turn. A job that is busy, starting, waiting for a slot or usage, failed, archived or stopped
   * by a person mid-turn isn't woken: its next turn carries them.
   */
  private wakeForHelpers(jobId: string): void {
    if (this.closingAll || this.paused) return;
    let job: Job;
    try {
      job = this.get(jobId);
    } catch {
      return;
    }
    if (
      job.archivedAt ||
      job.status !== "idle" ||
      isSubagent(job) ||
      this.live.get(jobId)?.turn ||
      this.launching.has(jobId) ||
      this.waiting.some((w) => w.jobId === jobId) ||
      this.continuesByItself(jobId) ||
      !this.deps.db.get("select 1 as x from jobs where parent_job_id = ? limit 1", [jobId])
    )
      return;
    const reports = this.helperReports(jobId);
    if (!reports.some((r) => r.helper?.wake)) return;
    const message: UserMessage = {
      text: injectSystemNote({
        noteId: newId("message"),
        kind: "helper.delivered",
        summary: "Helpers reported back",
        agentText: composeHelperMessage(reports),
      }),
      attachments: [],
    };
    this.wakeReports.set(message, reports);
    const latest = this.deps.db.get<{ by: string | null }>(
      "select json_extract(data, '$.by') as by from job_events where job_id = ? and kind = 'turn.started' order by seq desc limit 1",
      [jobId],
    );
    const by = latest?.by ? (JSON.parse(latest.by) as ActorRef) : job.createdBy;
    this.send(jobId, message, by, { background: true }).catch(() => {
      // Left pending: the job's next turn carries them.
    });
  }

  /**
   * The reports waiting for a job's harness: those recorded on the job itself (its helpers') and on the harness's own
   * sub-agents under it, newer than the last delivery recorded on each.
   */
  private helperReports(jobId: string): PendingReport[] {
    const codes = PENDING_REPORT_CODES.map(() => "?").join(", ");
    return this.deps.db
      .all<{ job_id: string; seq: number; text: string; helper: string | null }>(
        `with recursive tree(id) as (
        select ? union select j.id from jobs j join tree t on j.parent_job_id = t.id
        where json_extract(j.origin, '$.kind') = 'harness_subagent' and j.archived_at is null
      ) select e.job_id, e.seq, json_extract(e.data, '$.text') as text, json_extract(e.data, '$.helper') as helper
      from job_events e join tree t on e.job_id = t.id
      where e.kind = 'notice' and json_extract(e.data, '$.code') in (${codes})
      and e.seq > coalesce((select max(cast(json_extract(data, '$.text') as integer)) from job_events where job_id = e.job_id and kind = 'notice'
      and json_extract(data, '$.code') = 'helpers_reported'), 0)
      order by e.seq`,
        [jobId, ...PENDING_REPORT_CODES],
      )
      .map((r) => ({
        job_id: r.job_id,
        seq: r.seq,
        text: r.text,
        ...(r.helper ? { helper: JSON.parse(r.helper) as HelperReport } : {}),
      }));
  }

  /** Idle jobs with reports that ask to wake them, left by a server that stopped before delivering them. */
  private wakeAfterRestart(): void {
    const rows = this.deps.db.all<{ id: string }>(
      `select id from jobs where status = 'idle' and archived_at is null
         and id in (select parent_job_id from jobs where parent_job_id is not null)`,
    );
    for (const { id } of rows) this.wakeForHelpers(id);
  }

  private markHelperReports(reports: { job_id: string; seq: number }[]): void {
    const through = new Map<string, number>();
    for (const r of reports) through.set(r.job_id, Math.max(through.get(r.job_id) ?? 0, r.seq));
    for (const [id, seq] of through)
      this.append(this.get(id), [
        {
          kind: "notice",
          data: {
            level: "info",
            code: "helpers_reported",
            text: String(seq),
          },
        },
      ]);
  }

  private async resumeHelpers(parent: Job, current: () => boolean = () => true): Promise<void> {
    const children = this.deps.db.all<{ id: string }>(
      "select id from jobs where parent_job_id = ? and archived_at is null and status != 'superseded'",
      [parent.id],
    );
    for (const { id } of children) {
      if (!current()) return;
      const child = this.get(id);
      if (this.isFork(child.id)) continue;
      if (isSubagent(child)) {
        if (child.status === "completed" || child.status === "paused_usage_limit") continue;
        await this.resumeHelpers(child, current);
        continue;
      }
      if (this.live.get(id)?.turn || this.launching.has(id) || this.waiting.some((w) => w.jobId === id))
        continue;
      if (child.status === "paused_usage_limit") {
        if (child.ownerId !== parent.ownerId || child.harness !== parent.harness) continue;
        try {
          await this.resumeUsage(child.id, parent.createdBy);
          if (this.get(child.id).status !== "paused_usage_limit") this.noteUsageResumed(parent, child.title);
        } catch (error) {
          this.reportHelperDeath(child, `Could not resume: ${String(error)}`);
        }
        continue;
      }
      const last = this.deps.db.get<{ outcome: string }>(
        "select json_extract(data, '$.outcome') as outcome from job_events where job_id = ? and kind = 'turn.ended' order by seq desc limit 1",
        [id],
      );
      if (!last || !["stopped", "interrupted"].includes(last.outcome)) continue;
      try {
        await this.send(
          id,
          {
            text: "Your parent resumed. Continue your interrupted work, checking its current state first.",
            attachments: [],
          },
          parent.createdBy,
          { background: true },
        );
      } catch (err) {
        this.reportHelperDeath(child, `Could not resume: ${(err as Error).message}`);
      }
    }
  }

  // Background tasks (job-events.md `task.updated`)

  private writeTasks(job: Job, tasks: JobTask[]): void {
    this.deps.db.run("update jobs set tasks = ? where id = ?", [
      tasks.length ? JSON.stringify(tasks) : null,
      job.id,
    ]);
    this.publishSummary({ ...this.get(job.id), tasks: tasks.length ? tasks : undefined });
  }

  /**
   * Stores the slash commands a harness reported (harnesses.md section 10), as a job-level event, only when they
   * changed, so a process starting again with the same list records nothing. The space remembers the latest list per
   * harness for a new job's composer.
   */
  private recordCommands(job: Job, commands: HarnessCommand[]): void {
    this.lastCommands.set(`${job.harness}:${job.ownerId}`, { commands, at: this.now() });
    const before = this.deps.events.latest(job.id, "commands.available");
    if (before && sameCommands(before.data.commands, commands)) return;
    this.append(job, [{ kind: "commands.available", data: { commands } }]);
  }

  /**
   * The slash commands a job's harness last reported, or, for a job whose harness hasn't (or no job), the ones
   * the same harness last reported in this space in one of the person's own jobs (a person's own commands and skills
   * are theirs alone).
   */
  commands(
    jobId: string | undefined,
    harness: string | undefined,
    personId: string,
  ): {
    harness: string | null;
    commands: HarnessCommand[];
    at: string | null;
  } {
    const job = jobId ? this.get(jobId) : undefined;
    const id = job?.harness ?? harness ?? null;
    if (job) {
      const own = this.deps.events.latest(job.id, "commands.available");
      if (own) return { harness: id, commands: own.data.commands, at: own.at };
    }
    const key = `${id}:${personId}`;
    const known = id ? this.lastCommands.get(key) : undefined;
    if (known) return { harness: id, ...known };
    if (id) {
      // After a restart: the newest list among the person's latest jobs of that harness.
      const rows = this.deps.db.all<{ id: string }>(
        "select id from jobs where owner_id = ? and harness = ? order by updated_at desc limit 20",
        [personId, id],
      );
      for (const row of rows) {
        const e = this.deps.events.latest(row.id, "commands.available");
        if (e) {
          this.lastCommands.set(key, { commands: e.data.commands, at: e.at });
          return { harness: id, commands: e.data.commands, at: e.at };
        }
      }
    }
    return { harness: id, commands: [], at: null };
  }

  /** Stores a harness's report of a background task, and keeps the job's short list of them in step. */
  private recordTask(job: Job, draft: Extract<JobEventDraft, { kind: "task.updated" }>): void {
    this.append(job, [draft]);
    const at = this.now();
    const d = draft.data;
    const tasks = [...(this.get(job.id).tasks ?? [])];
    const i = tasks.findIndex((t) => t.taskId === d.taskId);
    const before = i >= 0 ? tasks[i] : undefined;
    const callId = d.callId ?? before?.callId;
    const next: JobTask = {
      taskId: d.taskId,
      kind: d.kind,
      title: d.title,
      status: d.status,
      ...(callId ? { callId } : {}),
      ...(d.command ? { command: d.command } : before?.command ? { command: before.command } : {}),
      ...(d.dueAt ? { dueAt: d.dueAt } : before?.dueAt ? { dueAt: before.dueAt } : {}),
      startedAt: before?.startedAt ?? at,
      ...(d.status !== "running" ? { endedAt: before?.endedAt ?? at } : {}),
    };
    if (i >= 0) tasks[i] = next;
    else tasks.push(next);
    // Short: the oldest ended tasks go first when there are too many.
    while (tasks.length > MAX_TASKS) {
      const old = tasks.findIndex((t) => t.status !== "running");
      if (old < 0) break;
      tasks.splice(old, 1);
    }
    this.writeTasks(job, tasks);
  }

  /** A new turn drops the tasks that ended before it: the list holds running ones and the latest turn's. */
  private dropEndedTasks(job: Job): void {
    const tasks = this.get(job.id).tasks;
    if (!tasks) return;
    const kept = tasks.filter((t) => t.status === "running");
    if (kept.length !== tasks.length) this.writeTasks(job, kept);
  }

  /** The harness's process is gone, and the background tasks it ran with it. */
  private settleTasks(jobId: string): void {
    try {
      for (const t of this.get(jobId).tasks ?? []) {
        // A wait for usage is TurnPanel's, not the harness process's.
        if (t.status !== "running" || t.taskId === USAGE_WAIT_TASK) continue;
        this.recordTask(this.get(jobId), {
          kind: "task.updated",
          data: {
            taskId: t.taskId,
            kind: t.kind,
            title: t.title,
            status: "stopped",
            ...(t.callId ? { callId: t.callId } : {}),
            ...(t.dueAt ? { dueAt: t.dueAt } : {}),
          },
        });
      }
    } catch {
      // The job was deleted meanwhile; nothing to settle.
    }
  }

  /** Ends every sub-agent still running: its parent's turn ended badly, or the parent's process went away. */
  private settleSubagents(
    live: Live,
    outcome: "stopped" | "failed" | "interrupted",
    error?: { code: string; message: string; retryable: boolean },
  ): void {
    for (const run of live.subagents.values()) {
      if (!run.turn) continue;
      try {
        this.endSubagentTurn(this.get(run.jobId), run, outcome, error);
      } catch {
        // The child was deleted meanwhile; nothing to settle.
        run.turn = undefined;
      }
    }
  }

  /** A sub-agent's job is the harness's record of what it did: it can't be sent to, changed or continued. */
  private refuseSubagent(job: Job, what: string): void {
    if (!isSubagent(job)) return;
    const label = this.deps.adapter(job.harness)?.label ?? job.harness;
    throw new ApiError(
      "conflict",
      `${label} ran this job as a sub-agent inside another job, so you can't ${what}. Open the parent job to continue.`,
    );
  }

  private endTurn(
    job: Job,
    live: Live,
    outcome: "done" | "stopped" | "failed" | "interrupted",
    error?: { code: string; message: string; retryable: boolean; resetsAt?: string | undefined },
  ): void {
    if (outcome === "failed" && isUsageLimit(error) && error && !error.resetsAt) {
      error = { ...error, resetsAt: new Date(this.clock().getTime() + 3600000).toISOString() };
    }
    // The harness itself says the person isn't signed in: the Tools page and the sign-in button must say so too,
    // whatever the last status check found.
    if (error?.code === "auth_required") this.deps.signedOut?.(job.ownerId, job.harness);
    const turnId = live.turn?.turnId;
    live.turn = undefined;
    for (const [callId, pending] of live.pendingSelfTools) {
      if (pending.childJobId === job.id) live.pendingSelfTools.delete(callId);
    }
    // A turn that didn't finish takes the sub-agents still running with it; one the harness runs in the background
    // may outlast a finished turn, and ends when the harness says so or its process does. A harness that reports each
    // sub-agent's end itself (ACP's sub-agent sessions) keeps its background ones through a stop of the turn.
    if (outcome !== "done" && !(outcome === "stopped" && live.session.subagentsOutliveStop))
      this.settleSubagents(live, outcome, error);
    if (live.stopTimer) {
      clearTimeout(live.stopTimer);
      live.stopTimer = undefined;
    }
    this.cancelPending(job, "cancelled");
    this.append(job, [{ kind: "turn.ended", turnId, data: { outcome, ...(error ? { error } : {}) } }]);
    this.readUsageAfterTurn(job);
    if (outcome === "done") {
      this.crashes.delete(job.id);
      this.autoContinued.delete(job.id);
      void this.suggestTitle(job.id);
    }
    // The account ran out: with automatic switching on, the turn's end is the safe point to move to the next one.
    // Known before the job settles, so whoever watches it (an automation's run) sees it isn't done yet.
    const switching =
      outcome === "failed" &&
      isUsageLimit(error) &&
      this.live.get(job.id) === live &&
      Boolean(this.deps.accounts?.rotates(job, "harness"));
    if (switching) this.switching.add(job.id);
    const limited = outcome === "failed" && isUsageLimit(error);
    if (limited) this.pauseUsage(this.get(job.id), error?.resetsAt);
    else
      this.setStatus(this.get(job.id), outcome === "interrupted" || outcome === "failed" ? outcome : "idle");
    // A helper tells its parent how its turn went; a usage limit is told as a pause, by pauseUsage.
    if (turnId && !limited) this.reportTurnToParent(job, turnId, outcome, error);
    if (switching) {
      void this.switchAccount(job, live, turnId, error?.resetsAt);
      return;
    }
    // closeProcess can finish a turn after removing its live session. Never launch queued work into a closing database.
    if (this.closingAll) return;
    if (limited) {
      const by = (turnId ? this.turnBy(job.id, turnId) : undefined) ?? job.createdBy;
      this.waitForUsage(this.get(job.id), by, error?.resetsAt, 0);
      void this.closeProcess(job.id);
      return;
    }
    // The process holds the credential it started with (a token goes into its environment): after a refused sign-in
    // it would refuse every later message too, even once the person signs in again. The next turn gets a new one.
    // Once: a process that started after a refusal and was refused again means the sign-in itself is bad, and
    // restarting on each refusal would only loop through the queued messages. A new sign-in clears it.
    if (outcome === "failed" && error?.code === "auth_required" && this.canResume(job)) {
      if (!this.authRestarted.has(job.id)) {
        this.authRestarted.add(job.id);
        live.restartAfterTurn = true;
      }
    } else if (outcome === "done") this.authRestarted.delete(job.id);
    if (live.restartAfterTurn && this.live.get(job.id) === live) {
      void this.restart(job.id, live);
      return;
    }
    this.scheduleIdle(job.id, live);
    const next = live.queue.shift();
    if (next) void this.beginTurn(this.get(job.id), next.message, next.by);
    else {
      this.admitWaiting();
      // Reports that came while a harness that can't take messages mid-turn worked wake it now. A turn a person
      // stopped isn't carried on by itself: they go with the next message.
      if (outcome === "done") {
        this.wakeForHelpers(job.id);
        if (live.directorContext === "due") setImmediate(() => this.compactDirector(job, live));
      }
    }
  }

  /** A helper waits on a person: its parent hears what it asks and who can answer (jobs.md section 3). */
  private reportNeedsInput(job: Job, request: JobEventDraft): void {
    if (!job.parentJobId || isSubagent(job)) return;
    const cut = (text: string) => (text.length > 300 ? `${text.slice(0, 300).trimEnd()}…` : text);
    const summary =
      request.kind === "approval.requested"
        ? `It asks for permission: ${request.data.title}${request.data.command ? ` (${cut(request.data.command)})` : ""}.`
        : request.kind === "question.asked"
          ? `It asks a question: ${cut(request.data.text)}`
          : request.kind === "elicitation.requested"
            ? `${request.data.server} asks for input: ${cut(request.data.message)}`
            : "It waits on a person.";
    const forPerson = request.kind === "approval.requested" ? request.data.forPerson?.id : undefined;
    const name = (id: string) => this.deps.personName?.(id);
    const answeredBy = forPerson
      ? (name(forPerson) ?? "The person it asks")
      : job.ownerId === SPACE_OWNER
        ? "A space admin"
        : name(job.ownerId)
          ? `${name(job.ownerId)} (its owner)`
          : "Its owner";
    this.reportToParent(job, "needs_input", { summary, answeredBy });
  }

  /** A helper's plan moved on: reported only to a parent that asked for everything, at most once a minute. */
  private reportProgress(job: Job, entries: readonly { text: string; status: string }[]): void {
    if (!job.parentJobId || isSubagent(job) || !entries.length) return;
    const done = entries.filter((e) => e.status === "done").length;
    const now = entries.find((e) => e.status === "in_progress");
    this.reportToParent(job, "progress", {
      summary: `${done} of ${entries.length} steps done${now ? `; now: ${now.text}` : ""}.`,
    });
  }

  /** What a helper's turn came to, for its parent (jobs.md section 3, "Helpers report back"). */
  private reportTurnToParent(
    job: Job,
    turnId: string,
    outcome: "done" | "stopped" | "failed" | "interrupted",
    error?: { message: string },
  ): void {
    if (!job.parentJobId || this.archiving.has(job.id)) return;
    if (outcome === "done") {
      const answer = this.deps.db.get<{ text: string | null }>(
        "select json_extract(data, '$.text') as text from job_events where job_id = ? and turn_id = ? and kind = 'message.assistant' order by seq desc limit 1",
        [job.id, turnId],
      )?.text;
      const result = answer ? withoutReasoning(answer).trim() : "";
      this.reportToParent(job, "completed", {
        summary: result ? summarize(result) : "It finished without an answer in words.",
        result,
      });
      return;
    }
    if (outcome === "failed")
      this.reportHelperDeath(job, error?.message ?? "The harness reported a failure.", "failed");
    else
      this.reportHelperDeath(
        job,
        this.closingAll
          ? "TurnPanel stopped it while shutting down or moving the space. Send it a message to continue."
          : outcome === "interrupted"
            ? "It was cut off partway."
            : (error?.message ?? "It was stopped."),
        "stopped",
      );
  }

  /** When each owner's account with a harness was last read after a turn, so a busy job doesn't read it per turn. */
  private readonly usageReadAfterTurn = new Map<string, number>();

  private readUsageAfterTurn(job: Job): void {
    if (!this.deps.usageAfterTurn || this.paused) return;
    const key = `${job.ownerId}/${job.harness}`;
    const now = this.clock().getTime();
    if (now - (this.usageReadAfterTurn.get(key) ?? 0) < 60_000) return;
    this.usageReadAfterTurn.set(key, now);
    void this.deps.usageAfterTurn(job).catch(() => {});
  }

  private readonly resumedUsageAgents = new Map<
    string,
    { titles: string[]; timer: ReturnType<typeof setTimeout> }
  >();

  private noteUsageResumed(parent: Job, title: string): void {
    const pending = this.resumedUsageAgents.get(parent.id);
    if (pending) {
      pending.titles.push(title);
      return;
    }
    const titles = [title];
    const timer = setTimeout(() => {
      this.resumedUsageAgents.delete(parent.id);
      try {
        const text = `Resumed ${titles.length} sub-agents that stopped at the usage limit: ${titles.join(", ")}.`;
        this.append(this.get(parent.id), [
          {
            kind: "notice",
            data: {
              level: "info",
              code: "usage_tree_resumed",
              text,
            },
          },
        ]);
        void this.deliverHelperReports(parent.id);
      } catch {
        /* The job was deleted. */
      }
    }, 50);
    timer.unref?.();
    this.resumedUsageAgents.set(parent.id, { titles, timer });
  }

  private readonly usagePauseTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private usageChildren(jobId: string): Job[] {
    return this.deps.db
      .all<JobRow>(
        "with recursive tree(id) as (select id from jobs where parent_job_id = ? union all select j.id from jobs j join tree t on j.parent_job_id = t.id) select jobs.* from jobs join tree on jobs.id = tree.id where status = 'paused_usage_limit' and archived_at is null and owner_id = (select owner_id from jobs where id = ?) and harness = (select harness from jobs where id = ?) and ((select resumes_at from jobs where id = ?) is null or resumes_at = (select resumes_at from jobs where id = ?))",
        [jobId, jobId, jobId, jobId, jobId],
      )
      .map((row) => this.toJob(row));
  }

  private pauseUsage(job: Job, resetsAt?: string): void {
    const at =
      resetsAt && Number.isFinite(Date.parse(resetsAt))
        ? resetsAt
        : new Date(this.clock().getTime() + 3600000).toISOString();
    const matchingChildren = this.usageChildren(job.id).filter(
      (child) =>
        job.status === "paused_usage_limit" ||
        (child.resumesAt && Math.abs(Date.parse(child.resumesAt) - Date.parse(at)) <= 1000),
    );
    for (const child of matchingChildren) {
      if (child.resumesAt === at) continue;
      this.deps.db.run("update jobs set resumes_at = ? where id = ?", [at, child.id]);
      this.append(child, [{ kind: "job.status", data: { status: "paused_usage_limit", resumesAt: at } }]);
      this.publishSummary(this.get(child.id));
    }
    this.deps.db.run("update jobs set resumes_at = ? where id = ?", [at, job.id]);
    const current = this.get(job.id);
    if (current.status === "paused_usage_limit")
      this.append(current, [{ kind: "job.status", data: { status: "paused_usage_limit", resumesAt: at } }]);
    else this.setStatus(current, "paused_usage_limit");
    this.publishSummary(this.get(job.id));
    if (job.status !== "paused_usage_limit") {
      this.queueUsagePause(isSubagent(job) ? (job.parentJobId ?? job.id) : job.id);
      this.reportToParent(job, "paused", {
        summary: `It reached its account's usage limit and continues by itself once usage resets (${at}).`,
        resetsAt: at,
      });
    }
  }

  /** Coalesce one burst, including child-only limits while the parent is between turns. */
  private queueUsagePause(
    jobId: string,
    error?: { code: string; message: string; retryable: boolean; resetsAt?: string },
  ): void {
    let ancestor = this.get(jobId);
    while (isSubagent(ancestor) && ancestor.parentJobId) ancestor = this.get(ancestor.parentJobId);
    jobId = ancestor.id;
    if (this.usagePauseTimers.has(jobId)) return;
    const pausedProcess = this.live.get(jobId);
    const timer = setTimeout(() => {
      let job: Job;
      try {
        job = this.get(jobId);
      } catch {
        return;
      }
      let children = this.usageChildren(jobId);
      if (!children.length && job.status !== "paused_usage_limit") {
        this.usagePauseTimers.delete(jobId);
        return;
      }
      const resetsAt = [job.resumesAt, ...children.map((c) => c.resumesAt)]
        .filter((at): at is string => Boolean(at))
        .sort()[0];
      if (
        children.length &&
        job.status !== "paused_usage_limit" &&
        !this.switching.has(jobId) &&
        !this.usageWaits.has(jobId)
      ) {
        const live = this.live.get(jobId);
        if (live && live === pausedProcess) {
          if (!live.turn) this.harnessTurn(job, live, newId("turn"));
          this.endTurn(
            this.get(jobId),
            live,
            "failed",
            error ?? {
              code: "rate_limited",
              message: "Sub-agents reached the usage limit.",
              retryable: true,
              ...(resetsAt ? { resetsAt } : {}),
            },
          );
        }
      }
      // Settling the parent pauses its other in-flight agents before the single summary is counted.
      children = this.usageChildren(jobId);
      job = this.get(jobId);
      const text = `${children.length ? `${children.length} sub-agents paused` : "Paused"}: usage limit${resetsAt ? `, resumes ${resetsAt}` : ""}.`;
      this.append(job, [{ kind: "notice", data: { level: "warning", code: "usage_paused", text } }]);
      this.usagePauseTimers.delete(jobId);
    }, 50);
    timer.unref?.();
    this.usagePauseTimers.set(jobId, timer);
  }

  private agentMessage(kind: string, summary: string, agentText: string): UserMessage {
    return {
      text: injectSystemNote({ noteId: newId("message"), kind, summary, agentText }),
      attachments: [],
    };
  }

  private restoreTurnNotes(message: UserMessage, context: SystemNote[]): void {
    const first = context[0];
    if (first)
      this.turnNotes.set(message, {
        ...first,
        noteId: newId("message"),
        agentText: context.map((note) => note.agentText).join("\n\n"),
      });
  }

  private withTurnNotes(message: UserMessage): UserMessage {
    const context = this.turnNotes.get(message);
    if (!context) return message;
    const note = readSystemNote(message.text);
    const text = note
      ? injectSystemNote({ ...note, agentText: `${note.agentText}\n\n${context.agentText}` })
      : `${message.text}\n\n${injectSystemNote(context)}`;
    return { ...message, text };
  }

  private usageMessage(job: Job): UserMessage {
    return this.agentMessage("usage.resumed", "Resumed after a usage limit", this.usageContinuation(job));
  }

  private usageContinuation(job: Job): string {
    const children = this.usageChildren(job.id).filter(isSubagent);
    if (!children.length) return CONTINUE_AFTER_LIMIT;
    const refs = children.map((c) => {
      const origin = c.origin;
      return `${c.title}: ${origin?.kind === "harness_subagent" ? (origin.agentId ?? origin.callId ?? c.id) : c.id}`;
    });
    return `${CONTINUE_AFTER_LIMIT}\nResume every following sub-agent in its existing session, including nested helpers, before continuing your own work. Use Agent with resume for harness agents, and jobs.resume for TurnPanel jobs. Do not start replacements. Report any agent that cannot resume and why.\n${refs.join("\n")}`;
  }

  async resumeUsage(jobId: string, by: ActorRef): Promise<void> {
    let job = this.get(jobId);
    if (job.status !== "paused_usage_limit")
      throw new ApiError("conflict", "This job is not paused for usage.");
    while (isSubagent(job) && job.parentJobId) job = this.get(job.parentJobId);
    if (job.archivedAt) throw new ApiError("conflict", "Restore this job before resuming it.");
    if (this.deps.accounts?.mayResume?.(job) === false || this.deps.accounts?.nextFree?.(job)) return;
    if (this.usageWaits.has(job.id)) await this.usageWaitDue(job.id);
    else
      await this.send(job.id, this.usageMessage(job), by, {
        background: true,
      });
  }

  // Several accounts (harnesses.md §6, "Several accounts")

  /** Says in the job, in words, what automatic switching did. */
  private noteAccountSwitch(
    job: Job,
    turnId: string | undefined,
    s: AccountSwitch,
    when: "starting" | "retrying" | "next_turn" | "stopped" | "continued" | "waiting",
  ): void {
    const accounts = s.kind === "exhausted" && s.accounts.length ? ` (${s.accounts.join(", ")})` : "";
    const text =
      s.kind === "exhausted"
        ? when === "waiting"
          ? `Every ${s.label} account TurnPanel switches between is out of usage or rate limited${accounts}. This job waits for usage and continues by itself once one resets.`
          : `Every ${s.label} account TurnPanel switches between is out of usage or rate limited${accounts}, so the job stopped. Send your message again once one resets, or add another account from your profile.`
        : when === "continued"
          ? `Usage limit reached on ${s.from}. Switched ${s.label} to ${s.to} and continued.`
          : `Switched ${s.label} from ${s.from} to ${s.to}${when === "starting" ? `, because ${s.from} ran out of usage.` : `: ${s.from} ran out of usage or hit a rate limit.`}${
              when === "retrying"
                ? " Sending your message again."
                : when === "next_turn"
                  ? " This job uses it from its next turn."
                  : when === "stopped"
                    ? " Send your message again to continue."
                    : ""
            }`;
    this.append(job, [
      {
        kind: "notice",
        ...(turnId ? { turnId } : {}),
        data: {
          level: s.kind === "exhausted" ? "warning" : "info",
          code: s.kind === "exhausted" ? "accounts_exhausted" : "account_switched",
          text,
        },
      },
    ]);
  }

  /**
   * The job's harness account ran out and automatic switching is on: the process ends (its account is fixed when it
   * starts) and the next account is put in use. With continuing by itself on (harnesses.md §6, "Continuing by
   * itself"), the job resumes its session on that account and is told to carry on, checking what its last call did;
   * otherwise the turn is sent again only when it did nothing that can't safely be done twice (no tool calls). Every
   * account out: the job waits for usage when it continues by itself, else it stops and says so; nothing goes round.
   */
  private async switchAccount(
    job: Job,
    live: Live,
    turnId: string | undefined,
    resetsAt: string | undefined,
  ): Promise<void> {
    // Messages sent while the account switches wait as they would for a starting harness.
    const queued = live.queue.splice(0);
    this.launching.set(job.id, queued);
    live.closing = true;
    this.clearIdle(live);
    this.live.delete(job.id);
    const by = turnId ? this.turnBy(job.id, turnId) : undefined;
    const auto = this.autoContinueFor(job, by);
    const inARow = this.autoContinued.get(job.id) ?? 0;
    const mayContinue = auto !== undefined && inARow < auto.limit;
    let outcome: AccountSwitch | undefined;
    try {
      outcome = await this.deps.accounts?.limited(job, "harness", {
        ...(resetsAt ? { resetsAt } : {}),
        continuing: mayContinue,
      });
    } catch {
      outcome = undefined;
    }
    await live.session.close().catch(() => {});
    const waiting = this.launching.get(job.id) ?? queued;
    this.launching.delete(job.id);
    let carriesOn = false;
    try {
      // Stopped or archived while the account switched: nothing more is sent.
      const stopped = this.stopWhenStarted.delete(job.id);
      const current = this.get(job.id);
      if (stopped || current.archivedAt) {
        if (outcome) this.noteAccountSwitch(current, turnId, outcome, "stopped");
        this.noteNotSent(current, turnId, waiting);
        return;
      }
      if (outcome?.kind === "exhausted") {
        this.noteAccountSwitch(current, turnId, outcome, "waiting");
        this.noteNotSent(current, turnId, waiting);
        this.waitForUsage(current, by ?? current.createdBy, outcome.resumeAt ?? resetsAt, 0);
        carriesOn = true;
        return;
      }
      // Nothing was switched after all (switching was turned off meanwhile): what was queued goes as it would.
      const retry = outcome && turnId ? this.retryable(job.id, turnId) : undefined;
      let first = retry;
      if (outcome && mayContinue && by && !outcome.billsExtra) {
        this.autoContinued.set(job.id, inARow + 1);
        this.noteAccountSwitch(current, turnId, outcome, "continued");
        first = this.usageChildren(current.id).length
          ? { message: this.usageMessage(current), by }
          : (retry ?? { message: this.usageMessage(current), by });
      } else if (outcome) {
        this.noteAccountSwitch(
          current,
          turnId,
          outcome,
          retry ? "retrying" : waiting.length ? "next_turn" : "stopped",
        );
        if (auto && !retry) this.noteNoAutoContinue(current, turnId, auto.limit, Boolean(outcome.billsExtra));
      }
      if (first) waiting.unshift(first);
      const [next, ...rest] = waiting;
      if (!next) {
        if (!outcome) {
          this.waitForUsage(current, by ?? current.createdBy, resetsAt, 0);
          carriesOn = true;
        }
        return;
      }
      carriesOn = true;
      await this.beginTurn(current, next.message, next.by).catch(() => {});
      // The rest wait behind it wherever it went: a running process, one still starting, or the line for a slot.
      const started = this.live.get(job.id);
      const starting = this.launching.get(job.id);
      if (started) started.queue.push(...rest);
      else if (starting) starting.push(...rest);
      else for (const r of rest) this.waiting.push({ jobId: job.id, message: r.message, by: r.by });
    } finally {
      this.switching.delete(job.id);
      this.admitWaiting();
      // It rests here: whoever watches it hears it settled, and a temporary job archives itself.
      if (!carriesOn) this.settledAgain(job.id);
    }
  }

  /** Messages queued behind a turn that won't be sent, said in the job. */
  private noteNotSent(job: Job, turnId: string | undefined, waiting: unknown[]): void {
    if (!waiting.length) return;
    this.append(job, [
      {
        kind: "notice",
        ...(turnId ? { turnId } : {}),
        data: {
          level: "warning",
          code: "queued_not_sent",
          text:
            waiting.length === 1
              ? "The message queued behind this one wasn't sent. Send it again."
              : `The ${waiting.length} messages queued behind this one weren't sent. Send them again.`,
        },
      },
    ]);
  }

  /** Why a job that may continue by itself didn't: it did so too often in a row, or the account bills extra. */
  private noteNoAutoContinue(job: Job, turnId: string | undefined, limit: number, billsExtra: boolean): void {
    const inARow = this.autoContinued.get(job.id) ?? 0;
    if (!billsExtra && inARow < limit) return;
    this.append(job, [
      {
        kind: "notice",
        ...(turnId ? { turnId } : {}),
        data: {
          level: "warning",
          code: "auto_continue_stopped",
          text: billsExtra
            ? "The account now in use bills extra usage, so this job doesn't continue on it by itself. Send a message to continue, or allow extra usage for automatic switching in your accounts."
            : `This job already continued by itself ${inARow === 1 ? "once" : `${inARow} times`} in a row after usage limits, so it waits for you. Send a message to continue.`,
        },
      },
    ]);
  }

  /** Whether a job continues by itself after a usage limit: the space's setting, and someone to continue it as. */
  private autoContinueFor(job: Job, by: ActorRef | undefined): { limit: number } | undefined {
    const setting = this.deps.settings.autoContinue?.();
    if (!setting?.enabled || !by || isSubagent(job) || job.archivedAt) return undefined;
    return { limit: Math.max(1, setting.limit) };
  }

  /** Who started a turn. */
  private turnBy(jobId: string, turnId: string): ActorRef | undefined {
    const row = this.deps.db.get<{ by: string | null }>(
      "select json_extract(data, '$.by') as by from job_events where job_id = ? and turn_id = ? and kind = 'turn.started' order by seq limit 1",
      [jobId, turnId],
    );
    return row?.by ? (JSON.parse(row.by) as ActorRef) : undefined;
  }

  /** Whether a job that seems settled is carrying on by itself: its account is switching, or it waits for usage. */
  continuesByItself(jobId: string): boolean {
    return this.switching.has(jobId) || this.usageWaits.has(jobId);
  }

  /** A job that carried on by itself came to rest after all: it is said again, for those waiting on it to settle. */
  private settledAgain(jobId: string): void {
    try {
      this.publishSummary(this.get(jobId));
    } catch {
      return;
    }
    this.archiveIfTemporary(jobId);
  }

  // Waiting for usage (harnesses.md §6, "Continuing by itself")

  /**
   * Every account the job may use is out: it waits, as a `wakeup` task TurnPanel keeps, until the first one is free
   * again (when the harness said when), then checks with a capped backoff if usage is still unavailable.
   */
  private waitForUsage(job: Job, by: ActorRef, resumeAt: string | undefined, checks: number): void {
    const before = this.usageWaits.get(job.id);
    if (before) clearTimeout(before.timer);
    const step = USAGE_WAIT_STEPS_MS[Math.min(checks, USAGE_WAIT_STEPS_MS.length - 1)] ?? 7200000;
    const now = this.clock().getTime();
    const reset = resumeAt ? Date.parse(resumeAt) : Number.NaN;
    const at = Number.isFinite(reset) ? Math.max(reset, now + (checks ? step : 1000)) : now + step;
    this.armUsageWait(job.id, by, new Date(at).toISOString(), checks);
    this.pauseUsage(this.get(job.id), new Date(at).toISOString());
  }

  private armUsageWait(jobId: string, by: ActorRef, dueAt: string, checks: number): void {
    const delay = Math.min(Math.max(Date.parse(dueAt) - this.clock().getTime(), 0), MAX_TIMER_MS);
    const timer = setTimeout(() => void this.usageWaitDue(jobId), delay);
    timer.unref?.();
    this.usageWaits.set(jobId, { timer, by, checks });
    this.recordTask(this.get(jobId), {
      kind: "task.updated",
      data: { taskId: USAGE_WAIT_TASK, kind: "wakeup", title: "Waiting for usage", status: "running", dueAt },
    });
  }

  /** A wait for usage is due, or usage may be back: go on when an account has usage, else wait the next step. */
  private async usageWaitDue(jobId: string): Promise<void> {
    const wait = this.usageWaits.get(jobId);
    if (!wait) return;
    let job: Job;
    try {
      job = this.get(jobId);
    } catch {
      clearTimeout(wait.timer);
      this.usageWaits.delete(jobId);
      return;
    }
    if (job.archivedAt) {
      this.endUsageWait(jobId, "stopped");
      return;
    }
    if (this.deps.accounts?.mayResume?.(job) === false) {
      this.waitForUsage(job, wait.by, undefined, wait.checks + 1);
      return;
    }
    const next = this.deps.accounts?.nextFree?.(job) ?? null;
    if (next) {
      this.waitForUsage(job, wait.by, next, wait.checks + 1);
      return;
    }
    this.endUsageWait(jobId, "done");
    this.autoContinued.set(jobId, (this.autoContinued.get(jobId) ?? 0) + 1);
    this.append(job, [
      {
        kind: "notice",
        data: {
          level: "info",
          code: "continuing_after_limit",
          text: "Usage is back, so this job continues where it left off.",
        },
      },
    ]);
    try {
      await this.send(jobId, this.usageMessage(job), wait.by, {
        background: true,
      });
    } catch (err) {
      this.append(this.get(jobId), [
        {
          kind: "notice",
          data: {
            level: "warning",
            code: "resume_failed",
            text: `TurnPanel couldn't continue this after usage came back (${(err as Error).message}). Send a message to continue.`,
          },
        },
      ]);
      this.settledAgain(jobId);
    }
  }

  /** The wait is over: it went on (`done`), or someone sent a message, stopped or archived the job (`stopped`). */
  private endUsageWait(jobId: string, status: "done" | "stopped"): void {
    const wait = this.usageWaits.get(jobId);
    if (wait) clearTimeout(wait.timer);
    this.usageWaits.delete(jobId);
    let job: Job;
    try {
      job = this.get(jobId);
    } catch {
      return;
    }
    const task = job.tasks?.find((t) => t.taskId === USAGE_WAIT_TASK && t.status === "running");
    if (!task) return;
    this.recordTask(job, {
      kind: "task.updated",
      data: {
        taskId: USAGE_WAIT_TASK,
        kind: "wakeup",
        title: task.title,
        status,
        ...(task.dueAt ? { dueAt: task.dueAt } : {}),
      },
    });
  }

  /** Someone's accounts changed: their jobs waiting for usage on that harness check at once. */
  private usageMayBeBack(personId: string, service: string): void {
    for (const jobId of this.usageWaits.keys()) {
      let job: Job;
      try {
        job = this.get(jobId);
      } catch {
        continue;
      }
      if (job.ownerId !== personId || job.harness !== service) continue;
      // Later: the change may be in the middle of a switch.
      setTimeout(() => {
        try {
          if (this.usageWaits.has(jobId) && this.deps.accounts?.nextFree?.(this.get(jobId)) === null)
            void this.usageWaitDue(jobId);
        } catch {
          // Deleted meanwhile.
        }
      }, 0).unref?.();
    }
  }

  /** A new service has no timers: jobs that waited for usage before the restart wait again, until the same time. */
  private rearmUsageWaits(): void {
    const rows = this.deps.db.all<JobRow>(
      "select * from jobs where tasks is not null and archived_at is null",
    );
    for (const row of rows) {
      const job = this.toJob(row);
      const task = job.tasks?.find((t) => t.taskId === USAGE_WAIT_TASK && t.status === "running");
      if (!task) continue;
      const turn = this.deps.db.get<{ turn_id: string }>(
        "select turn_id from job_events where job_id = ? and kind = 'turn.started' order by seq desc limit 1",
        [job.id],
      );
      const by = turn ? this.turnBy(job.id, turn.turn_id) : undefined;
      if (!by) {
        this.endUsageWait(job.id, "stopped");
        continue;
      }
      this.armUsageWait(job.id, by, task.dueAt ?? this.now(), 0);
    }
  }

  /**
   * The message that began a failed turn, to send again on another account: only when the turn ran no tool and asked
   * nothing, so sending it again can't do anything twice.
   */
  private retryable(jobId: string, turnId: string): { message: UserMessage; by: ActorRef } | undefined {
    const rows = this.deps.db.all<{ kind: string; data: string }>(
      "select kind, data from job_events where job_id = ? and turn_id = ? order by seq",
      [jobId, turnId],
    );
    if (
      rows.some((r) =>
        ["tool.started", "approval.requested", "question.asked", "elicitation.requested"].includes(r.kind),
      )
    )
      return undefined;
    const started = rows.find((r) => r.kind === "turn.started");
    const input = rows.find(
      (r) =>
        r.kind === "message.user" ||
        (r.kind === "system.note" && (JSON.parse(r.data) as SystemNote).input === "turn"),
    );
    if (!started || !input) return undefined;
    const by = (JSON.parse(started.data) as { by: ActorRef }).by;
    let message: UserMessage;
    if (input.kind === "system.note") {
      const note = JSON.parse(input.data) as SystemNote;
      message = this.agentMessage(note.kind, note.summary, note.agentText);
    } else {
      const data = JSON.parse(input.data) as { text: string; attachments?: UserMessage["attachments"] };
      message = { text: data.text, attachments: data.attachments ?? [] };
    }
    const context = rows
      .filter((r) => r.kind === "system.note")
      .map((r) => JSON.parse(r.data) as SystemNote)
      .filter((note) => note.input === "context");
    this.restoreTurnNotes(message, context);
    return { message, by };
  }

  /**
   * GitHub's rate limit in a tool's output (git or gh): with automatic switching on, the next GitHub account is put
   * in use for jobs started from now on, and this job's process restarts with it after the turn (a safe point).
   */
  private watchGithubLimit(job: Job, live: Live, draft: JobEventDraft): void {
    if (live.githubLimited || !this.deps.accounts) return;
    // Only a call that failed counts, so a file or a page that merely mentions the words is never taken for it.
    if (draft.kind === "tool.output") {
      if (GITHUB_LIMIT.test(draft.data.text)) live.githubSuspects.add(draft.data.callId);
      return;
    }
    if (draft.kind !== "tool.ended") return;
    const suspect = live.githubSuspects.delete(draft.data.callId);
    if (draft.data.status !== "error") return;
    const text = `${draft.data.summary ?? ""}\n${draft.data.output?.truncatedPreview ?? ""}`;
    if (!(suspect || GITHUB_LIMIT.test(text)) || !this.deps.accounts.rotates(job, "github")) return;
    live.githubLimited = true;
    const turnId = live.turn?.turnId;
    void this.deps.accounts
      .limited(job, "github")
      .then((outcome) => {
        if (!outcome) return;
        if (outcome.kind === "switched") live.restartAfterTurn = true;
        this.append(this.get(job.id), [
          {
            kind: "notice",
            ...(turnId ? { turnId } : {}),
            data:
              outcome.kind === "switched"
                ? {
                    level: "info",
                    code: "account_switched",
                    text: `Switched GitHub from ${outcome.from} to ${outcome.to}: ${outcome.from} hit GitHub's rate limit. This job uses it from its next turn.`,
                  }
                : {
                    level: "warning",
                    code: "accounts_exhausted",
                    text: `Every GitHub account TurnPanel switches between is rate limited${outcome.accounts.length ? ` (${outcome.accounts.join(", ")})` : ""}. git and gh will fail until one resets.`,
                  },
          },
        ]);
      })
      .catch(() => {});
  }

  private titleSource(jobId: string): TitleSource {
    return (
      this.deps.db.get<{ title_source: TitleSource }>("select title_source from jobs where id = ?", [jobId])
        ?.title_source ?? "manual"
    );
  }

  /**
   * After a job's first finished turn, and only while no person has named it, asks the space's background model
   * for a short title and publishes it as \`job.title\` (jobs.md section 3). A failure leaves the current title.
   */
  private async suggestTitle(jobId: string): Promise<void> {
    try {
      const model = this.deps.titleModel?.(this.get(jobId));
      // A person's name and the job's own name both stand: the background model only fills in for neither.
      if (!model || ["manual", "agent"].includes(this.titleSource(jobId))) return;
      const done = this.deps.db.get<{ n: number }>(
        "select count(*) as n from job_events where job_id = ? and kind = 'turn.ended' and json_extract(data, '$.outcome') = 'done'",
        [jobId],
      );
      if (done?.n !== 1) return;
      const text = (kind: string, order: "asc" | "desc"): string =>
        this.deps.db.get<{ t: string | null }>(
          `select json_extract(data, '$.text') as t from job_events where job_id = ? and kind = ? order by seq ${order} limit 1`,
          [jobId, kind],
        )?.t ?? "";
      const title = await suggestTitle(model, {
        request: text("message.user", "asc"),
        // Replies recorded before reasoning was split out may still carry it inline.
        result: withoutReasoning(text("message.assistant", "desc")),
      });
      // A person may have renamed the job while the model was thinking.
      if (!title || ["manual", "agent"].includes(this.titleSource(jobId))) return;
      const job = this.get(jobId);
      this.deps.db.run("update jobs set title = ?, title_source = 'generated' where id = ?", [title, jobId]);
      this.append(job, [{ kind: "job.title", data: { title } }]);
      this.publishSummary(this.get(jobId));
    } catch {
      // The job was deleted or the store closed; the current title stands.
    }
  }

  private noteCrash(job: Job, err: unknown): void {
    const count = (this.crashes.get(job.id) ?? 0) + 1;
    this.crashes.set(job.id, count);
    if (count >= MAX_CRASHES) {
      this.append(job, [
        {
          kind: "error",
          data: {
            code: "harness_failed",
            message: `${job.harness} failed ${count} times in a row (${errorOf(err).message}).`,
            retryable: true,
          },
        },
      ]);
      this.setStatus(this.get(job.id), "failed");
    } else {
      this.setStatus(this.get(job.id), "idle");
    }
    this.admitWaiting();
  }

  // People in the loop

  async respond(
    jobId: string,
    requestId: string,
    given: RequestAnswer,
    by: PersonRef,
    opts: { director?: DirectorAnswer } = {},
  ): Promise<void> {
    const job = this.get(jobId);
    const pending = this.deps.db.get<{
      kind: "approval" | "question" | "elicitation";
      for_person: string | null;
    }>("select kind, for_person from pending_requests where id = ? and job_id = ? and resolved_at is null", [
      requestId,
      jobId,
    ]);
    if (!pending)
      throw new ApiError("not_found", "That request has already been answered, or doesn't exist.");
    if (pending.kind !== given.kind) {
      throw new ApiError(
        "invalid_input",
        pending.kind === "approval"
          ? "Answer an approval with one of its options."
          : pending.kind === "question"
            ? "Answer a question with text."
            : "Answer an elicitation with accept, decline or cancel.",
      );
    }
    const answer = given.kind === "elicitation" ? this.checkElicitation(jobId, requestId, given) : given;
    if (pending.for_person && pending.for_person !== by.id) {
      throw new ApiError("forbidden", "Only the person this request is for can answer it.");
    }
    if (!pending.for_person && !this.answersFor(job, by.id)) {
      throw new ApiError("forbidden", "Only the person who started this job can answer it.");
    }
    if (answer.kind === "approval" && answer.feedback) {
      const row = this.deps.db.get<{ options: string | null }>(
        "select json_extract(data, '$.options') as options from job_events where job_id = ? and kind = 'approval.requested' and json_extract(data, '$.approvalId') = ?",
        [jobId, requestId],
      );
      const options = JSON.parse(row?.options ?? "[]") as { id: string; feedback?: boolean }[];
      if (!options.some((o) => o.id === answer.optionId && o.feedback)) {
        throw new ApiError("invalid_input", "That option doesn't take a note. Answer without one.");
      }
    }
    const live = this.live.get(jobId);
    if (!live)
      throw new ApiError(
        "conflict",
        "The harness isn't running any more, so this request can't be answered.",
      );
    await this.answerRequest(live, requestId, answer);
    this.clearApprovalTimer(requestId);
    this.deps.db.run("update pending_requests set resolved_at = ? where id = ?", [this.now(), requestId]);
    this.append(job, [
      answer.kind === "approval"
        ? {
            kind: "approval.resolved",
            turnId: live.turn?.turnId,
            data: {
              approvalId: requestId,
              optionId: answer.optionId,
              by,
              ...(answer.feedback ? { feedback: answer.feedback } : {}),
              ...(opts.director ? { director: opts.director } : {}),
            },
          }
        : answer.kind === "question"
          ? {
              kind: "question.answered",
              turnId: live.turn?.turnId,
              data: {
                questionId: requestId,
                answer: answer.answer,
                by,
                ...(opts.director ? { director: opts.director } : {}),
              },
            }
          : {
              kind: "elicitation.resolved",
              turnId: live.turn?.turnId,
              data: {
                elicitationId: requestId,
                action: answer.action,
                ...(answer.content ? { content: answer.content } : {}),
                by,
                ...(opts.director ? { director: opts.director } : {}),
              },
            },
    ]);
    if (!this.openRequests(jobId) && live.turn) this.setStatus(this.get(jobId), "running");
  }

  /**
   * An elicitation's answer as the server will get it: a form's content checked against the form the server sent
   * (job-events.md section 2), and no content with a decline, a cancel or a URL.
   */
  private checkElicitation(
    jobId: string,
    elicitationId: string,
    answer: Extract<RequestAnswer, { kind: "elicitation" }>,
  ): Extract<RequestAnswer, { kind: "elicitation" }> {
    const row = this.deps.db.get<{ data: string }>(
      `select data from job_events where job_id = ? and kind = 'elicitation.requested'
         and json_extract(data, '$.elicitationId') = ?`,
      [jobId, elicitationId],
    );
    const asked = row ? (JSON.parse(row.data) as JobEventData<"elicitation.requested">) : undefined;
    if (answer.action !== "accept" || asked?.mode !== "form")
      return { kind: "elicitation", action: answer.action };
    const checked = validateElicitation(elicitationFields(asked.requestedSchema), answer.content ?? {});
    if (!checked.ok) {
      throw new ApiError("invalid_input", Object.values(checked.errors).join(" "), {
        fields: checked.errors,
      });
    }
    return { kind: "elicitation", action: "accept", content: checked.content };
  }

  /** Only the job's owner answers its requests (jobs.md section 9); a job that runs as the space is its admins'. */
  private answersFor(job: Job, personId: string): boolean {
    return job.ownerId === "space" ? this.deps.isSpaceAdmin(personId) : job.ownerId === personId;
  }

  /**
   * A message from someone who may answer the job's open questions declines them first, as Claude Code's "Chat
   * about this" does (jobs.md §4): otherwise the harness would hold the message behind a question nobody answers.
   * Approvals stay open; a message never decides one.
   */
  private async declineQuestions(job: Job, live: Live, by: ActorRef): Promise<void> {
    const person: PersonRef | undefined =
      by.type === "person" ? by : by.type === "key" ? { type: "person", id: by.personId } : undefined;
    if (!person) return;
    const owns = this.answersFor(job, person.id);
    // An MCP elicitation is cancelled the same way: the server hears the person dismissed it (MCP's `cancel`).
    const kinds = live.session.declineQuestion ? "('question', 'elicitation')" : "('elicitation')";
    const open = this.deps.db.all<{ id: string; kind: string; for_person: string | null }>(
      `select id, kind, for_person from pending_requests where job_id = ? and kind in ${kinds} and resolved_at is null order by created_at`,
      [job.id],
    );
    for (const q of open) {
      if (q.for_person ? q.for_person !== person.id : !owns) continue;
      if (q.kind === "elicitation") {
        try {
          await this.answerRequest(live, q.id, { kind: "elicitation", action: "cancel" });
        } catch {
          continue;
        }
      } else await live.session.declineQuestion?.(q.id);
      this.deps.db.run("update pending_requests set resolved_at = ? where id = ?", [this.now(), q.id]);
      this.append(job, [
        q.kind === "elicitation"
          ? {
              kind: "elicitation.resolved",
              turnId: live.turn?.turnId,
              data: { elicitationId: q.id, action: "cancel", by: person, declined: true },
            }
          : {
              kind: "question.answered",
              turnId: live.turn?.turnId,
              data: { questionId: q.id, answer: "", by: person, declined: true },
            },
      ]);
    }
    if (open.length && !this.openRequests(job.id) && live.turn) this.setStatus(this.get(job.id), "running");
  }

  /** Rejects an approval nobody answered in time and records it as the timeout's decision (jobs.md §4). */
  private armApprovalTimeout(
    jobId: string,
    approvalId: string,
    options: readonly { id: string; kind: string }[],
    ms: number,
  ): void {
    const timer = setTimeout(() => {
      this.approvalTimers.delete(approvalId);
      void this.rejectOnTimeout(jobId, approvalId, options);
    }, ms);
    timer.unref?.();
    this.approvalTimers.set(approvalId, timer);
  }

  private async rejectOnTimeout(
    jobId: string,
    approvalId: string,
    options: readonly { id: string; kind: string }[],
  ): Promise<void> {
    const open = this.deps.db.get(
      "select 1 as x from pending_requests where id = ? and job_id = ? and resolved_at is null",
      [approvalId, jobId],
    );
    const live = this.live.get(jobId);
    if (!open || !live) return;
    const reject =
      options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
    if (!reject) {
      // Nothing to answer with: ending the turn is the only safe way to refuse.
      await this.stop(jobId);
      return;
    }
    const job = this.get(jobId);
    try {
      await live.session.respond(approvalId, { kind: "approval", optionId: reject.id });
    } catch {
      return;
    }
    this.deps.db.run("update pending_requests set resolved_at = ? where id = ?", [this.now(), approvalId]);
    this.append(job, [
      {
        kind: "approval.resolved",
        turnId: live.turn?.turnId,
        data: { approvalId, optionId: reject.id, by: "timeout" },
      },
    ]);
    if (!this.openRequests(jobId) && live.turn) this.setStatus(this.get(jobId), "running");
  }

  private cancelPending(job: Job, by: "cancelled"): void {
    const open = this.deps.db.all<{ id: string; kind: string }>(
      "select id, kind from pending_requests where job_id = ? and resolved_at is null",
      [job.id],
    );
    if (!open.length) return;
    for (const r of open) {
      this.clearApprovalTimer(r.id);
      this.asks.get(r.id)?.({ action: "cancel" });
      this.asks.delete(r.id);
    }
    this.deps.db.run("update pending_requests set resolved_at = ? where job_id = ? and resolved_at is null", [
      this.now(),
      job.id,
    ]);
    this.append(
      job,
      open.map((r) =>
        r.kind === "approval"
          ? ({ kind: "approval.resolved", data: { approvalId: r.id, optionId: "", by } } as const)
          : r.kind === "elicitation"
            ? ({ kind: "elicitation.resolved", data: { elicitationId: r.id, action: "cancel", by } } as const)
            : ({ kind: "question.answered", data: { questionId: r.id, answer: "", by } } as const),
      ),
    );
  }

  /** An answer goes to whoever asked: TurnPanel itself (an integration's elicitation), or the harness. */
  private async answerRequest(live: Live, requestId: string, answer: RequestAnswer): Promise<void> {
    const ask = this.asks.get(requestId);
    if (!ask) {
      await live.session.respond(requestId, answer);
      return;
    }
    if (answer.kind !== "elicitation")
      throw new ApiError("invalid_input", "Answer an elicitation with accept, decline or cancel.");
    this.asks.delete(requestId);
    ask({ action: answer.action, ...(answer.content ? { content: answer.content } : {}) });
  }

  /**
   * Asks the person in a running job for input on behalf of an MCP server TurnPanel itself is a client of (an
   * integration, integrations.md): recorded as `elicitation.requested` in the job, so it is shown and answered like
   * one the harness passed on, and resolved through `respond`. `callId` is the job's tool call that reached the
   * server, when known. When `signal` aborts (the server gave up, the call ended) it is settled as cancelled.
   */
  ask(
    jobId: string,
    request: Omit<JobEventData<"elicitation.requested">, "elicitationId">,
    signal?: AbortSignal,
  ): Promise<{ action: ElicitationAction; content?: Record<string, unknown> }> {
    const job = this.get(jobId);
    const live = this.live.get(jobId);
    if (!live?.turn || job.archivedAt) return Promise.resolve({ action: "decline" });
    const elicitationId = newId("request");
    return new Promise((resolve) => {
      const settle = (answer: { action: ElicitationAction; content?: Record<string, unknown> }) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const onAbort = () => {
        if (!this.asks.has(elicitationId)) return;
        this.asks.delete(elicitationId);
        this.deps.db.run("update pending_requests set resolved_at = ? where id = ? and resolved_at is null", [
          this.now(),
          elicitationId,
        ]);
        const now = this.get(jobId);
        this.append(now, [
          {
            kind: "elicitation.resolved",
            turnId: this.live.get(jobId)?.turn?.turnId,
            data: { elicitationId, action: "cancel", by: "cancelled" },
          },
        ]);
        const still = this.live.get(jobId);
        if (!this.openRequests(jobId) && still?.turn) this.setStatus(now, "running");
        settle({ action: "cancel" });
      };
      this.asks.set(elicitationId, settle);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.ingest(job, live, {
        kind: "elicitation.requested",
        turnId: live.turn?.turnId,
        data: { elicitationId, ...request },
      });
    });
  }

  /**
   * The latest running call in a job to the registry tool `tool` (its MCP name ends a harness's name for it, such as
   * `mcp__turnpanel__int_docs_lookup` or `turnpanel.int_docs_lookup`), so what TurnPanel learns about the call (an
   * MCP server's progress) lands on the right row.
   */
  runningCallOf(jobId: string, tool: string): string | undefined {
    const name = tool.replaceAll(".", "_");
    const rows = this.deps.db.all<{ kind: string; data: string }>(
      `select kind, data from job_events where job_id = ? and kind in ('tool.started', 'tool.ended')
         and seq > coalesce((select max(seq) from job_events where job_id = ? and kind = 'turn.started'), 0)
       order by seq`,
      [jobId, jobId],
    );
    const open = new Map<string, string>();
    for (const r of rows) {
      const d = JSON.parse(r.data) as { callId: string; name?: string };
      if (r.kind === "tool.started") open.set(d.callId, d.name ?? "");
      else open.delete(d.callId);
    }
    let found: string | undefined;
    for (const [callId, n] of open)
      if (n === name || n.endsWith(`__${name}`) || n.endsWith(`.${name}`)) found = callId;
    return found;
  }

  /** Records an MCP server's progress on a running call (integrations.md), as `tool.progress`. */
  noteProgress(
    jobId: string,
    callId: string,
    progress: { message?: string; progress?: number; total?: number },
  ): void {
    const live = this.live.get(jobId);
    if (!live?.turn) return;
    this.append(this.get(jobId), [
      { kind: "tool.progress", turnId: live.turn.turnId, data: { callId, ...progress } },
    ]);
  }

  private clearApprovalTimer(approvalId: string): void {
    const timer = this.approvalTimers.get(approvalId);
    if (timer) clearTimeout(timer);
    this.approvalTimers.delete(approvalId);
  }

  private openRequests(jobId: string): number {
    return (
      this.deps.db.get<{ n: number }>(
        "select count(*) as n from pending_requests where job_id = ? and resolved_at is null",
        [jobId],
      )?.n ?? 0
    );
  }

  // Stopping, archiving, deleting

  async stop(jobId: string): Promise<void> {
    const job = this.get(jobId);
    if (isSubagent(job) && !this.live.has(jobId)) {
      await this.stopSubagent(job);
      return;
    }
    const pauseTimer = this.usagePauseTimers.get(jobId);
    if (pauseTimer) clearTimeout(pauseTimer);
    this.usagePauseTimers.delete(jobId);
    if (this.usageWaits.has(jobId)) {
      this.endUsageWait(jobId, "stopped");
      this.setStatus(this.get(jobId), "idle");
      this.settledAgain(jobId);
      return;
    }
    const queuedAt = this.waiting.findIndex((w) => w.jobId === jobId);
    if (queuedAt >= 0) {
      this.waiting.splice(queuedAt, 1);
      this.setStatus(job, "idle");
      return;
    }
    // Messages a person sent behind the turn are kept: they go as the next turn once this one has stopped, as they
    // would have when it ended. What TurnPanel queued by itself waits for the next message instead.
    const launching = this.launching.get(jobId);
    if (launching) {
      this.launching.set(jobId, launching.filter(sentByPerson));
      this.stopWhenStarted.add(jobId);
      return;
    }
    const live = this.live.get(jobId);
    if (!live?.turn) return;
    live.queue = live.queue.filter(sentByPerson);
    const stopping = live.turn;
    this.stoppingTurns.add(stopping);
    await live.session.stop();
    // A quick stop may already have ended, or a queued continuation may have started another turn.
    if (live.turn !== stopping) return;
    live.stopTimer = setTimeout(() => {
      if (live.turn !== stopping) return;
      live.closing = true;
      void live.session.close();
    }, this.stopGraceMs);
  }

  /**
   * Stops one of a harness's own sub-agents on its own, where the harness can (ACP's per-child `session/cancel`): its
   * parent's turn and its other sub-agents go on, and the harness reports the sub-agent's end.
   */
  private async stopSubagent(job: Job): Promise<void> {
    for (const live of this.live.values()) {
      for (const [key, run] of live.subagents) {
        if (run.jobId !== job.id || !run.turn) continue;
        if (!live.session.stopSubagent)
          throw new ApiError("conflict", `${job.harness} can't stop one of its sub-agents on its own.`);
        await live.session.stopSubagent(key);
        return;
      }
    }
  }

  /** Stops one running background task, where the harness can (jobs.stopTask). The job and its turn go on. */
  async stopTask(jobId: string, taskId: string): Promise<void> {
    const job = this.get(jobId);
    const task = job.tasks?.find((t) => t.taskId === taskId && t.status === "running");
    if (!task) throw new ApiError("not_found", "That task isn't running.");
    // Waiting for usage is TurnPanel's own: stopping it leaves the job for a person to continue.
    if (taskId === USAGE_WAIT_TASK) {
      this.endUsageWait(jobId, "stopped");
      this.settledAgain(jobId);
      return;
    }
    const live = this.live.get(jobId);
    if (!live?.session.stopTask || task.kind === "wakeup")
      throw new ApiError("invalid_input", `${job.harness} can't stop this task.`);
    await live.session.stopTask(taskId);
  }

  /**
   * Archives or restores a job together with its sub-agents (jobs.md section 5): every job under it, started with
   * jobs.start from it or run by its harness, all the way down. A fork is its own conversation and stays as it is.
   * A sub-agent archived along with a job records that job, so restoring the job brings back only those; one archived
   * on its own beforehand stays archived. Archiving or restoring a sub-agent by itself leaves its parent alone.
   */
  async archive(jobId: string, by: ActorRef, restore: boolean, reason?: "temporary"): Promise<Job> {
    const job = this.get(jobId);
    if (restore) {
      if (job.archivedAt) this.setArchived(job, by, true);
      for (const id of this.subAgentIds(jobId)) {
        const sub = this.get(id);
        if (sub.archivedAt && this.archivedWith(id) === jobId) this.setArchived(sub, by, true);
      }
    } else if (!job.archivedAt) {
      // A helper archived mid-work tells its parent so; one already done has nothing new to say.
      const busy = ["queued", "starting", "running", "waiting", "paused_usage_limit"].includes(job.status);
      this.archiving.add(jobId);
      try {
        await this.endForArchive(jobId);
      } finally {
        this.archiving.delete(jobId);
      }
      if (busy && reason !== "temporary")
        this.reportToParent(this.get(jobId), "stopped", { summary: "It was archived." });
      this.setArchived(job, by, false, reason ? { reason } : {});
      // Parents come first, so a harness's own sub-agents are settled by their parent's turn ending.
      for (const id of this.subAgentIds(jobId)) {
        if (this.get(id).archivedAt) continue;
        await this.endForArchive(id);
        this.setArchived(this.get(id), by, false, { withJobId: jobId });
      }
    }
    return this.get(jobId);
  }

  /** Whatever an archived job has going ends: a queued or starting turn is called off and its process closed. */
  private async endForArchive(jobId: string): Promise<void> {
    if (this.launching.has(jobId) || this.waiting.some((w) => w.jobId === jobId)) await this.stop(jobId);
    this.endUsageWait(jobId, "stopped");
    await this.closeProcess(jobId);
    // What the job left running in the space (its terminals, servers it started in the background) ends with it.
    await this.deps.endProcesses?.(this.get(jobId)).catch(() => {});
  }

  private setArchived(
    job: Job,
    by: ActorRef,
    restore: boolean,
    extra: { reason?: "temporary"; withJobId?: string } = {},
  ): void {
    if (restore) {
      this.deps.db.run("update jobs set archived_at = null where id = ?", [job.id]);
      this.append(job, [{ kind: "job.unarchived", data: { by } }]);
    } else {
      this.deps.db.run("update jobs set archived_at = ? where id = ?", [this.now(), job.id]);
      // An archived job leaves everyone's pins, so restoring it puts it back in the normal list.
      this.deps.db.run("delete from job_pins where job_id = ?", [job.id]);
      this.append(job, [{ kind: "job.archived", data: { by, ...extra } }]);
    }
    this.publishSummary(this.get(job.id));
  }

  /**
   * The jobs under a job, parents before their children, leaving out forks (their first event, `job.created`,
   * names `forkedFrom`) and whatever is under them.
   */
  private subAgentIds(jobId: string): string[] {
    return this.deps.db
      .all<{ id: string }>(
        `with recursive kids(id, depth) as (
           select ?, 0
           union all
           select j.id, k.depth + 1 from jobs j join kids k on j.parent_job_id = k.id
             where j.id != k.id and k.depth < 64
               and (select json_extract(e.data, '$.forkedFrom') from job_events e
                      where e.job_id = j.id order by e.seq limit 1) is null
         )
         select id from kids where depth > 0 order by depth`,
        [jobId],
      )
      .map((r) => r.id);
  }

  /** The job a job was archived along with, from its latest archive event; undefined when archived on its own. */
  private archivedWith(jobId: string): string | undefined {
    const row = this.deps.db.get<{ data: string }>(
      `select data from job_events where job_id = ? and kind in ('job.archived', 'job.unarchived')
         order by seq desc limit 1`,
      [jobId],
    );
    if (!row) return undefined;
    const data = JSON.parse(row.data) as { withJobId?: unknown };
    return typeof data.withJobId === "string" ? data.withJobId : undefined;
  }

  // Taking over (jobs.md section 9, "Taking over a job")

  /**
   * Makes `to` the job's owner. Whatever runs on the previous owner's accounts ends first: a running turn is stopped
   * (the harness's own cancel, a safe point), its process closed and any process of the job left in the space ended.
   * The harness's session stays behind with them (it is in their home, under their sign-in), so the next process
   * starts a new one from the transcript. A job that was busy continues by itself, as `to`.
   */
  /**
   * Moves the job to another harness (jobs.md section 5c). Nothing is copied or rewritten: the job keeps its
   * transcript, and with no session of the new harness's own, its next process picks the conversation up from it.
   */
  async switchHarness(jobId: string, harness: string, by: PersonRef): Promise<Job> {
    const job = this.get(jobId);
    this.refuseSubagent(job, "switch its harness");
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to continue.");
    if (job.harness === harness)
      throw new ApiError("invalid_input", "This job already runs on that harness.");
    const adapter = this.deps.adapter(harness);
    if (!adapter) {
      throw new ApiError(
        "invalid_input",
        `${harness} isn't installed in this space. Install it from the Tools page first.`,
      );
    }
    if (
      this.live.get(jobId)?.turn ||
      this.launching.has(jobId) ||
      ["queued", "starting"].includes(job.status) ||
      this.waiting.some((w) => w.jobId === jobId)
    ) {
      throw new ApiError("conflict", "This job is working. Stop it first, then switch harness.");
    }
    this.assertNotPaused();
    await this.closeProcess(jobId);
    const fallback = this.deps.settings.defaultHarnessModel();
    const model = fallback.harness === harness ? (fallback.model ?? null) : null;
    const modelOptions = fallback.harness === harness ? fallback.modelOptions : undefined;
    const permissionMode = this.spaceMode(harness) ?? adapter.defaultPermissionMode;
    this.crashes.delete(jobId);
    this.deps.db.run(
      "update jobs set harness = ?, model = ?, model_options = ?, permission_mode = ?, harness_session = null, updated_at = ? where id = ?",
      [
        harness,
        model,
        modelOptions && Object.keys(modelOptions).length > 0 ? JSON.stringify(modelOptions) : null,
        permissionMode,
        this.now(),
        jobId,
      ],
    );
    this.append(this.get(jobId), [
      {
        kind: "job.harness",
        data: {
          from: job.harness,
          to: harness,
          label: adapter.label,
          ...(model ? { model } : {}),
          permissionMode,
          by,
        },
      },
    ]);
    const current = this.get(jobId);
    if (current.status === "failed") this.setStatus(current, "idle");
    this.publishSummary(this.get(jobId));
    return this.get(jobId);
  }

  async takeOver(
    jobId: string,
    to: PersonRef,
    names: { fromName?: string | undefined; toName?: string | undefined } = {},
  ): Promise<Job> {
    const job = this.get(jobId);
    this.refuseSubagent(job, "take it over");
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to take it over.");
    if (job.ownerId === to.id) throw new ApiError("conflict", "This job is already yours.");
    if (this.launching.has(jobId)) {
      const label = this.deps.adapter(job.harness)?.label ?? job.harness;
      throw new ApiError(
        "conflict",
        `${label} is starting for this job. Try again in a moment, once it has started.`,
      );
    }
    const live = this.live.get(jobId);
    const waited = this.waiting.filter((w) => w.jobId === jobId).length;
    const busy = Boolean(live?.turn) || waited > 0;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (this.waiting[i]?.jobId === jobId) this.waiting.splice(i, 1);
    }
    if (live) {
      live.queue = [];
      if (live.turn) await live.session.stop().catch(() => {});
      await this.closeProcess(jobId);
    }
    await this.deps.endProcesses?.(job).catch(() => {});
    const now = this.now();
    const previous = [...(job.previousOwners ?? []), { id: job.ownerId, until: now }];
    this.crashes.delete(jobId);
    this.deps.db.transaction(() => {
      this.deps.db.run(
        "update jobs set owner_id = ?, previous_owners = ?, harness_session = null, updated_at = ? where id = ?",
        [to.id, JSON.stringify(previous), now, jobId],
      );
      // The sub-agents its harness ran are part of it, and follow it.
      this.deps.db.run(
        `with recursive kids(id) as (
           select id from jobs where parent_job_id = ? and json_extract(origin, '$.kind') = 'harness_subagent'
           union all
           select j.id from jobs j join kids k on j.parent_job_id = k.id
             where json_extract(j.origin, '$.kind') = 'harness_subagent'
         )
         update jobs set owner_id = ? where id in (select id from kids)`,
        [jobId, to.id],
      );
    });
    this.append(this.get(jobId), [
      {
        kind: "job.owner",
        data: {
          from: job.ownerId,
          to,
          by: to,
          ...(names.fromName ? { fromName: names.fromName } : {}),
          ...(names.toName ? { toName: names.toName } : {}),
        },
      },
    ]);
    const current = this.get(jobId);
    if (current.status === "failed" || current.status === "queued") this.setStatus(current, "idle");
    this.publishSummary(this.get(jobId));
    this.admitWaiting();
    if (busy) {
      try {
        await this.send(jobId, { text: continueAfterTakeover(names.toName), attachments: [] }, to, {
          background: true,
        });
      } catch (err) {
        this.append(this.get(jobId), [
          {
            kind: "notice",
            data: {
              level: "warning",
              code: "takeover_continue_failed",
              text: `This job couldn't continue by itself after the takeover (${(err as Error).message}). Send a message to continue.`,
            },
          },
        ]);
      }
    }
    return this.get(jobId);
  }

  // Editing, retrying, deleting and forking (jobs.md section 5b)

  /** The job's events with superseded history left out. */
  private effective(jobId: string): JobEvent[] {
    const all: JobEvent[] = [];
    for (let after = 0; ; ) {
      const page = this.deps.events.read(jobId, after, 1000);
      all.push(...page.events);
      if (!page.more) break;
      after = page.events.at(-1)?.seq ?? after;
    }
    return effectiveEvents(all);
  }

  private requireRewind(job: Job, what: string): void {
    const adapter = this.deps.adapter(job.harness);
    if (!adapter) {
      throw new ApiError("unavailable", `${job.harness} is no longer installed in this space.`);
    }
    if (!adapter.capabilities.rewind) {
      throw new ApiError(
        "conflict",
        `${adapter.label} can't continue from an earlier message, so you can't ${what}. Start a new job instead.`,
      );
    }
  }

  /** Where a user message sits among the user messages the harness has seen, counting the ones sent mid-turn. */
  private userMessageAt(events: JobEvent[], messageId: string) {
    let ordinal = 0;
    for (const e of events) {
      const inputId = harnessInputId(e);
      if (isHarnessTurnInput(e) && inputId === messageId) return { event: e, ordinal };
      if (inputId !== undefined) ordinal += 1;
    }
    throw new ApiError("not_found", "That message isn't in this job's conversation. Reload the job.");
  }

  /**
   * Continues the job from before a user message: the harness is reopened with that message and what follows
   * dropped from its own history, then `history.rewound` supersedes the same span in the events. The harness
   * goes first, so a failure leaves the job as it was.
   */
  private async rewind(
    jobId: string,
    messageId: string,
    reason: "edit" | "retry" | "delete",
    by: ActorRef,
    what: string,
  ): Promise<{ job: Job; text: string; attachments: UserMessage["attachments"] }> {
    const job = this.get(jobId);
    this.refuseSubagent(job, what);
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to continue.");
    this.requireRewind(job, what);
    const live = this.live.get(jobId);
    if (
      live?.turn ||
      this.launching.has(jobId) ||
      job.status === "queued" ||
      this.waiting.some((w) => w.jobId === jobId)
    ) {
      throw new ApiError("conflict", "This job is working. Stop it first, then try again.");
    }
    this.assertNotPaused();
    const { event, ordinal } = this.userMessageAt(this.effective(jobId), messageId);
    await this.closeProcess(jobId);
    this.setStatus(this.get(jobId), "starting");
    try {
      await this.launch(this.get(jobId), { rewindTo: ordinal }, by);
    } catch (err) {
      this.setStatus(this.get(jobId), "idle");
      throw ApiError.from(err);
    }
    this.append(this.get(jobId), [
      { kind: "history.rewound", data: { fromMessageId: messageId, reason, by } },
    ]);
    const after = this.get(jobId);
    this.setStatus(after, "idle");
    const kept = this.live.get(jobId);
    if (kept) this.scheduleIdle(jobId, kept);
    const data =
      event.kind === "message.user"
        ? event.data
        : event.kind === "system.note"
          ? { text: injectSystemNote({ ...event.data, noteId: newId("message") }), attachments: [] }
          : { text: "", attachments: [] };
    return { job: this.get(jobId), text: data.text, attachments: data.attachments };
  }

  /** Edit one of the job's user messages and run again from there. */
  async edit(jobId: string, messageId: string, message: UserMessage, by: ActorRef): Promise<void> {
    await this.rewind(jobId, messageId, "edit", by, "edit that message");
    await this.beginTurn(this.get(jobId), message, by);
  }

  /** Run a turn again with the same message; without a messageId, the latest. */
  async retry(jobId: string, messageId: string | undefined, by: ActorRef): Promise<void> {
    const events = this.effective(jobId);
    const target = messageId ?? events.filter(isHarnessTurnInput).map(harnessInputId).at(-1);
    if (!target) throw new ApiError("conflict", "This job has no message to run again.");
    const input = events.find((event) => isHarnessTurnInput(event) && harnessInputId(event) === target);
    const context = events.flatMap((event) =>
      event.kind === "system.note" && event.data.input === "context" && event.turnId === input?.turnId
        ? [event.data]
        : [],
    );
    const { text, attachments } = this.neverStarted(events, input?.turnId)
      ? this.rewindUnsent(jobId, target, by)
      : await this.rewind(jobId, target, "retry", by, "retry that turn");
    const message = { text, attachments };
    this.restoreTurnNotes(message, context);
    await this.beginTurn(this.get(jobId), message, by);
  }

  /**
   * Whether the turn ended because its harness couldn't start for a reason of the space's configuration (Codex's
   * sandbox, harnesses.md section 7), so the harness never took its message and nothing ran.
   */
  private neverStarted(events: JobEvent[], turnId: string | undefined): boolean {
    if (!turnId) return false;
    const ended = events.find((e) => e.kind === "turn.ended" && e.turnId === turnId);
    if (ended?.kind !== "turn.ended" || ended.data.outcome !== "failed") return false;
    // Only the last turn: one the harness did run after it has the conversation without this message.
    if (events.some((e) => e.kind === "turn.started" && e.seq > ended.seq)) return false;
    return SANDBOX_FAILURES.has(ended.data.error?.code ?? "");
  }

  /**
   * Retrying a message the harness never took needs nothing of the harness, so any harness can, rewind or not: the
   * transcript goes back to before it and the message is sent again.
   */
  private rewindUnsent(
    jobId: string,
    messageId: string,
    by: ActorRef,
  ): { text: string; attachments: UserMessage["attachments"] } {
    const job = this.get(jobId);
    this.refuseSubagent(job, "retry that turn");
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to continue.");
    if (
      this.live.get(jobId)?.turn ||
      this.launching.has(jobId) ||
      job.status === "queued" ||
      this.waiting.some((w) => w.jobId === jobId)
    ) {
      throw new ApiError("conflict", "This job is working. Stop it first, then try again.");
    }
    this.assertNotPaused();
    const { event } = this.userMessageAt(this.effective(jobId), messageId);
    this.append(job, [{ kind: "history.rewound", data: { fromMessageId: messageId, reason: "retry", by } }]);
    if (event.kind === "message.user") return { text: event.data.text, attachments: event.data.attachments };
    if (event.kind === "system.note")
      return { text: injectSystemNote({ ...event.data, noteId: newId("message") }), attachments: [] };
    return { text: "", attachments: [] };
  }

  /** Take a message and what follows out of the conversation. */
  async deleteMessage(jobId: string, messageId: string, by: ActorRef): Promise<void> {
    await this.rewind(jobId, messageId, "delete", by, "delete that message");
  }

  /** Start a new job from this job's history, up to the end of the turn of `messageId` (or all of it). */
  async fork(
    jobId: string,
    opts: { messageId?: string; title?: string; owner: string; createdBy: ActorRef },
  ): Promise<Job> {
    const source = this.get(jobId);
    this.refuseSubagent(source, "fork it");
    this.requireRewind(source, "fork it");
    this.assertNotPaused();
    const row = this.deps.db.get<{ harness_session: string | null }>(
      "select harness_session from jobs where id = ?",
      [jobId],
    );
    if (!row?.harness_session) {
      throw new ApiError("conflict", "This job hasn't started its harness yet, so there is nothing to fork.");
    }
    const events = this.effective(jobId);
    let cutSeq = events.at(-1)?.seq ?? 0;
    if (opts.messageId) {
      const at = events.find(
        (e) =>
          (e.kind === "message.user" || e.kind === "message.assistant") &&
          e.data.messageId === opts.messageId,
      );
      if (!at?.turnId) {
        throw new ApiError("not_found", "That message isn't in this job's conversation. Reload the job.");
      }
      cutSeq = Math.max(...events.filter((e) => e.turnId === at.turnId).map((e) => e.seq));
    }
    const turnOpen = events
      .filter((e) => e.seq <= cutSeq && e.turnId)
      .some((e) => {
        return (
          e.kind === "turn.started" && !events.some((x) => x.kind === "turn.ended" && x.turnId === e.turnId)
        );
      });
    if (turnOpen) throw new ApiError("conflict", "That turn is still working. Stop it first, then fork.");
    const kept = events.filter((e) => e.seq <= cutSeq);
    const rewindTo = events.slice(kept.length).some((e) => harnessInputId(e) !== undefined)
      ? kept.filter((e) => harnessInputId(e) !== undefined).length
      : undefined;

    const id = newId("job");
    const now = this.now();
    const title = opts.title ?? `Fork of ${source.title}`.slice(0, 200);
    this.deps.db.run(
      `insert into jobs (id, title, title_source, harness, model, owner_id, created_by, status, parent_job_id, workdir, permission_mode, created_at, updated_at)
       values (?, ?, 'manual', ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?)`,
      [
        id,
        title,
        source.harness,
        source.model,
        opts.owner,
        JSON.stringify(opts.createdBy),
        source.id,
        source.workdir,
        source.permissionMode,
        now,
        now,
      ],
    );
    if (source.modelOptions) {
      this.deps.db.run("update jobs set model_options = ? where id = ?", [
        JSON.stringify(source.modelOptions),
        id,
      ]);
    }
    const job = this.get(id);
    try {
      await this.launch(
        job,
        {
          forkFrom: row.harness_session,
          ...(rewindTo !== undefined ? { rewindTo } : {}),
        },
        opts.createdBy,
      );
    } catch (err) {
      this.deps.db.run("delete from jobs where id = ?", [id]);
      throw ApiError.from(err);
    }
    const copied = transcript(kept).filter((e) => FORKED_KINDS.has(e.kind));
    this.append(job, [
      {
        kind: "job.created",
        data: {
          harness: source.harness,
          model: source.model ?? undefined,
          ...(source.modelOptions ? { modelOptions: source.modelOptions } : {}),
          createdBy: opts.createdBy,
          title,
          parentJobId: source.id,
          forkedFrom: { jobId: source.id, ...(opts.messageId ? { messageId: opts.messageId } : {}) },
        },
      },
      ...copied.map((e) => ({ kind: e.kind, turnId: e.turnId, data: e.data }) as JobEventDraft),
      {
        kind: "notice",
        data: {
          level: "info",
          code: "forked",
          text: `Forked from "${source.title}". It carries on from here; the original is unchanged.`,
        },
      },
    ]);
    this.setStatus(this.get(id), "idle");
    const live = this.live.get(id);
    if (live) this.scheduleIdle(id, live);
    this.publishSummary(this.get(id));
    return this.get(id);
  }

  /** Records a thumbs up or down on an assistant message. */
  feedback(jobId: string, messageId: string, rating: "up" | "down" | "none", by: PersonRef): void {
    const job = this.get(jobId);
    const found = this.effective(jobId).some(
      (e) => e.kind === "message.assistant" && e.data.messageId === messageId,
    );
    if (!found) {
      throw new ApiError("not_found", "That isn't an assistant message in this job. Reload the job.");
    }
    this.append(job, [{ kind: "message.feedback", data: { messageId, rating, by } }]);
  }

  // Pins (jobs.md section 3, "Pins")

  /** The jobs a person pinned in this space, first pinned first; archived ones are left out. */
  pins(personId: string): string[] {
    return this.deps.db
      .all<{ job_id: string }>(
        `select p.job_id from job_pins p join jobs j on j.id = p.job_id
         where p.user_id = ? and j.archived_at is null order by p.pinned_at, p.rowid`,
        [personId],
      )
      .map((r) => r.job_id);
  }

  /** Pins a job for a person, or unpins it. Pinning one that is already pinned keeps its place. */
  pin(personId: string, jobId: string, pinned: boolean): string[] {
    if (!pinned) {
      this.deps.db.run("delete from job_pins where user_id = ? and job_id = ?", [personId, jobId]);
      return this.pins(personId);
    }
    if (this.get(jobId).archivedAt) {
      throw new ApiError("conflict", "That job is archived. Restore it before pinning it.");
    }
    this.deps.db.run(
      "insert into job_pins (user_id, job_id, pinned_at) values (?, ?, ?) on conflict do nothing",
      [personId, jobId, this.now()],
    );
    return this.pins(personId);
  }

  /** Writes a notice into the job's transcript (the browser asking for a person, for example). */
  notice(jobId: string, data: { level: "info" | "warning"; code: string; text: string }): void {
    const job = this.get(jobId);
    const turnId = this.live.get(jobId)?.turn?.turnId;
    this.append(job, [{ kind: "notice", ...(turnId ? { turnId } : {}), data }]);
  }

  private compactDirector(job: Job, live: Live): void {
    if (
      this.live.get(job.id) !== live ||
      live.closing ||
      live.turn ||
      live.queue.length ||
      live.directorContext !== "due" ||
      !live.session.compact ||
      !this.deps.adapter(job.harness)?.capabilities.compaction
    )
      return;
    live.directorContext = "requested";
    void this.compact(job.id).catch(() => {
      if (this.live.get(job.id) === live && !live.closing)
        this.append(job, [
          {
            kind: "notice",
            data: {
              level: "warning",
              code: "compaction_failed",
              text: "Director could not compact this conversation. Your history is still available.",
            },
          },
        ]);
    });
  }

  /** Asks the harness to compact its context now (jobs.compact). */
  async compact(jobId: string): Promise<void> {
    const job = this.get(jobId);
    this.refuseSubagent(job, "compact it");
    const live = this.live.get(jobId);
    if (!live) {
      throw new ApiError("conflict", "This job has no running harness to compact. Send it a message first.");
    }
    if (!live.session.compact || !this.deps.adapter(job.harness)?.capabilities.compaction) {
      throw new ApiError(
        "conflict",
        `${job.harness} can't compact on request. It compacts by itself when it needs to.`,
      );
    }
    await live.session.compact();
  }

  /** Changes the model from the next turn on and tells the running harness (jobs.setModel). */
  async setModel(jobId: string, model: string, by: PersonRef, options?: ModelOptions): Promise<void> {
    const job = this.get(jobId);
    this.refuseSubagent(job, "change its model");
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to continue.");
    const chosen = options && Object.keys(options).length > 0 ? options : undefined;
    if (job.model === model && sameOptions(job.modelOptions, chosen)) return;
    this.deps.db.run("update jobs set model = ?, model_options = ? where id = ?", [
      model,
      chosen ? JSON.stringify(chosen) : null,
      jobId,
    ]);
    this.append(job, [
      {
        kind: "job.model",
        data: {
          ...(job.model ? { from: job.model } : {}),
          to: model,
          ...(chosen ? { options: chosen } : {}),
          by,
        },
      },
    ]);
    const live = this.live.get(jobId);
    const taken = live?.session.setModel ? await live.session.setModel(model, chosen) : undefined;
    if (job.harness === "codex" && model !== HARNESS_DEFAULT_MODEL && job.model !== model) {
      this.append(job, [
        {
          kind: "notice",
          data: {
            level: "info",
            code: "codex_model_changed",
            text: `Codex will use ${model} on the next turn.`,
          },
        },
      ]);
    }
    // The running harness can't switch to it, but one started on it can: a new process, now when no turn runs,
    // otherwise when the turn ends, and the next turn resumes the session in it (as for a launch-config mode).
    if (live && taken === "restart") {
      if (live.turn) live.restartAfterTurn = true;
      else await this.closeProcess(jobId);
    }
    this.publishSummary(this.get(jobId));
    if (this.deps.prewarm) {
      const updated = this.get(jobId);
      void this.deps
        .prewarm(model, (e) => this.append(updated, [{ kind: "model.loading", data: e }]))
        .catch(() => {});
    }
  }

  /**
   * Changes the permission mode (jobs.setPermissionMode, harnesses.md §7): stored on the job for every later
   * process, recorded as `job.permission_mode`, and handed to the running harness. A harness whose mode is
   * launch config gets a new process: now when no turn runs, otherwise when the turn ends; the next turn resumes
   * the session in it. The mode is checked against the harness's own by the caller.
   */
  async setPermissionMode(
    jobId: string,
    mode: string,
    by: PersonRef,
    describe: { label: string; fromLabel?: string; byName?: string },
  ): Promise<{ applies: "now" | "next_turn"; changed: boolean }> {
    const job = this.get(jobId);
    this.refuseSubagent(job, "change its permission mode");
    if (job.archivedAt) throw new ApiError("conflict", "This job is archived. Restore it to continue.");
    if (job.permissionMode === mode) return { applies: "now", changed: false };
    if (isAlwaysAllow(job.harness, mode) && !this.alwaysAllowed())
      throw new ApiError("forbidden", ALWAYS_ALLOW_OFF);
    const live = this.live.get(jobId);
    let applies: "now" | "next_turn" = "next_turn";
    let restart = false;
    let allowOpen = false;
    if (live) {
      const adapter = this.deps.adapter(job.harness);
      const taken = live.session.setPermissionMode
        ? await live.session.setPermissionMode(mode)
        : adapter?.capabilities.resume
          ? "restart"
          : undefined;
      if (!taken) {
        throw new ApiError(
          "conflict",
          `${adapter?.label ?? job.harness} can't change its permission mode in a running job. Start a new job in this mode.`,
        );
      }
      if (taken === "now" || taken === "now_then_restart") applies = "now";
      restart = taken === "restart" || taken === "now_then_restart";
      // A mode that never asks, in force now: what was already waiting is allowed too, as the mode would have.
      allowOpen = taken === "now_then_restart" || (taken === "now" && isAlwaysAllow(job.harness, mode));
    }
    this.deps.db.run("update jobs set permission_mode = ? where id = ?", [mode, jobId]);
    const turnId = live?.turn?.turnId;
    this.append(job, [
      {
        kind: "job.permission_mode",
        ...(turnId ? { turnId } : {}),
        data: {
          from: job.permissionMode,
          to: mode,
          label: describe.label,
          ...(describe.fromLabel ? { fromLabel: describe.fromLabel } : {}),
          by,
          ...(describe.byName ? { byName: describe.byName } : {}),
          applies,
        },
      },
    ]);
    // An edits mode in force now allows the edits already waiting, natively or through TurnPanel's own layer.
    const editsOnly = applies === "now" && permissionModeOf(job.harness, mode)?.level === "edits";
    if (allowOpen || editsOnly) await this.allowOpenApprovals(jobId, by, editsOnly && !allowOpen);
    if (restart && live) {
      if (live.turn) live.restartAfterTurn = true;
      else await this.closeProcess(jobId);
    }
    return { applies, changed: true };
  }

  /**
   * The option TurnPanel answers an approval with itself (harnesses.md §7, ticket #133): the harness's allow-once,
   * when the job's mode is one TurnPanel makes real (`autoApprove`) and covers it. Plans and requests for someone
   * other than the owner always wait for a person, and nothing is allowed while an admin has turned Always allow off.
   */
  private autoAllowOption(job: Job, data: JobEventData<"approval.requested">): string | undefined {
    if (
      !data.plan &&
      !data.delegatedRead &&
      !data.forPerson &&
      this.callsTurnpanelTool(job, data.callId) &&
      this.deps.isDirectorJob?.(job)
    )
      return data.options.find((o) => o.kind === "allow_once")?.id;
    const mode = permissionModeOf(job.harness, job.permissionMode);
    if (!mode?.autoApprove || data.plan) return undefined;
    if (data.forPerson && data.forPerson.id !== job.ownerId) return undefined;
    if (mode.autoApprove === "edits" && data.action !== "edit" && data.action !== "write") return undefined;
    if (isAlwaysAllow(job.harness, mode.id) && !this.alwaysAllowed()) return undefined;
    return data.options.find((o) => o.kind === "allow_once")?.id;
  }

  /**
   * Answers an approval in the job's mode, recorded as `approval.resolved` with `auto` in the name of whoever chose
   * the mode, so its tool row says "Auto-allowed". If the harness won't take the answer it waits for a person.
   */
  private async autoAllow(
    jobId: string,
    approvalId: string,
    optionId: string,
    grant?: DirectorAnswer,
  ): Promise<boolean> {
    const live = this.live.get(jobId);
    try {
      if (!live) throw new Error("no harness");
      await this.answerRequest(live, approvalId, { kind: "approval", optionId });
    } catch {
      this.setStatus(this.get(jobId), "waiting");
      return false;
    }
    const job = this.get(jobId);
    this.clearApprovalTimer(approvalId);
    this.deps.db.run("update pending_requests set resolved_at = ? where id = ?", [this.now(), approvalId]);
    this.append(job, [
      {
        kind: "approval.resolved",
        ...(live.turn ? { turnId: live.turn.turnId } : {}),
        data: {
          approvalId,
          optionId,
          ...(grant
            ? { by: { type: "person" as const, id: job.ownerId }, director: grant }
            : { by: this.modeChooser(job), auto: true as const }),
        },
      },
    ]);
    return true;
  }

  /**
   * While the job service is answering an approval itself in the job's mode: settles to whether it allowed it (false
   * means it now waits for a person). Undefined for an approval that waits for a person from the start.
   */
  autoAllowing(jobId: string, approvalId: string): Promise<boolean> | undefined {
    return this.autoAllows.get(`${jobId}:${approvalId}`);
  }

  /** The person whose choice the job's permission mode is: whoever last changed it, else who started the job. */
  private modeChooser(job: Job): PersonRef {
    const row = this.deps.db.get<{ by: string | null }>(
      "select json_extract(data, '$.by') as by from job_events where job_id = ? and kind = 'job.permission_mode' order by seq desc limit 1",
      [job.id],
    );
    if (row?.by) return JSON.parse(row.by) as PersonRef;
    return job.createdBy.type === "person" ? job.createdBy : { type: "person", id: job.ownerId };
  }

  /** The mode a sub-job inherits from the job that started it, unless that is Always allow and it is turned off. */
  private inheritedMode(parentJobId: string | undefined, harness: string): string | undefined {
    if (!parentJobId) return undefined;
    const parent = this.get(parentJobId);
    const mode = inheritedPermissionMode(parent.harness, parent.permissionMode, harness);
    return mode && isAlwaysAllow(harness, mode) && !this.alwaysAllowed() ? undefined : mode;
  }

  /**
   * Apply an immediate mode change to covered queued approvals in the person's name. Plans and requests
   * only someone else may answer stay open; edit-only modes leave commands and unknown actions open too.
   */
  private async allowOpenApprovals(jobId: string, by: PersonRef, editsOnly = false): Promise<void> {
    const open = this.deps.db.all<{
      id: string;
      options: string;
      action: string | null;
      plan: number | null;
    }>(
      `select p.id, json_extract(e.data, '$.options') as options,
         json_extract(e.data, '$.action') as action, json_extract(e.data, '$.plan') as plan from pending_requests p
         join job_events e on e.job_id = p.job_id and e.kind = 'approval.requested'
           and json_extract(e.data, '$.approvalId') = p.id
       where p.job_id = ? and p.kind = 'approval' and p.resolved_at is null`,
      [jobId],
    );
    for (const r of open) {
      if (r.plan || (editsOnly && r.action !== "edit" && r.action !== "write")) continue;
      const options = JSON.parse(r.options) as { id: string; kind: string }[];
      const allow = options.find((o) => o.kind === "allow_once");
      if (!allow) continue;
      await this.respond(jobId, r.id, { kind: "approval", optionId: allow.id }, by).catch(() => {});
    }
  }

  /** Whether a call in the job is one of TurnPanel's own tools, by the name its `tool.started` gave. */
  private callsTurnpanelTool(job: Job, callId: string | undefined): boolean {
    if (!callId) return false;
    const row = this.deps.db.get<{ name: string | null }>(
      "select json_extract(data, '$.name') as name from job_events where job_id = ? and kind = 'tool.started' and json_extract(data, '$.callId') = ? order by seq desc limit 1",
      [job.id, callId],
    );
    return !!row?.name && normalizeToolName(row.name).source === "turnpanel";
  }

  /**
   * An open approval, question or elicitation, with when it was asked and what the harness asked, for the Director's
   * answering rules (director.md section 5). Undefined once it is answered or if it never existed.
   */
  pendingRequest(
    jobId: string,
    requestId: string,
  ):
    | {
        kind: "approval" | "question" | "elicitation";
        forPerson: string | null;
        createdAt: string;
        data: Record<string, unknown> | undefined;
      }
    | undefined {
    const row = this.deps.db.get<{
      kind: "approval" | "question" | "elicitation";
      for_person: string | null;
      created_at: string;
    }>(
      "select kind, for_person, created_at from pending_requests where id = ? and job_id = ? and resolved_at is null",
      [requestId, jobId],
    );
    if (!row) return undefined;
    const field =
      row.kind === "approval" ? "approvalId" : row.kind === "question" ? "questionId" : "elicitationId";
    const kind =
      row.kind === "approval"
        ? "approval.requested"
        : row.kind === "question"
          ? "question.asked"
          : "elicitation.requested";
    const event = this.deps.db.get<{ data: string }>(
      `select data from job_events where job_id = ? and kind = ? and json_extract(data, '$.${field}') = ? order by seq desc limit 1`,
      [jobId, kind, requestId],
    );
    return {
      kind: row.kind,
      forPerson: row.for_person,
      createdAt: row.created_at,
      data: event ? (JSON.parse(event.data) as Record<string, unknown>) : undefined,
    };
  }

  /**
   * Hands a job a system note (job-events.md, "Agent system notes"): steered into a running turn where the harness
   * can steer, otherwise sent as its own turn, which wakes an idle job. Used by the Director (director.md section 6).
   */
  deliverNote(jobId: string, note: SystemNote, onError?: (err: unknown) => void): void {
    if (this.closingAll) return;
    const job = this.get(jobId);
    if (job.archivedAt) return;
    const live = this.live.get(jobId);
    const message = { text: injectSystemNote(note), attachments: [] };
    if (note.kind === "director.events") this.directorEvents.set(message, note);
    if (
      live?.turn &&
      !live.closing &&
      live.session.steer &&
      this.deps.adapter(job.harness)?.capabilities.steering
    ) {
      this.append(job, [{ kind: "system.note", data: note }]);
      const messageId = newId("message");
      const turnId = live.turn.turnId;
      void live.session
        .steer(message, { turnId, messageId })
        .then(
          () => {
            this.append(job, [{ kind: "system.note", turnId, data: { ...note, input: "steer", messageId } }]);
          },
          () => {
            // A harness can reject steering as its turn winds down. Keep the note for the next turn
            // of the same session, without waking a session the person stopped or closed.
            if (live.closing || this.live.get(jobId) !== live || this.closingAll) return;
            if (live.turn) {
              if (!this.stoppingTurns.has(live.turn)) live.queue.push({ message, by: job.createdBy });
            } else {
              return this.send(jobId, message, job.createdBy, { background: true }).then(() => {});
            }
          },
        )
        .catch((err) => onError?.(err));
      return;
    }
    void this.send(jobId, message, job.createdBy, { background: true }).catch((err) => onError?.(err));
  }

  /** Whether a person's message waits for the job's turn to end (a system note doesn't count), director.md section 6. */
  hasPersonMessageWaiting(jobId: string): boolean {
    return (
      Boolean(this.live.get(jobId)?.queue.some((q) => !readSystemNote(q.message.text))) ||
      Boolean(this.launching.get(jobId)?.some((q) => !readSystemNote(q.message.text))) ||
      this.waiting.some((w) => w.jobId === jobId && !readSystemNote(w.message.text))
    );
  }

  /** Stops the job's turn and ends its harness process (a Director paused or turned off, director.md section 1). */
  async endProcess(jobId: string): Promise<void> {
    await this.stop(jobId).catch(() => {});
    await this.closeProcess(jobId);
  }

  /** Notify the owner’s live agents without changing processes or answering pending questions. */
  githubChanged(ownerId?: string): void {
    for (const [jobId, live] of this.live) {
      const job = this.get(jobId);
      if (live.closing || (ownerId !== undefined && job.ownerId !== ownerId)) continue;
      const text =
        "[System: GitHub connection changed. Check github_status; the next git/gh command uses the current connection. Continue pending GitHub work when access is available.]";
      const note = {
        noteId: newId("message"),
        kind: "github.changed",
        summary: "GitHub connection updated",
        agentText: text,
      };
      this.append(job, [{ kind: "system.note", data: note }]);
      const message = { text: injectSystemNote(note), attachments: [] };
      if (live.turn && live.session.steer && this.deps.adapter(job.harness)?.capabilities.steering) {
        const messageId = newId("message");
        const turnId = live.turn.turnId;
        void live.session
          .steer(message, { turnId, messageId })
          .then(() => {
            this.append(job, [{ kind: "system.note", turnId, data: { ...note, input: "steer", messageId } }]);
          })
          .catch(() => {});
      } else {
        void this.send(jobId, message, job.createdBy, { background: true }).catch(() => {});
      }
    }
  }

  /**
   * The variables or secrets a job gets changed (secrets.md §2): a running process keeps the environment it started
   * with, so each live job of `ownerId` (every live job when absent) gets a new process, now when no turn runs,
   * otherwise when the turn ends, and the next turn resumes the session in it with what is delivered then. A harness
   * that can't resume keeps its process, and gets the change in its next one.
   */
  deliveryChanged(ownerId?: string): void {
    for (const [jobId, live] of this.live) {
      if (live.closing) continue;
      const job = this.get(jobId);
      if (ownerId && job.ownerId !== ownerId) continue;
      if (!this.deps.adapter(job.harness)?.capabilities.resume) continue;
      if (live.turn) live.restartAfterTurn = true;
      else void this.restart(jobId, live);
    }
  }

  /**
   * A person signed in to `harness` again: a running process keeps the credential it started with, so each live job of
   * theirs on that harness gets a new process (now when no turn runs, else when the turn ends), and the next turn
   * resumes the session with the new sign-in.
   */
  harnessSignedIn(ownerId: string, harness: string): void {
    // A new sign-in is a fresh start for a job refused before, live or not.
    for (const jobId of [...this.authRestarted]) {
      try {
        const job = this.get(jobId);
        if (job.ownerId === ownerId && job.harness === harness) this.authRestarted.delete(jobId);
      } catch {
        this.authRestarted.delete(jobId);
      }
    }
    // The credential a job's process gets is its owner's (`launcherFor`), whoever sends the messages.
    for (const [jobId, live] of this.live) {
      if (live.closing) continue;
      let job: Job;
      try {
        job = this.get(jobId);
      } catch {
        continue;
      }
      if (job.ownerId !== ownerId || job.harness !== harness || !this.canResume(job)) continue;
      this.authRestarted.delete(jobId);
      // A process running a turn, or holding background work the job waits on, restarts when that ends.
      if (live.turn || this.waitsInBackground(jobId, live)) live.restartAfterTurn = true;
      else void this.restart(jobId, live).catch(() => {});
    }
    // A process still starting read the credential before this sign-in: it restarts once it is up.
    for (const jobId of this.launching.keys()) {
      try {
        const job = this.get(jobId);
        if (job.ownerId === ownerId && job.harness === harness && this.canResume(job))
          this.restartWhenStarted.add(jobId);
      } catch {
        // The job is gone.
      }
    }
  }

  private canResume(job: Job): boolean {
    return Boolean(this.deps.adapter(job.harness)?.capabilities.resume);
  }

  /** Ends a process after its turn so the next turn starts one with the job's new launch settings. */
  private async restart(jobId: string, live: Live): Promise<void> {
    const queued = live.queue.splice(0);
    live.closing = true;
    this.clearIdle(live);
    this.live.delete(jobId);
    await live.session.close().catch(() => {});
    if (this.closingAll) return;
    const [next, ...rest] = queued;
    if (!next) {
      this.admitWaiting();
      return;
    }
    await this.beginTurn(this.get(jobId), next.message, next.by).catch(() => {});
    const started = this.live.get(jobId);
    if (started) started.queue.push(...rest);
  }

  /**
   * Which job a shared MCP connection's "this job" tools should act on (jobs.md section 3, tickets #116 and #138).
   * Harness sub-agents share the parent's job token, so without this they rename or archive the parent.
   *
   * Prefers a pending `tool.started` for this tool from one conversation of the job (the root's own or a sub-agent's;
   * with several, the one whose reported arguments match `input`); else the sole running leaf harness_subagent under
   * the token job; else the token job when none are running; else ignored when several leaves are running at once.
   */
  resolveSharedMcpCaller(
    tokenJobId: string,
    tool: SharedMcpSelfTool,
    input?: Record<string, unknown>,
  ): SharedMcpCaller {
    this.get(tokenJobId);
    const live = this.live.get(tokenJobId);
    if (live) {
      const pending = [...live.pendingSelfTools.values()].filter((p) => p.tool === tool);
      let childIds = [...new Set(pending.map((p) => p.childJobId))];
      if (childIds.length > 1 && input) {
        const matching = pending.filter((p) => sameCallInput(p.input, input));
        if (matching.length) childIds = [...new Set(matching.map((p) => p.childJobId))];
      }
      const onlyPending = childIds.length === 1 ? childIds[0] : undefined;
      if (onlyPending) return { jobId: onlyPending };
      if (childIds.length > 1) return { ignored: AMBIGUOUS_CALLER };
    }
    const leaves = this.runningHarnessSubagentLeaves(tokenJobId);
    const onlyLeaf = leaves.length === 1 ? leaves[0] : undefined;
    if (leaves.length === 0) return { jobId: tokenJobId };
    if (onlyLeaf) return { jobId: onlyLeaf };
    return { ignored: AMBIGUOUS_CALLER };
  }

  /** Whether `jobId` is `rootId` or one of its sub-jobs at any depth: a job token's own tree. */
  inJobTree(rootId: string, jobId: string): boolean {
    let cur = this.deps.db.get<{ id: string; parent_job_id: string | null }>(
      "select id, parent_job_id from jobs where id = ?",
      [jobId],
    );
    for (let hops = 0; cur && hops < 64; hops += 1) {
      if (cur.id === rootId) return true;
      if (!cur.parent_job_id) return false;
      cur = this.deps.db.get("select id, parent_job_id from jobs where id = ?", [cur.parent_job_id]);
    }
    return false;
  }

  /** Running harness_subagent descendants with no running harness_subagent child of their own. */
  private runningHarnessSubagentLeaves(rootId: string): string[] {
    const rows = this.deps.db.all<{ id: string; parent_job_id: string | null }>(
      `with recursive kids(id, parent_job_id) as (
         select id, parent_job_id from jobs
           where parent_job_id = ? and json_extract(origin, '$.kind') = 'harness_subagent'
             and status = 'running' and archived_at is null
         union all
         select j.id, j.parent_job_id from jobs j join kids k on j.parent_job_id = k.id
           where json_extract(j.origin, '$.kind') = 'harness_subagent'
             and j.status = 'running' and j.archived_at is null
       )
       select id, parent_job_id from kids`,
      [rootId],
    );
    if (rows.length === 0) return [];
    const inTree = new Set(rows.map((r) => r.id));
    const hasRunningChild = new Set(
      rows.map((r) => r.parent_job_id).filter((id): id is string => id !== null && inTree.has(id)),
    );
    return rows.filter((r) => !hasRunningChild.has(r.id)).map((r) => r.id);
  }

  /**
   * The job names itself (`jobs.setTitle`, jobs.md section 3). Refused quietly once a person has named it: theirs
   * always wins. Returns whether the title changed. When the job token is shared with harness sub-agents, the call is
   * bound to the calling sub-agent's job (or ignored) so the parent keeps its title (ticket #116).
   */
  setTitleByAgent(
    jobId: string,
    raw: string,
  ): { title: string; changed: boolean; jobId?: string; ignored?: string } {
    const caller = this.resolveSharedMcpCaller(jobId, "jobs.setTitle", { title: raw });
    if ("ignored" in caller) {
      const job = this.get(jobId);
      return {
        title: job.title,
        changed: false,
        ignored: `${caller.ignored} A sub-agent doesn't name the job; the root conversation can call again once its sub-agents finish.`,
      };
    }
    const targetId = caller.jobId;
    const job = this.get(targetId);
    const title = normalizeTitle(raw).slice(0, 80);
    if (!title || this.titleSource(targetId) === "manual" || title === job.title)
      return { title: job.title, changed: false, jobId: targetId };
    this.deps.db.run("update jobs set title = ?, title_source = 'agent' where id = ?", [title, targetId]);
    this.append(job, [{ kind: "job.title", data: { title } }]);
    this.publishSummary(this.get(targetId));
    return { title, changed: true, jobId: targetId };
  }

  rename(jobId: string, title: string): Job {
    const job = this.get(jobId);
    this.deps.db.run("update jobs set title = ?, title_source = 'manual' where id = ?", [title, jobId]);
    this.append(job, [{ kind: "job.title", data: { title } }]);
    const updated = this.get(jobId);
    this.publishSummary(updated);
    return updated;
  }

  async delete(jobId: string): Promise<void> {
    this.get(jobId);
    const wait = this.usageWaits.get(jobId);
    if (wait) clearTimeout(wait.timer);
    this.usageWaits.delete(jobId);
    this.autoContinued.delete(jobId);
    await this.closeProcess(jobId);
    this.deps.db.transaction(() => {
      this.deps.db.run("delete from job_events where job_id = ?", [jobId]);
      this.deps.db.run("delete from job_blobs where job_id = ?", [jobId]);
      this.deps.db.run("delete from job_pins where job_id = ?", [jobId]);
      this.deps.db.run("delete from jobs where id = ?", [jobId]);
    });
    this.deps.hub.publish(`space:${this.deps.spaceId}:jobs`, { type: "job.deleted", jobId });
  }

  /** Before a planned VM restart: running turns become interrupted (jobs.md §6). */
  async interruptAll(): Promise<void> {
    for (const [jobId, live] of [...this.live]) {
      const job = this.get(jobId);
      if (live.turn) {
        await live.session.stop().catch(() => {});
        this.endTurn(job, live, "interrupted");
        this.append(this.get(jobId), [
          {
            kind: "notice",
            data: {
              level: "warning",
              code: "turn_interrupted",
              text: "The space restarted, so this turn was cut off. Send a message to continue.",
            },
          },
        ]);
      }
      live.closing = true;
      this.live.delete(jobId);
      this.clearIdle(live);
      await live.session.close().catch(() => {});
    }
  }

  async closeAll({ serverShutdown = false } = {}): Promise<void> {
    this.closingAll = true;
    for (const pending of this.helperDeliveries.values()) clearTimeout(pending.timer);
    this.helperDeliveries.clear();
    clearInterval(this.usageMonitor);
    this.usageMonitor = undefined;
    for (const pending of this.resumedUsageAgents.values()) clearTimeout(pending.timer);
    this.resumedUsageAgents.clear();
    for (const timer of this.usagePauseTimers.values()) clearTimeout(timer);
    this.usagePauseTimers.clear();
    for (const wait of this.usageWaits.values()) clearTimeout(wait.timer);
    this.usageWaits.clear();
    for (const jobId of [...this.live.keys()]) await this.closeProcess(jobId, serverShutdown);
  }

  private async closeProcess(jobId: string, serverShutdown = false): Promise<void> {
    const live = this.live.get(jobId);
    if (!live) return;
    live.closing = true;
    this.clearIdle(live);
    this.live.delete(jobId);
    this.authRestarted.delete(jobId);
    this.restartWhenStarted.delete(jobId);
    if (live.turn) {
      const job = this.get(jobId);
      // Director has already disconnected on shutdown. Leave its delegated turn for recoverAfterRestart,
      // which records the interruption, cancels stale requests and applies the usual continuation guards.
      const recover = serverShutdown && job.origin?.kind === "director" && !this.stoppingTurns.has(live.turn);
      if (!recover) this.endTurn(job, live, "stopped");
    }
    this.clearIdle(live);
    await live.session.close().catch(() => {});
  }

  private async checkUsageBurn(): Promise<void> {
    if (this.checkingUsage || this.paused || !this.deps.checkUsage) return;
    this.checkingUsage = true;
    try {
      const checked = new Set<string>();
      for (const row of this.deps.db.all<{ id: string }>(
        "select id from jobs where parent_job_id is null and archived_at is null",
      )) {
        const children = this.activeDescendants(row.id);
        if (!children.length && !["starting", "running", "waiting"].includes(this.get(row.id).status))
          continue;
        // A root can fan out across harnesses: read each account actually doing its work, not just its own.
        for (const candidate of [this.get(row.id), ...children.map((child) => this.get(child.id))]) {
          if (!this.usageMonitor) return;
          const key = `${candidate.ownerId}/${candidate.harness}`;
          if (checked.has(key)) continue;
          checked.add(key);
          // The broker still decides outside access, and each provider's refresh gate keeps its own pace.
          await this.deps.checkUsage(candidate).catch(() => {});
        }
      }
    } finally {
      this.checkingUsage = false;
    }
  }

  private activeDescendants(jobId: string): { id: string; harness: string; owner_id: string }[] {
    return this.deps.db.all(
      `with recursive children(id) as (
        select id from jobs where parent_job_id = ?
        union select j.id from jobs j join children c on j.parent_job_id = c.id
      ) select id, harness, owner_id from jobs where id in (select id from children)
        and status in ('starting', 'running', 'waiting')`,
      [jobId],
    );
  }

  /** Running descendants, including harness-native agents reported as child jobs. */
  runningSubagents(jobId: string): number {
    return this.activeDescendants(jobId).length;
  }

  /** How many of this space's jobs have a process of the harness running now (an update waits for them). */
  runningProcesses(harness: string): number {
    let n = 0;
    for (const jobId of this.live.keys()) {
      const row = this.deps.db.get<{ harness: string }>("select harness from jobs where id = ?", [jobId]);
      if (row?.harness === harness) n++;
    }
    return n;
  }

  /** A single durable warning per root job and account limit window, including after a server restart. */
  warnUsage(
    personId: string,
    harness: string,
    accountKey: string,
    windows: harnessTools.HarnessUsageWindow[],
  ): void {
    for (const row of this.deps.db.all<{ id: string }>(
      "select id from jobs where parent_job_id is null and archived_at is null",
    )) {
      const job = this.get(row.id);
      const children = this.activeDescendants(row.id);
      const count = children.length;
      if (!count && !["starting", "running", "waiting"].includes(job.status)) continue;
      if (
        !(job.ownerId === personId && job.harness === harness) &&
        !children.some((child) => child.owner_id === personId && child.harness === harness)
      )
        continue;
      for (const window of windows) {
        if (
          !window.resetsAt ||
          !Number.isFinite(Date.parse(window.resetsAt)) ||
          Date.parse(window.resetsAt) <= this.clock().getTime() ||
          window.usedPercent === null ||
          !Number.isFinite(window.usedPercent) ||
          window.usedPercent < 0 ||
          window.usedPercent > 100
        )
          continue;
        // Model-scoped and short request buckets aren't the account's session or weekly allowance.
        if (harness === "claude-code" && !["five_hour", "seven_day"].includes(window.id)) continue;
        const high = window.usedPercent >= 90;
        const projected = count >= 2 && window.minutesToLimit != null && window.minutesToLimit <= 10;
        if (!high && !projected) continue;
        const code = `usage_limit_${createHash("sha256")
          .update(JSON.stringify([accountKey, window.id, window.resetsAt]))
          .digest("hex")
          .slice(0, 24)}`;
        const previous = this.deps.db.get<{ data: string }>(
          "select data from job_events where job_id = ? and kind = 'notice' and json_extract(data, '$.code') = ? order by seq desc limit 1",
          [row.id, code],
        );
        const reading = `${window.label} usage at ${Math.round(window.usedPercent)}%, resets ${window.resetsAt}`;
        const text = high
          ? reading
          : `At this rate ${reading}; the limit is reached in ~${Math.ceil(window.minutesToLimit ?? 0)} min; ${count} sub-agents running. Scale down parallel work to preserve remaining usage.`;
        if (previous && JSON.parse(previous.data).text === text) continue;
        this.append(job, [{ kind: "notice", data: { level: "warning", code, text } }]);
        // Later samples update the UI's one line; the agent receives guidance only once per window.
        if (previous) continue;
        const live = this.live.get(job.id);
        const note = { text: `[TurnPanel system note] ${text}`, attachments: [] };
        // Steering reaches Claude Code inside its current turn; other harnesses receive it at the next turn.
        if (live?.turn && live.session.steer) {
          void live.session
            .steer(note, { turnId: live.turn.turnId, messageId: newId("message") })
            .catch(() => {});
        } else if (live?.turn) {
          live.queue.push({ message: note, by: job.createdBy });
        } else if (this.launching.has(job.id)) {
          this.launching.get(job.id)?.push({ message: note, by: job.createdBy });
        } else if (job.status === "idle") {
          void this.send(job.id, note, job.createdBy, { background: true }).catch(() => {});
        }
      }
    }
  }

  // Capacity (jobs.md §7)

  private readonly waiting: { jobId: string; message: UserMessage; by: ActorRef }[] = [];

  /** Whether one more job may run a turn now. A limit of 0 (or below) means no limit. */
  private hasFreeSlot(except: string): boolean {
    const limit = this.deps.settings.concurrentLimit();
    const active = new Set([...this.live].filter(([, live]) => live.turn).map(([id]) => id));
    for (const id of this.launching.keys()) active.add(id);
    active.delete(except);
    if (limit > 0 && active.size >= limit) return false;
    const subLimit = this.deps.settings.maxSubagents?.() ?? 0;
    if (subLimit <= 0 || !except || !this.get(except).parentJobId) return true;
    return [...active].filter((id) => this.get(id).parentJobId).length < subLimit;
  }

  private admitWaiting(): void {
    // Skip a blocked sub-job so it cannot hold up unrelated root jobs.
    for (let index = 0; index < this.waiting.length; ) {
      const next = this.waiting[index];
      if (!next) break;
      if (!this.hasFreeSlot(next.jobId)) {
        index++;
        continue;
      }
      this.waiting.splice(index, 1);
      void this.beginTurn(this.get(next.jobId), next.message, next.by).catch(() => {});
    }
  }

  // Idle processes (jobs.md §3)

  private scheduleIdle(jobId: string, live: Live): void {
    this.clearIdle(live);
    if (this.live.get(jobId) !== live) return;
    live.idleTimer = setTimeout(() => {
      if (live.turn) return;
      // Releasing the process would end what it runs in the background, so a job waiting on that keeps it.
      if (this.waitsInBackground(jobId, live)) this.scheduleIdle(jobId, live);
      else void this.closeProcess(jobId);
    }, this.deps.settings.idleTimeoutMs());
    live.idleTimer.unref?.();
  }

  /**
   * The process still has background work the job waits on (jobs.md section 3, "Waiting in the background"): a
   * running task, a sub-agent running in the background, or a wake-up until a while after it was due.
   */
  private waitsInBackground(jobId: string, live: Live): boolean {
    for (const run of live.subagents.values()) if (run.turn) return true;
    let tasks: JobTask[] = [];
    try {
      tasks = this.get(jobId).tasks ?? [];
    } catch {
      return false;
    }
    const now = Date.parse(this.now());
    return tasks.some(
      (t) =>
        t.status === "running" &&
        t.taskId !== USAGE_WAIT_TASK &&
        (t.kind !== "wakeup" || !t.dueAt || Date.parse(t.dueAt) + WAKEUP_GRACE_MS > now),
    );
  }

  private clearIdle(live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = undefined;
  }

  isRunning(jobId: string): boolean {
    return this.live.has(jobId);
  }

  // Helpers

  private append(job: Job, drafts: JobEventDraft[]): void {
    this.deps.events.append(job.id, drafts, this.deps.redactorFor?.(job));
  }

  private setStatus(job: Job, status: JobStatus, reason?: string): void {
    if (job.status === status) return;
    this.deps.db.run(
      "update jobs set status = ?, updated_at = ?, resumes_at = case when ? = 'paused_usage_limit' then resumes_at else null end where id = ?",
      [status, this.now(), status, job.id],
    );
    this.append(job, [
      {
        kind: "job.status",
        data: {
          status,
          ...(reason ? { reason } : {}),
          ...(status === "paused_usage_limit" && job.resumesAt ? { resumesAt: job.resumesAt } : {}),
        },
      },
    ]);
    this.publishSummary(this.get(job.id));
    // An app hears of the jobs it started (apps.md section 2, "Live data"), only if it holds tools:jobs.start.
    if (job.origin?.kind === "app") {
      this.deps.hub.publish(`space:${this.deps.spaceId}:apps`, {
        appId: job.origin.appId,
        topic: "job.status",
        data: { jobId: job.id, status, ...(reason ? { reason } : {}) },
        personId: job.ownerId,
      });
    }
    if (SETTLED.has(status)) this.archiveIfTemporary(job.id);
  }

  /**
   * A temporary job archives itself once its turn has ended and nothing waits on a person: idle (done or
   * stopped), failed or interrupted (including by a restart). Later, in the same tick, so the caller finishes
   * its own bookkeeping first. Attributed to whoever created the job, with reason `temporary`.
   */
  private archiveIfTemporary(jobId: string): void {
    queueMicrotask(() => {
      let job: Job;
      try {
        job = this.get(jobId);
      } catch {
        return;
      }
      if (!job.temporary || job.archivedAt || !SETTLED.has(job.status) || this.live.get(jobId)?.turn) return;
      // Its account switches, or it waits for usage: it isn't done yet.
      if (this.continuesByItself(jobId)) return;
      this.archive(jobId, job.createdBy, false, "temporary").catch(() => {});
    });
  }

  private publishSummary(job: Job): void {
    this.deps.hub.publish(`space:${this.deps.spaceId}:jobs`, {
      type: "job.updated",
      job: {
        id: job.id,
        title: job.title,
        status: job.status,
        resumesAt: job.resumesAt,
        archivedAt: job.archivedAt,
        updatedAt: job.updatedAt,
        harness: job.harness,
        ownerId: job.ownerId,
        tasks: job.tasks ?? [],
      },
    });
  }

  private now(): string {
    return this.clock().toISOString();
  }
}

function toJob(r: JobRow, spaceId: string): Job {
  return {
    id: r.id,
    spaceId,
    title: r.title ?? "Untitled job",
    harness: r.harness,
    model: r.model,
    ...(r.model_options ? { modelOptions: JSON.parse(r.model_options) as ModelOptions } : {}),
    ownerId: r.owner_id,
    ...(r.previous_owners
      ? { previousOwners: JSON.parse(r.previous_owners) as { id: string; until: string }[] }
      : {}),
    createdBy: JSON.parse(r.created_by) as ActorRef,
    status: r.status,
    ...(r.resumes_at ? { resumesAt: r.resumes_at } : {}),
    parentJobId: r.parent_job_id,
    ...(r.origin ? { origin: JSON.parse(r.origin) as JobOrigin } : {}),
    ...(r.temporary ? { temporary: true } : {}),
    ...(r.tasks ? { tasks: JSON.parse(r.tasks) as JobTask[] } : {}),
    workdir: r.workdir ?? "/work",
    permissionMode: r.permission_mode ?? "default",
    lastSeq: r.last_seq,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** A job its parent's harness ran as a sub-agent (jobs.md section 3): read-only. */
export const isSubagent = (job: Pick<Job, "origin">): boolean => job.origin?.kind === "harness_subagent";

function sameOptions(a: ModelOptions | undefined, b: ModelOptions | undefined): boolean {
  const ka = Object.keys(a ?? {});
  const kb = Object.keys(b ?? {});
  return ka.length === kb.length && ka.every((k) => a?.[k] === b?.[k]);
}

/** Errors from a harness's own start, as opposed to the space, the model or the sign-in. */
const startFailures = new WeakSet<object>();

/** The codes of a turn that failed because Codex's sandbox can't run where the job is (harnesses.md section 7). */
const SANDBOX_FAILURES = new Set(["space_sandbox_unavailable", "host_sandbox_unavailable"]);

function isSandboxFailure(err: unknown): err is ApiError & { details: { reason: string } } {
  return err instanceof ApiError && SANDBOX_FAILURES.has(String(err.details?.reason));
}

/** Codex's sandbox couldn't be checked (the probe didn't run): the space's moment, not the installation's. */
function isSandboxCheckFailure(err: unknown): boolean {
  return err instanceof ApiError && err.details?.reason === "sandbox_check_failed";
}

function errorOf(err: unknown): { code: string; message: string; retryable: boolean } {
  // A harness that wasn't signed in says so as it starts; sending again won't help until the person signs in.
  if (err instanceof ApiError && err.details?.reason === "auth_required")
    return { code: "auth_required", message: err.message, retryable: false };
  if (isSandboxFailure(err)) return { code: err.details.reason, message: err.message, retryable: false };
  if (err instanceof ApiError) return { code: err.code, message: err.message, retryable: true };
  if (err instanceof Error) return { code: "harness_error", message: err.message, retryable: true };
  return { code: "harness_error", message: "The harness stopped unexpectedly.", retryable: true };
}

/**
 * A reply with reasoning written inline (`<think>...</think>`, job-events.md) is recorded as a `thinking` event
 * and the reply without it, whichever harness sent it, so search, titles and voice only see what a person reads.
 */
export function splitInlineReasoning(
  draft: Extract<JobEventDraft, { kind: "message.assistant" }>,
): JobEventDraft[] {
  const split = splitReasoning(draft.data.text);
  const blocks = split.live ? [...split.closed, split.live] : split.closed;
  const reasoning = blocks
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join("\n\n");
  const turn = draft.turnId ? { turnId: draft.turnId } : {};
  return [
    ...(reasoning
      ? [{ kind: "thinking" as const, ...turn, data: { messageId: draft.data.messageId, text: reasoning } }]
      : []),
    { ...draft, data: { ...draft.data, text: split.visible.trim() } },
  ];
}

/** A queued message a person (or a program on their behalf) sent, rather than a note TurnPanel queued by itself. */
function sentByPerson(queued: { message: UserMessage }): boolean {
  return !readSystemNote(queued.message.text);
}
