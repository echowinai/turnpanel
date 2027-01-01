import { z } from "zod";
import { harnessCommand } from "../commands.js";
import { job, modelOptions, page, pageInput, userMessage } from "../entities.js";
import { HARNESS_CATALOGUE } from "../harnesses.js";
import { jobEvent, notifyParent } from "../job-events.js";
import { elicitationAction } from "../mcp.js";
import { defineTool, exposedTo } from "../tool.js";

export const jobsList = defineTool({
  name: "jobs.list",
  description:
    'List jobs in the space, newest first. Archived jobs are left out unless asked for. `appIds` lists only the work of those apps (the jobs they started and everything under them); `excludeAppIds` leaves that work out. `archivedOnly` lists only archived jobs, `ownerId` only one owner\'s and `ids` only those jobs. `order: "activity"` pages jobs waiting for a person first, then running ones, then the rest by latest activity (`updatedAt`), the order the job lists show.',
  input: z.object({
    includeArchived: z.boolean().default(false),
    /** Only archived jobs (implies includeArchived). */
    archivedOnly: z.boolean().default(false),
    includeSuperseded: z.boolean().default(false),
    parentJobId: z.string().optional(),
    descendants: z.boolean().default(false),
    /** Only the jobs these apps started and every job under one of them, at any depth (jobs.md section 3). */
    appIds: z.array(z.string()).max(500).optional(),
    /** Leaves out the jobs these apps started and every job under one of them. */
    excludeAppIds: z.array(z.string()).max(500).optional(),
    ownerId: z.string().optional(),
    /** Only these jobs (the person's pins, say), with the other filters still applied. */
    ids: z.array(z.string()).max(500).optional(),
    /**
     * `created`: newest created first. `activity`: waiting, then running or starting, then everything else, each by
     * latest `updatedAt`; the order the sidebar and All jobs show, so paging never hides a busy older job.
     */
    order: z.enum(["created", "activity"]).default("created"),
    ...pageInput,
  }),
  output: page(job),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const jobsRecent = defineTool({
  name: "jobs.recent",
  description:
    "List the most recently active jobs across every space you can read, newest activity first. Archived jobs are left out unless asked for. Each job carries its spaceId.",
  input: z.object({ includeArchived: z.boolean().default(false), ...pageInput }),
  output: page(job),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
});

/** One space's share of `jobs.recent`; the workspace tool fans out to it so the broker decides access per space. */
export const jobsActivity = defineTool({
  name: "jobs.activity",
  description:
    "List this space's jobs by most recent activity, newest first. Archived jobs are left out unless asked for. The cursor is opaque.",
  input: z.object({ includeArchived: z.boolean().default(false), ...pageInput }),
  output: page(job),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  internal: true,
});

export const jobSearchHit = z.object({
  job,
  spaceId: z.string(),
  /** A short piece of the matching text around the match. */
  snippet: z.string(),
  matchedIn: z.enum(["title", "message"]),
  /** Lower is a better match. Only the order is meaningful. */
  rank: z.number(),
});
export type JobSearchHit = z.infer<typeof jobSearchHit>;

export const jobsSearch = defineTool({
  name: "jobs.search",
  description:
    "Search job titles and the text of user and assistant messages, best match first. Searches every space you can read, or one space when spaceId is given. The last word matches as a prefix. Archived jobs are included.",
  input: z.object({
    query: z.string().trim().min(1).max(200),
    spaceId: z.string().optional(),
    ...pageInput,
  }),
  output: page(jobSearchHit),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
  spaceFrom: (input) => input.spaceId,
});

/** One space's share of `jobs.search`. */
export const jobsFind = defineTool({
  name: "jobs.find",
  description:
    "Search this space's job titles and message text, best match first. Returns up to limit hits, one per job.",
  input: z.object({
    query: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(1000).default(50),
  }),
  output: z.object({ items: z.array(jobSearchHit) }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  internal: true,
});

/**
 * What a light page leaves out before its first event (job-events.md section 4, "Reading a thread"): the turns that
 * started and ended before it, the time they took and the usage reported, so a job view showing only its latest
 * part still counts the whole job.
 */
export const jobHistoryTotals = z.object({
  turns: z.number().int().nonnegative(),
  workedMs: z.number().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cachedInputTokens: z.number().nonnegative(),
  costUsd: z.number().nullable(),
});
export type JobHistoryTotals = z.infer<typeof jobHistoryTotals>;

export const jobsGet = defineTool({
  name: "jobs.get",
  description:
    "Get a job and a page of its events after a sequence number. Use it to read a sub-job's result: the last message.assistant event is its answer.",
  input: z.object({
    jobId: z.string(),
    afterSeq: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(1000).default(200),
    /**
     * Read backwards instead: the newest `limit` events before this seq. With `latest`, the newest of all. A
     * backward page answers `older` and its `from`, the cursor for the page before it.
     */
    beforeSeq: z.number().int().positive().optional(),
    latest: z.boolean().optional(),
    /**
     * The job view's form (job-events.md section 4): deltas a final message superseded are left out and the rest of a
     * run of them joined, `limit` counts the other events, and large strings are shortened (`trimmed`). A light
     * page answers `from` and `to`, the seqs it covers, and a backward one the requests still open and the turn
     * still running from before it (`pinned`) and the totals of what came before (`earlier`).
     */
    light: z.boolean().optional(),
  }),
  output: z.object({
    job,
    events: z.array(jobEvent),
    more: z.boolean(),
    from: z.number().int().optional(),
    to: z.number().int().optional(),
    older: z.boolean().optional(),
    pinned: z.array(jobEvent).optional(),
    earlier: jobHistoryTotals.optional(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobAttachmentInput = z.object({
  path: z.string().min(1),
  name: z.string().min(1).optional(),
  mime: z.string().min(1).optional(),
  bytes: z.number().int().nonnegative().optional(),
  /** Space that currently holds this file when attaching a file from another space (such as Director's space). */
  fromSpace: z.string().min(1).optional(),
});
export type JobAttachmentInput = z.infer<typeof jobAttachmentInput>;

export const jobMessageInput = z.object({
  text: z.string().min(1),
  attachments: z.array(jobAttachmentInput).default([]),
});
export type JobMessageInput = z.infer<typeof jobMessageInput>;

export const jobsStart = defineTool({
  name: "jobs.start",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  description:
    'Start a job in this space. Director automatically prepares an explicitly requested agent in isolated spaces. Pass parentJobId to start a sub-job from inside a job. A sub-job reports back to its parent by itself (its result, failures, questions waiting on a person, usage pauses), waking the parent when it is idle, so there is no need to poll it; notifyParent and wakeParent change that. When the person asks for a particular model, pass it as model (an id or name from jobs.subAgentOptions; a sub-job started by a job takes a name such as "Fable 5.2" as its id): without one the job runs on the harness\'s default model. To attach a file from another space (such as an upload in Director chat), include it in message.attachments with fromSpace and path; TurnPanel stages one shared copy in the target space without duplicating identical files.',
  input: z.object({
    message: jobMessageInput,
    harness: z.string().optional(),
    model: z.string().optional(),
    /** Options for a harness's own model, such as effort, from `harnesses.models`. */
    modelOptions: modelOptions.optional(),
    workdir: z.string().optional(),
    permissionMode: z.string().optional(),
    parentJobId: z.string().optional(),
    title: z.string().max(200).optional(),
    /** The job archives itself once it settles: its turn ended (done, failed or stopped), not while it waits on a person. */
    temporary: z.boolean().optional(),
    /**
     * What this sub-job tells its parent on its own: "final" (default) its result, failures, questions waiting on a
     * person, usage pauses and stops; "all" adds progress; "none" nothing (the parent reads it with jobs.get).
     */
    notifyParent: notifyParent.optional(),
    /** Whether a report wakes an idle parent with a new turn (default true); otherwise it waits for its next turn. */
    wakeParent: z.boolean().optional(),
  }),
  output: job,
  access: "act",
  director: (input) =>
    input.permissionMode && isHighRiskModeAnywhere(input.permissionMode) ? "confirm" : "allow",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: [
    "harness",
    "model",
    "modelOptions",
    "workdir",
    "permissionMode",
    "parentJobId",
    "notifyParent",
    "wakeParent",
  ],
});

export const subAgentOption = z.object({
  harness: z.string(),
  label: z.string(),
  /** True when any of the harness's models may be used; `models` then lists the ones known. */
  allModels: z.boolean(),
  /** The models a sub-agent may use on this harness (all the known ones when `allModels`). */
  models: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type SubAgentOption = z.infer<typeof subAgentOption>;

export const jobsSubAgentOptions = defineTool({
  name: "jobs.subAgentOptions",
  description:
    "List the harnesses and models a job may start a sub-agent on with jobs.start in this space (the installed ones the space allows), the one used when jobs.start names none, and the harnesses TurnPanel offers that aren't installed here, with the next action for each. Director can use harnesses.ensure.",
  input: z.object({}),
  output: z.object({
    /** False when the space limits sub-agents to an allow list. */
    unrestricted: z.boolean(),
    default: z.object({ harness: z.string(), model: z.string().nullable() }).nullable(),
    harnesses: z.array(subAgentOption),
    /** The catalogue's harnesses that aren't installed in this space: a person can install them on the Tools page. */
    notInstalled: z.array(
      z.object({
        harness: z.string(),
        label: z.string(),
        ownModels: z.string().optional(),
        next: z.enum(["blocked", "prepare", "ask_admin"]),
      }),
    ),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const jobsSend = defineTool({
  name: "jobs.send",
  description:
    "Send a message to a job. While a turn runs it steers the turn where the harness supports it; otherwise it is queued as the next turn. Attachments may set fromSpace to stage a file from another space without duplicating identical files.",
  input: z.object({ jobId: z.string(), message: jobMessageInput }),
  output: z.object({ delivered: z.enum(["turn", "steer", "queued"]) }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsResume = defineTool({
  name: "jobs.resume",
  description:
    "Resume a job or sub-agent paused for usage, in the same conversation. Waits when no permitted account has usage.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsStop = defineTool({
  name: "jobs.stop",
  description: "Stop the job's current turn. The job stays and can take the next message.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsStopTask = defineTool({
  name: "jobs.stopTask",
  description:
    "Stop one of a job's running background tasks (a backgrounded shell command, a monitor), where its harness can. The job and its turn go on.",
  input: z.object({ jobId: z.string(), taskId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["jobId", "taskId"],
});

export const jobsArchive = defineTool({
  name: "jobs.archive",
  description:
    "Archive or restore jobId, several jobIds, or superseded runs under supersededUnder (a parent job id). Stops archived harnesses and includes their sub-agents. Returns the first affected job and affectedJobIds.",
  input: z
    .object({
      jobId: z.string().optional(),
      jobIds: z.array(z.string()).min(1).max(500).optional(),
      supersededUnder: z.string().optional(),
      restore: z.boolean().default(false),
    })
    .refine(
      (v) => Number(!!v.jobId) + Number(!!v.jobIds) + Number(!!v.supersededUnder) === 1,
      "Give jobId, jobIds or supersededUnder.",
    ),
  output: job.extend({ affectedJobIds: z.array(z.string()).optional() }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
  auditInput: ["jobId", "jobIds", "supersededUnder", "restore"],
});

export const jobsRespond = defineTool({
  name: "jobs.respond",
  description:
    "Answer a job's approval request (with one of its option ids), question (with text), or MCP elicitation (with action, and content when accepting a form). With an optionId, answer is the note sent with a denial on an option that takes feedback.",
  input: z.object({
    jobId: z.string(),
    requestId: z.string(),
    optionId: z.string().optional(),
    answer: z.string().optional(),
    /** An elicitation's answer: accept (with `content` for a form), decline, or cancel. */
    action: elicitationAction.optional(),
    content: z.record(z.string(), z.unknown()).optional(),
    /** Required from a Director: one sentence on why, shown with the answer (director.md §5). */
    reason: z.string().min(1).max(500).optional(),
  }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "requestId", "optionId"],
});

export const jobsRename = defineTool({
  name: "jobs.rename",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Rename a job.",
  input: z.object({ jobId: z.string(), title: z.string().min(1).max(200) }),
  output: job,
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsSetTitle = defineTool({
  name: "jobs.setTitle",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Name the job you are running, once its subject is clear: one relevant emoji and a concise name, such as \"🛠️ Fix the Postgres migration\". Call it early and carry on without mentioning it; call it again only when the work clearly moves to a different subject and the title would mislead, not for small steps. Only the root conversation should call this: a harness sub-agent (Claude Code's Agent tool, a Codex agent thread) must not, because it shares the parent's MCP connection. It does nothing when a person has named the job.",
  input: z.object({ title: z.string().min(1).max(80) }),
  output: z.object({
    title: z.string(),
    changed: z.boolean(),
    /** Which job was named when the call was applied (the root, or a harness sub-agent on a shared connection). */
    jobId: z.string().optional(),
    /** Why nothing changed, when a harness sub-agent's call on a shared connection was ignored. */
    ignored: z.string().optional(),
  }),
  access: "act",
  exposure: exposedTo("job"),
  scope: "space",
  auditInput: ["title"],
});

export const jobsDelete = defineTool({
  name: "jobs.delete",
  description: "Delete a job with its events, outputs and attachments. This can't be undone.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsCompact = defineTool({
  name: "jobs.compact",
  description: "Ask the job's harness to compact its context now, where the harness supports it.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsCommands = defineTool({
  name: "jobs.commands",
  description:
    "List the slash commands a job's harness can run (its built-in commands, skills, project and plugin commands), as the harness last reported them. Without a job, the ones the harness last reported in this space, for a new job's composer.",
  input: z.object({
    jobId: z.string().optional(),
    harness: z.string().optional(),
    /** Without a job: the working folder a new job would use, for its project's own commands. */
    workdir: z.string().optional(),
  }),
  output: z.object({
    harness: z.string().nullable(),
    commands: z.array(harnessCommand),
    /** When the harness reported them; null when it hasn't yet (its process hasn't started). */
    at: z.string().nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const jobsSetModel = defineTool({
  name: "jobs.setModel",
  description:
    "Change the model a job uses from its next turn, with the options its harness offers for it (such as effort, from harnesses.models). A local model starts loading at once; the job shows the progress.",
  input: z.object({ jobId: z.string(), model: z.string().min(1), modelOptions: modelOptions.optional() }),
  output: z.object({ ok: z.literal(true), model: z.string() }),
  access: "act",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  auditInput: ["jobId", "model", "modelOptions"],
});

export const jobsSwitchHarness = defineTool({
  name: "jobs.switchHarness",
  description:
    "Move a job to another installed harness. The conversation stays as it is: the new harness picks it up from the transcript at the job's next turn, on its own default model and permission mode. Only the job's owner can, between turns.",
  input: z.object({ jobId: z.string(), harness: z.string().min(1) }),
  output: job,
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "harness"],
});

/** The job's input names no harness, so a mode counts as risky when any harness marks its mode of that id `high`. */
export function isHighRiskModeAnywhere(mode: string): boolean {
  return HARNESS_CATALOGUE.some((h) => h.permissionModes.some((m) => m.id === mode && m.risk === "high"));
}

export const jobsSetPermissionMode = defineTool({
  name: "jobs.setPermissionMode",
  description:
    "Change a job's permission mode, one of its harness's own (jobs.permissionOptions). Only the person who started the job can. `applies` says whether the running harness took it now or takes it from the next turn. Director must give a reason. It can change only jobs it started while its person has Delegate job decisions on, and a mode that acts without asking waits for the person's own approval of that job, asked for once.",
  input: z.object({
    jobId: z.string(),
    mode: z.string().min(1),
    /** Why, in one sentence. Required from Director: the person sees it on the card and in the job. */
    reason: z.string().trim().min(1).max(300).optional(),
    /** The harness and mode the choice was made for: the change is refused when the job has moved on since. */
    from: z.object({ harness: z.string(), mode: z.string() }).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    permissionMode: z.string(),
    applies: z.enum(["now", "next_turn"]),
  }),
  access: "act",
  director: (input) => (isHighRiskModeAnywhere(input.mode) ? "confirm" : "allow"),
  // A job or run can't widen its own permissions: only people, in the UI or with their key.
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "mode", "from"],
});

/** What a Director may do about one mode of a job (director.md section 5.2). */
export const DIRECTOR_MODE_RULES = ["allow", "ask_once", "person"] as const;
export const directorModeRule = z.enum(DIRECTOR_MODE_RULES);
export type DirectorModeRule = z.infer<typeof directorModeRule>;

export const jobsPermissionOptions = defineTool({
  name: "jobs.permissionOptions",
  annotations: { readOnlyHint: true },
  description:
    "A job's permission mode and the modes its harness offers here. For Director each mode also says what it may do: allow (jobs.setPermissionMode applies it), ask_once (the person gets one card for this job) or person (only they can choose it, see why).",
  input: z.object({ jobId: z.string() }),
  output: z.object({
    jobId: z.string(),
    title: z.string().nullable(),
    harness: z.string(),
    harnessLabel: z.string(),
    mode: z.string(),
    /** Whether a running job takes a change now, from the next turn, or not at all. */
    applies: z.enum(["now", "next_turn", "new_job_only"]),
    modes: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string(),
        /** Acts without asking. */
        unrestricted: z.boolean(),
        director: directorModeRule.optional(),
        why: z.string().optional(),
      }),
    ),
  }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId"],
});
export type JobPermissionOptions = z.infer<typeof jobsPermissionOptions.output>;

export const jobsEdit = defineTool({
  name: "jobs.edit",
  description:
    "Edit one of your earlier messages and run again from there. The turn that message started and everything after it is superseded (kept in storage, left out of the transcript) and a new turn starts with the edited message. Only for harnesses that can continue from an earlier point (capabilities.rewind), except the latest turn when it failed before its harness took the message (Codex's sandbox unavailable), which any harness can run again.",
  input: z.object({ jobId: z.string(), messageId: z.string(), message: userMessage }),
  output: z.object({ delivered: z.literal("turn") }),
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "messageId"],
});

export const jobsRetry = defineTool({
  name: "jobs.retry",
  description:
    "Run a turn again from the same message. The turn and everything after it is superseded and a new turn starts with the same text and attachments. Without messageId it retries the latest message. Only for harnesses that can continue from an earlier point (capabilities.rewind).",
  input: z.object({ jobId: z.string(), messageId: z.string().optional() }),
  output: z.object({ delivered: z.literal("turn") }),
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "messageId"],
});

export const jobsDeleteMessage = defineTool({
  name: "jobs.deleteMessage",
  description:
    "Take a message and everything after it out of the conversation, and carry on from before it. The events stay in storage but are superseded. Only for harnesses that can continue from an earlier point (capabilities.rewind).",
  input: z.object({ jobId: z.string(), messageId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "messageId"],
});

export const jobsFork = defineTool({
  name: "jobs.fork",
  description:
    "Start a new job from a job's history, up to and including the turn that contains messageId (or all of it). The new job has the source as its parentJobId and its own copy of the harness session. Only for harnesses that can continue from an earlier point (capabilities.rewind).",
  input: z.object({
    jobId: z.string(),
    messageId: z.string().optional(),
    title: z.string().max(200).optional(),
  }),
  output: job,
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "messageId"],
});

/** An account the person taking over a job doesn't have yet (jobs.md section 9, "Taking over a job"). */
export const takeOverAccount = z.object({
  kind: z.enum(["harness", "github"]),
  /** The harness's id, for a harness sign-in. */
  harness: z.string().optional(),
  label: z.string(),
  /** True when the job can't run without it: the takeover is refused until it is connected. */
  required: z.boolean(),
  /** What to do, in a sentence. */
  how: z.string(),
});
export type TakeOverAccount = z.infer<typeof takeOverAccount>;

export const jobsTakeOverCheck = defineTool({
  name: "jobs.takeOverCheck",
  description:
    "Whether you can take over a job someone else started, and which of your accounts it would need that you haven't connected. Changes nothing.",
  input: z.object({ jobId: z.string() }),
  output: z.object({
    /** Null when you can take it over; otherwise why not, in a sentence. */
    blocked: z.string().nullable(),
    missing: z.array(takeOverAccount),
    /** A turn is running: it is stopped and continued under you. */
    running: z.boolean(),
  }),
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsTakeOver = defineTool({
  name: "jobs.takeOver",
  description:
    "Take over a job another member started, so it continues as yours on your own accounts (your harness sign-in, GitHub and secrets) and never again on theirs. A running turn is stopped and continued under you; the harness starts a new session from the transcript. The previous owner is told. Refused while an account the job needs is missing (see jobs.takeOverCheck).",
  input: z.object({ jobId: z.string() }),
  output: job,
  access: "act",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId"],
});

export const jobsFeedback = defineTool({
  name: "jobs.feedback",
  description:
    "Rate an assistant message with a thumbs up or down, or clear the rating. It is recorded in the job's events; nothing leaves the machine.",
  input: z.object({ jobId: z.string(), messageId: z.string(), rating: z.enum(["up", "down", "none"]) }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "messageId", "rating"],
});

/** A person's pinned jobs in one space, in the order they were pinned (jobs.md section 3, "Pins"). */
const pins = z.object({ jobIds: z.array(z.string()) });

export const jobsPins = defineTool({
  name: "jobs.pins",
  description:
    "List the jobs you pinned in this space, first pinned first. Archived and deleted jobs are never among them.",
  input: z.object({}),
  output: pins,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});

export const jobsPin = defineTool({
  name: "jobs.pin",
  description:
    "Pin a job to the top of your job list in this space, or unpin it. Pins are yours alone and follow you to every device.",
  input: z.object({ jobId: z.string(), pinned: z.boolean() }),
  output: pins,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["jobId", "pinned"],
});

export const blobsGet = defineTool({
  name: "blobs.get",
  description:
    "Read a large tool output a job event refers to (its `output.blobId`), a range at a time. Use offset to read on.",
  input: z.object({
    jobId: z.string(),
    blobId: z.string(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(1_000_000).default(100_000),
  }),
  output: z.object({
    text: z.string(),
    offset: z.number().int(),
    totalBytes: z.number().int(),
    more: z.boolean(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
  auditInput: ["jobId", "blobId"],
});

/** Moves a settled job tree. Target access is checked by the broker as jobs.start. */
export const jobsMovePlan = defineTool({
  name: "jobs.movePlan",
  description: "Preview moving a job tree to another space, including folders that can optionally be copied.",
  input: z.object({ jobId: z.string(), targetSpaceId: z.string() }),
  output: z.object({
    sourceName: z.string(),
    targetName: z.string(),
    jobIds: z.array(z.string()),
    running: z.boolean(),
    folders: z.array(z.object({ path: z.string(), bytes: z.number() })),
    warnings: z.array(z.string()),
  }),
  access: "manage",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "targetSpaceId"],
});

export const jobsMove = defineTool({
  name: "jobs.move",
  description:
    "Move a settled job, its helpers, conversation and attachments to another space. Stop running turns first. Harness sessions restart from the transcript; space secrets and connections stay behind.",
  input: z.object({
    jobId: z.string(),
    targetSpaceId: z.string(),
    copyFolders: z.array(z.string()).default([]),
  }),
  output: job,
  access: "manage",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["jobId", "targetSpaceId"],
});
