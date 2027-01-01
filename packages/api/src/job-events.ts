import { z } from "zod";
import { harnessCommand } from "./commands.js";
import { elicitationAction, mcpToolResult } from "./mcp.js";
import { capabilityChange } from "./tools/apps.js";
import { workerNeed } from "./tools/requests.js";

// References (job-events.md §2, "References")
export const personRef = z.object({ type: z.literal("person"), id: z.string() });
export const automationRef = z.object({ type: z.literal("automation"), id: z.string() });
export const keyRef = z.object({ type: z.literal("key"), id: z.string(), personId: z.string() });
export const actorRef = z.discriminatedUnion("type", [personRef, automationRef, keyRef]);
export type PersonRef = z.infer<typeof personRef>;
export type ActorRef = z.infer<typeof actorRef>;

export const attachment = z.object({
  name: z.string(),
  mime: z.string(),
  bytes: z.number().int(),
  path: z.string(),
});
export const location = z.object({ path: z.string(), line: z.number().int().optional() });
export const fileDiff = z.object({
  path: z.string(),
  before: z.string().optional(),
  after: z.string().optional(),
  unified: z.string().optional(),
});
export const outputRef = z.object({
  blobId: z.string(),
  bytes: z.number().int(),
  truncatedPreview: z.string(),
});
export type Attachment = z.infer<typeof attachment>;

export const JOB_STATUSES = [
  "queued",
  "starting",
  "running",
  "waiting",
  "paused_usage_limit",
  "idle",
  "interrupted",
  "failed",
  "completed",
  "stopped",
  "superseded",
] as const;
export const jobStatus = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof jobStatus>;

/** Provider responses are untrusted. Only fixed guidance may cross into events and notifications. */
export function providerFailureMessage(detail: string): string {
  const auth =
    "The provider rejected access. Check the key and model permissions in Settings, Models, then try again.";
  const limit = "The provider is rate limiting requests. Wait a moment, then try again.";
  const outage = "The model service is temporarily unavailable. Try again later or choose another model.";
  if ([auth, limit, outage].includes(detail)) return detail;
  const status = detail.match(/^\s*(?:HTTP(?:\/[\d.]+)?\s+|status(?: code)?[: ]+)?(\d{3})\b/i)?.[1];
  if (status === "429") return limit;
  if (status === "401" || status === "403") return auth;
  if (status?.startsWith("5")) return outage;
  if (/rate[_ -]?limit|too many requests/i.test(detail)) return limit;
  if (/api[_ -]?key|unauthorized|forbidden|authentication|\/login\b|provider and its key/i.test(detail))
    return auth;
  if (/temporarily unavailable|service unavailable|timed? out|ECONNREFUSED/i.test(detail)) return outage;
  return "The model request failed. Check the provider address and model in Settings, Models, then try again.";
}

export const jobError = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  /** For a usage or rate limit (`rate_limited`, `billing_error`), when the harness said it resets. */
  resetsAt: z.string().optional(),
});
export type JobError = z.infer<typeof jobError>;

export const TOOL_CATEGORIES = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "fetch",
  "browser",
  "think",
  "turnpanel",
  "other",
] as const;

/** What an approval asks to do, for its heading: run a command, edit, write, delete or read a file, use a tool, fetch a page, search. */
export const APPROVAL_ACTIONS = [
  "command",
  "edit",
  "write",
  "delete",
  "read",
  "tool",
  "fetch",
  "search",
  "other",
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const approvalOption = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
  /** A reject option that can carry a note to the agent saying what to do instead (`jobs.respond`'s `answer`). */
  feedback: z.boolean().optional(),
});
export type ApprovalOption = z.infer<typeof approvalOption>;

/**
 * Where a job came from when it isn't a job someone started: `harness_subagent` is a sub-agent the parent job's
 * harness ran itself (Claude Code's Agent tool, a Codex agent thread), recorded read-only under the parent
 * (jobs.md section 3, "Built-in sub-agents"). `callId` is the parent's tool call that ran it. `app` is a job an app
 * started (its page or one of its programs, through `jobs.start`); the server sets it from the caller, never from input.
 */
export const jobOrigin = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("harness_subagent"),
    callId: z.string().optional(),
    agentId: z.string().optional(),
    /** Later tool calls that resumed this same logical agent. */
    callIds: z.array(z.string()).optional(),
    supersededBy: z.string().optional(),
  }),
  z.object({ kind: z.literal("app"), appId: z.string() }),
  /** Started by its person's Director (director.md §7), from the Director job `directorJobId`. */
  z.object({ kind: z.literal("director"), directorJobId: z.string() }),
]);
export type JobOrigin = z.infer<typeof jobOrigin>;

/** `wakeup` is a wake-up the harness scheduled for itself (Claude Code's ScheduleWakeup), due at `dueAt`. */
export const TASK_KINDS = ["shell", "monitor", "wakeup", "other"] as const;
export const TASK_STATUSES = ["running", "done", "failed", "stopped"] as const;
export const taskKind = z.enum(TASK_KINDS);
export const taskStatus = z.enum(TASK_STATUSES);
export type TaskKind = z.infer<typeof taskKind>;
export type TaskStatus = z.infer<typeof taskStatus>;

/**
 * One thing a job left open at the end of a turn that TurnPanel would not close by itself (terminal.md, "When the
 * job is done"): its `id` is `terminal:<terminalId>` or `tab:<tabId>`, and `why` says what keeps it from closing.
 */
export const JOB_CLEANUP_REASONS = ["port", "waiting", "watched", "busy", "open"] as const;
export const jobCleanupItem = z.object({
  id: z.string(),
  kind: z.enum(["terminal", "tab"]),
  title: z.string(),
  why: z.enum(JOB_CLEANUP_REASONS),
});
export type JobCleanupItem = z.infer<typeof jobCleanupItem>;

/**
 * What a job's tool call is waiting on someone else to decide, outside the job (job-events.md §2, "People in the
 * loop"): an app that needs its capabilities approved, an automation that needs a member's consent to run as
 * them, or what to do with the terminals and tabs a job left open when its turn ended. The snapshot is what was
 * asked, so the transcript reads the same later.
 */
export const REQUEST_KINDS = ["app_install", "automation_consent", "job_cleanup"] as const;
/** How a Director answer is marked on `approval.resolved` and `question.answered` (director.md §5). */
export const directorAnswer = z.object({ jobId: z.string(), reason: z.string().max(500) });
export type DirectorAnswer = z.infer<typeof directorAnswer>;

export const requestSubject = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("worker_need"),
    need: workerNeed,
    ownerId: z.string(),
    directorJobId: z.string(),
    key: z.string(),
  }),
  z.object({
    kind: z.literal("app_install"),
    appId: z.string(),
    name: z.string(),
    /** `apps.list`'s icon route, when the app has an acceptable icon. */
    iconUrl: z.string().optional(),
    version: z.string(),
    /** An update of an installed app: `capabilities` marks what is new. */
    updated: z.boolean(),
    /** The hash `apps.install` wants back as `approvedHash`. */
    manifestHash: z.string(),
    capabilities: z.array(capabilityChange),
  }),
  z.object({
    kind: z.literal("automation_consent"),
    automationId: z.string(),
    name: z.string(),
    description: z.string().optional(),
    /** The trigger in plain words ("Every Monday at 8:00, America/Chicago"). */
    triggerSummary: z.string(),
    actionType: z.enum(["job", "program"]).optional(),
    /** The member whose consent is needed: only they can decide. */
    runAs: personRef,
    runAsName: z.string(),
  }),
  z.object({
    kind: z.literal("job_cleanup"),
    /** The job that left them open; one open cleanup request per job. */
    jobId: z.string(),
    items: z.array(jobCleanupItem).min(1).max(64),
  }),
  /**
   * A Director call to a `confirm` tool, waiting for its person (director.md §4.1). The call runs exactly as
   * recorded (`inputHash` of `input`) once they allow it with `director.confirm`.
   */
  z.object({
    kind: z.literal("director_confirm"),
    tool: z.string(),
    spaceId: z.string().optional(),
    /** What the call does, in plain words. */
    summary: z.string(),
    input: z.unknown(),
    inputHash: z.string(),
    /** For `jobs.setPermissionMode`: the one job and the change, as the job's own node described them. */
    permission: z
      .object({
        jobId: z.string(),
        title: z.string().nullable(),
        harnessLabel: z.string(),
        fromLabel: z.string(),
        toLabel: z.string(),
        description: z.string(),
        unrestricted: z.boolean(),
        /** Director's words, shown as such. */
        reason: z.string(),
      })
      .optional(),
  }),
]);
export type RequestSubject = z.infer<typeof requestSubject>;
export const REQUEST_OUTCOMES = ["approved", "declined", "dismissed", "superseded"] as const;
export const requestOutcome = z.enum(REQUEST_OUTCOMES);
export type RequestOutcome = z.infer<typeof requestOutcome>;

/** How much a helper started with `jobs.start` tells its parent on its own (jobs.md section 3, "Helpers report back"). */
export const NOTIFY_PARENT = ["all", "final", "none"] as const;
export const notifyParent = z.enum(NOTIFY_PARENT);
export type NotifyParent = z.infer<typeof notifyParent>;

export const HELPER_EVENTS = ["completed", "failed", "needs_input", "paused", "stopped", "progress"] as const;
export const helperEventKind = z.enum(HELPER_EVENTS);
export type HelperEventKind = z.infer<typeof helperEventKind>;

/**
 * What a helper reported to its parent, carried on the parent's `notice` (codes `helper_finished`, `helper_stopped`,
 * `helper_needs_input`, `helper_paused`, `helper_progress`) until the parent's harness has it (jobs.md section 3).
 */
export const helperReport = z.object({
  jobId: z.string(),
  title: z.string(),
  harness: z.string(),
  model: z.string().optional(),
  event: helperEventKind,
  status: jobStatus,
  summary: z.string(),
  /** The helper's final answer (completed), cut to a size a message can carry; the rest is in `jobs.get`. */
  result: z.string().optional(),
  resultCut: z.boolean().optional(),
  /** Usage resets then (paused). */
  resetsAt: z.string().optional(),
  /** Who can answer what it waits on (needs_input). */
  answeredBy: z.string().optional(),
  /** The parent's harness is woken with a new turn for this when it is idle. */
  wake: z.boolean(),
});
export type HelperReport = z.infer<typeof helperReport>;

/**
 * The first line of the message a job's harness gets for its helpers' reports, so the harness can tell it from a
 * person's words; the chat leaves such a message out, since each report shows on its own.
 */
export const HELPER_STATUS_HEADER = "[System: helper status]";

/** The data shape of every event kind. Adding a kind here is a contract change (job-events.md §2). */
export const JOB_EVENT_DATA = {
  "system.note": z.object({
    noteId: z.string(),
    /** A delivery receipt distinguishes harness user inputs from accompanying context. */
    input: z.enum(["turn", "steer", "context"]).optional(),
    messageId: z.string().optional(),
    kind: z.string(),
    summary: z.string(),
    agentText: z.string(),
    details: z.string().optional(),
    helper: helperReport.optional(),
  }),
  "job.created": z.object({
    harness: z.string(),
    model: z.string().optional(),
    modelOptions: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
    createdBy: actorRef,
    title: z.string().optional(),
    parentJobId: z.string().optional(),
    /** Set when the job was forked from another job's history (jobs.md §5b). */
    forkedFrom: z.object({ jobId: z.string(), messageId: z.string().optional() }).optional(),
    /** Set when the parent's harness ran this job as its own sub-agent (jobs.md section 3). */
    origin: jobOrigin.optional(),
    /** Set when the job archives itself once it settles (jobs.md section 3, "Temporary jobs"). */
    temporary: z.boolean().optional(),
    /** A helper's reporting to its parent, when not the default (jobs.md section 3, "Helpers report back"). */
    notifyParent: notifyParent.optional(),
    wakeParent: z.boolean().optional(),
    /**
     * `unknown` when a shared job token started it while several of that job's harness sub-agents ran and the calling
     * conversation could not be identified, so it was attached to the token's job (jobs.md section 3, ticket #138).
     */
    spawnedBy: z.literal("unknown").optional(),
  }),
  "job.status": z.object({
    status: jobStatus,
    reason: z.string().optional(),
    resumesAt: z.string().optional(),
  }),
  "job.title": z.object({ title: z.string() }),
  "job.model": z.object({
    from: z.string().optional(),
    to: z.string(),
    /** The options chosen with it (effort, fast mode), for a harness's own model. */
    options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
    by: personRef,
  }),
  /** The job's permission mode changed (jobs.setPermissionMode, harnesses.md §7). */
  "job.permission_mode": z.object({
    from: z.string().optional(),
    to: z.string(),
    /** The mode's name as the harness's picker shows it ("Never ask"). */
    label: z.string(),
    /** The name of the mode it changed from, as the picker showed it then. */
    fromLabel: z.string().optional(),
    by: personRef,
    /** The person's name when it changed, for the transcript line. */
    byName: z.string().optional(),
    /** "now" inside the running turn; "next_turn" from the next turn (or the next start of the harness). */
    applies: z.enum(["now", "next_turn"]),
    /** The person's Director changed it, with its reason (director.md section 5.2). */
    director: directorAnswer.optional(),
    /** The `director_confirm` request the person allowed it with; absent when their standing delegation covered it. */
    confirmRequestId: z.string().optional(),
  }),
  /**
   * The job moved to another harness (jobs.switchHarness, jobs.md section 5c). The conversation stays; the new
   * harness picks it up from the transcript at its next turn, on that harness's default model and permission mode.
   */
  "job.harness": z.object({
    from: z.string(),
    to: z.string(),
    /** The harness's name, for the transcript line ("Switched to Codex"). */
    label: z.string(),
    model: z.string().optional(),
    permissionMode: z.string(),
    by: personRef,
  }),
  /** Someone took the job over (jobs.takeOver, jobs.md section 9): it runs on their accounts from now on. */
  "job.owner": z.object({
    /** The owner before: a person's id, or "space". */
    from: z.string(),
    to: personRef,
    by: personRef,
    /** Names when it changed, for the transcript line ("Taken over by Sam Rivera"). */
    fromName: z.string().optional(),
    toName: z.string().optional(),
  }),
  "job.archived": z.object({
    by: actorRef,
    /** `temporary` when the job archived itself on settling. */
    reason: z.literal("temporary").optional(),
    /** The job this one was archived along with, as its sub-agent; restoring that job restores this one too. */
    withJobId: z.string().optional(),
  }),
  "job.unarchived": z.object({ by: actorRef }),

  "turn.started": z.object({ by: actorRef, messageId: z.string() }),
  "message.user": z.object({ messageId: z.string(), text: z.string(), attachments: z.array(attachment) }),
  "message.delta": z.object({ messageId: z.string(), text: z.string() }),
  "message.assistant": z.object({
    messageId: z.string(),
    text: z.string(),
    phase: z.enum(["commentary", "final"]).optional(),
  }),
  "thinking.delta": z.object({ messageId: z.string(), text: z.string() }),
  thinking: z.object({ messageId: z.string(), text: z.string(), hidden: z.boolean().optional() }),
  "turn.ended": z.object({
    outcome: z.enum(["done", "stopped", "failed", "interrupted"]),
    error: jobError.optional(),
  }),
  /** `attachments`: the files sent with it, shown with the message as on `message.user`; absent when none. */
  "steer.user": z.object({
    messageId: z.string(),
    text: z.string(),
    attachments: z.array(attachment).optional(),
  }),
  /**
   * What the harness suggests the person might reply next, once the turn in `turnId` ended, most likely first. Only
   * the harness's own suggestions; TurnPanel makes none up (job-events.md section 2).
   */
  "turn.suggestions": z.object({ suggestions: z.array(z.string().min(1)).min(1) }),
  /**
   * The conversation continues from an earlier point (jobs.md §5b). Every event from the turn that began with
   * `fromMessageId` up to this event is superseded: kept in storage, left out of the transcript.
   */
  "history.rewound": z.object({
    fromMessageId: z.string(),
    reason: z.enum(["edit", "retry", "delete"]),
    by: actorRef,
  }),
  /** A person's thumbs on an assistant message; the latest rating per person and message wins. */
  "message.feedback": z.object({
    messageId: z.string(),
    rating: z.enum(["up", "down", "none"]),
    by: personRef,
  }),

  "tool.started": z.object({
    callId: z.string(),
    name: z.string(),
    display: z
      .object({
        name: z.string().optional(),
        title: z.string().optional(),
        iconUrl: z.string().optional(),
        objectName: z.string().optional(),
      })
      .optional(),
    title: z.string(),
    category: z.enum(TOOL_CATEGORIES),
    input: z.unknown(),
    locations: z.array(location).optional(),
    /** The job this call's sub-agent is recorded in, when the harness ran one (jobs.md section 3). */
    childJobId: z.string().optional(),
  }),
  "tool.output": z.object({ callId: z.string(), text: z.string() }),
  "tool.ended": z.object({
    callId: z.string(),
    status: z.enum(["ok", "error", "cancelled"]),
    summary: z.string().optional(),
    output: outputRef.optional(),
    diff: z.array(fileDiff).optional(),
    /** As on `tool.started`, for a sub-agent that became known only when the call ended. */
    childJobId: z.string().optional(),
    /** An MCP tool's result as its server returned it (content blocks, structured content), cut to size. */
    result: mcpToolResult.optional(),
  }),
  /** How far a running call has got, as its MCP server reported it (`notifications/progress`); the latest wins. */
  "tool.progress": z.object({
    callId: z.string(),
    message: z.string().optional(),
    progress: z.number().optional(),
    total: z.number().optional(),
  }),

  "approval.requested": z.object({
    approvalId: z.string(),
    callId: z.string().optional(),
    title: z.string(),
    detail: z.string(),
    options: z.array(approvalOption),
    forPerson: personRef.optional(),
    /** An explicit delegated read still pending needs a person. Never authorizes a call. */
    delegatedRead: z.literal(true).optional(),
    expiresAt: z.string().optional(),
    /** The harness asks to leave planning and carry out a plan; `detail` is the plan in markdown. */
    plan: z.boolean().optional(),
    /**
     * What is asked about, in parts the request panel shows apart (ticket #80). When any of them is given, `detail`
     * holds only what the harness said about it (a reason), never them again.
     */
    action: z.enum(APPROVAL_ACTIONS).optional(),
    /** The exact command that will run, its newlines and indentation kept. */
    command: z.string().optional(),
    /** The folder it runs in. */
    cwd: z.string().optional(),
    /** The file it reads, edits, writes or deletes. */
    path: z.string().optional(),
    /** The change an edit or write makes. */
    diff: z.array(fileDiff).optional(),
    /** A tool's arguments, as pretty-printed JSON. */
    arguments: z.string().optional(),
  }),
  "approval.resolved": z.object({
    approvalId: z.string(),
    optionId: z.string(),
    by: z.union([personRef, z.literal("timeout"), z.literal("cancelled")]),
    /** The note the person gave the agent with a denial, on an option that takes one. */
    feedback: z.string().optional(),
    /**
     * TurnPanel allowed it itself, because the job's permission mode allows everything (or every edit) on a harness
     * with no native flag for it (harnesses.md §7, ticket #133). `by` is the person whose mode it is.
     */
    auto: z.literal(true).optional(),
    /** The person's Director answered, with its reason (director.md §5). */
    director: directorAnswer.optional(),
  }),
  /** A call in this job led to a decision someone must make elsewhere in the app; see `requestSubject`. */
  "request.pending": z.object({
    requestId: z.string(),
    request: requestSubject,
  }),
  /** `superseded` with `by: "system"` when the thing changed or went away before anyone decided. */
  "request.resolved": z.object({
    requestId: z.string(),
    outcome: requestOutcome,
    by: z.union([personRef, z.literal("system")]),
  }),
  "question.asked": z.object({
    questionId: z.string(),
    text: z.string(),
    choices: z.array(z.string()).optional(),
    allowFreeText: z.boolean(),
    /** A short label for the question ("Folder"), when the harness gives one. */
    header: z.string().optional(),
    /** One line on each choice, in the order of `choices` (empty where a choice has none). */
    choiceDescriptions: z.array(z.string()).optional(),
    /** More than one choice may be picked; the answer is the picked choices joined with ", ". */
    multiSelect: z.boolean().optional(),
    /** Set on questions the harness asked together, which are answered together. */
    groupId: z.string().optional(),
  }),
  "question.answered": z.object({
    questionId: z.string(),
    answer: z.string(),
    by: z.union([personRef, z.literal("cancelled")]),
    /** The person replied in the conversation instead of answering; `answer` is empty (jobs.md §4). */
    declined: z.boolean().optional(),
    /** The person's Director answered, with its reason (director.md §5). */
    director: directorAnswer.optional(),
  }),

  /**
   * An MCP server asked the person for input through the harness (MCP elicitation). `form` carries the server's
   * `requestedSchema` as sent (read with `elicitationFields`); `url` asks the person to open an address outside
   * TurnPanel (a sign-in, a payment), which the job view shows in full before anything opens.
   */
  "elicitation.requested": z.object({
    elicitationId: z.string(),
    /** The MCP server's name as the harness knows it. */
    server: z.string(),
    terminalSessionId: z.string().optional(),
    message: z.string(),
    mode: z.enum(["form", "url"]),
    requestedSchema: z.record(z.string(), z.unknown()).optional(),
    url: z.string().optional(),
    /** The tool call it belongs to, when the harness says. */
    callId: z.string().optional(),
    /** A heading the server gave for the prompt, when it gave one. */
    title: z.string().optional(),
  }),
  /** `content` only when accepted in form mode; `by: "cancelled"` when the turn ended first. */
  "elicitation.resolved": z.object({
    elicitationId: z.string(),
    action: elicitationAction,
    /** What the person gave, checked against the form (`validateElicitation`); MCP's values, or JSON for a field MCP doesn't define. */
    content: z.record(z.string(), z.unknown()).optional(),
    by: z.union([personRef, z.literal("cancelled")]),
    /** The person replied in the conversation instead of answering (jobs.md section 4). */
    declined: z.boolean().optional(),
  }),

  "surface.shown": z.object({
    surfaceId: z.string(),
    title: z.string().optional(),
    /** A surface document (`@turnpanel/ui-schema`), validated before it is stored. */
    surface: z.record(z.string(), z.unknown()),
  }),
  "surface.updated": z.object({ surfaceId: z.string(), patch: z.record(z.string(), z.unknown()) }),
  "surface.result": z.object({
    surfaceId: z.string(),
    /** A declared outcome (`@turnpanel/ui-schema`), never form state at large. */
    outcome: z.record(z.string(), z.unknown()),
    by: personRef,
  }),

  "plan.updated": z.object({
    entries: z.array(z.object({ text: z.string(), status: z.enum(["pending", "in_progress", "done"]) })),
  }),
  /**
   * A background process the harness started (a backgrounded shell command, a monitor): not a sub-agent, which
   * is a child job. The latest event per `taskId` wins. Not part of the transcript (job-events.md §2).
   */
  "task.updated": z.object({
    taskId: z.string(),
    kind: taskKind,
    title: z.string(),
    command: z.string().optional(),
    status: taskStatus,
    /** The tool call that started it, when the harness says which. */
    callId: z.string().optional(),
    exitCode: z.number().int().optional(),
    summary: z.string().optional(),
    /** When a `wakeup` is due (ISO time). */
    dueAt: z.string().optional(),
  }),
  /**
   * The slash commands the job's harness can run, as it reported them (harnesses.md section 10): the latest wins. Not
   * part of the transcript, and not copied into a fork (job-events.md section 2).
   */
  "commands.available": z.object({ commands: z.array(harnessCommand).max(1000) }),
  "context.updated": z.object({
    usedTokens: z.number().finite().nonnegative(),
    windowTokens: z.number().finite().positive(),
  }),
  usage: z.object({
    /** Uncached input; cached reads and writes are separate, disjoint counts. */
    inputTokens: z.number().finite().nonnegative().optional(),
    cacheWriteTokens: z.number().finite().nonnegative().optional(),
    cacheWrite5mTokens: z.number().finite().nonnegative().optional(),
    cacheWrite1hTokens: z.number().finite().nonnegative().optional(),
    reasoningTokens: z.number().finite().nonnegative().optional(),
    toolCalls: z.number().finite().nonnegative().optional(),
    webSearchCalls: z.number().finite().nonnegative().optional(),
    model: z.string().optional(),
    account: z.string().optional(),
    speed: z.enum(["standard", "fast", "premium"]).optional(),
    outputTokens: z.number().finite().nonnegative().optional(),
    cachedInputTokens: z.number().finite().nonnegative().optional(),
    costUsd: z.number().optional(),
    source: z.enum(["harness", "turnpanel_hosted"]),
  }),
  notice: z.object({
    level: z.enum(["info", "warning"]),
    code: z.string(),
    text: z.string(),
    itemType: z.string().optional(),
    raw: z.string().optional(),
    /** A helper's report to this job (jobs.md section 3, "Helpers report back"). */
    helper: helperReport.optional(),
    /**
     * The message waiting behind the turn (`message_queued`): the turn that sends it records its `message.user` under
     * this `messageId`, so a viewer shows it waiting until then (jobs.md section 3, "Steering").
     */
    queued: z.object({ messageId: z.string(), text: z.string() }).optional(),
  }),
  "model.loading": z.object({
    model: z.string(),
    node: z.string(),
    progress: z.number().optional(),
    queuePosition: z.number().optional(),
  }),
  error: jobError,
} as const;

export type JobEventKind = keyof typeof JOB_EVENT_DATA;
export const JOB_EVENT_KINDS = Object.keys(JOB_EVENT_DATA) as JobEventKind[];
export type JobEventData<K extends JobEventKind> = z.infer<(typeof JOB_EVENT_DATA)[K]>;

/** An event before the server has ingested it: what harness adapters produce. */
export type JobEventDraft = {
  [K in JobEventKind]: { kind: K; turnId?: string; data: JobEventData<K> };
}[JobEventKind];

export type JobEvent = JobEventDraft & {
  id: string;
  jobId: string;
  spaceId: string;
  seq: number;
  at: string;
  /**
   * Set on a light page or live view event whose large strings (tool output, file contents, diffs, MCP
   * data) were shortened for the first load (job-events.md section 4, "Reading a thread"). Read the event by its
   * seq without `light` for all of it. Stored events never carry it.
   */
  trimmed?: true;
};

const envelope = {
  id: z.string(),
  jobId: z.string(),
  spaceId: z.string(),
  seq: z.number().int().positive(),
  at: z.string(),
  turnId: z.string().optional(),
  trimmed: z.literal(true).optional(),
};

export const jobEvent = z.discriminatedUnion(
  "kind",
  JOB_EVENT_KINDS.map((kind) =>
    z.object({ ...envelope, kind: z.literal(kind), data: JOB_EVENT_DATA[kind] }),
  ) as unknown as [z.ZodObject, ...z.ZodObject[]],
) as unknown as z.ZodType<JobEvent>;

export function parseJobEventDraft(value: { kind: string; turnId?: string; data: unknown }): JobEventDraft {
  const schema = JOB_EVENT_DATA[value.kind as JobEventKind];
  if (!schema) throw new Error(`Unknown job event kind "${value.kind}"`);
  return { kind: value.kind, turnId: value.turnId, data: schema.parse(value.data) } as JobEventDraft;
}
