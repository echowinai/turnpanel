import type {
  ActorRef,
  ApprovalAction,
  ApprovalOption,
  HarnessCommand,
  JobError,
  JobEvent,
  JobEventData,
  JobHistoryTotals,
  JobStatus,
  JobTask,
  McpToolResult,
  PersonRef,
  RequestOutcome,
  RequestSubject,
  TOOL_CATEGORIES,
} from "@turnpanel/api";
import {
  type HelperReport,
  hasReasoningMarkup,
  partialTagLength,
  readSystemNote,
  type SystemNote,
  splitReasoning,
  type ToolDisplay,
  withoutQuietMarker,
} from "@turnpanel/api";
import type { Surface } from "@turnpanel/ui-schema";
import { applyPatch } from "@turnpanel/ui-schema";

/** Older Director notes stored only a count. Recover the generated job header, never its request or reply. */
function directorHistoryNote(note: SystemNote): SystemNote {
  const count = /^(\d+) updates? for Director$/.exec(note.summary);
  if (!count) return note;
  const headlines = new Set<string>();
  for (const line of note.agentText.split("\n")) {
    const match =
      /^- [\dTZ:.-]+ Your job "(.{1,200}?)" (asks for approval|asks for input|asks|finished its turn|completed|failed|was stopped|was interrupted|paused at a usage limit) \(job \S+ in (?:([^()]{1,90}) \(spc_[\w-]+\)|spc_[\w-]+), link \/spaces\//.exec(
        line,
      );
    if (!match) continue;
    const [, title, change, space] = match;
    const event =
      change === "asks"
        ? "asked a question"
        : change === "asks for approval"
          ? "requested approval"
          : change === "asks for input"
            ? "requested input"
            : change;
    headlines.add(`${title} ${event}${space ? ` in ${space}` : ""}`);
    if (headlines.size === 2) break;
  }
  if (!headlines.size) return note;
  const more = Number(count[1]) - headlines.size;
  return { ...note, summary: [...headlines].join(" · ") + (more > 0 ? ` · +${more} more` : "") };
}

/**
 * The transcript of one job, built from its events (job-events.md). Two ideas keep it cheap and correct:
 *
 * - Later events supersede earlier ones: `message.assistant` replaces its `message.delta`s, an approval's
 *   resolution marks its request, a tool's end closes its start. Nothing is edited in the log; the view is.
 * - Streamed text lives in a token store beside the items, not inside them. A delta for a message already on
 *   screen changes only that message's text, so `useSyncExternalStore` re-renders that one message and not the
 *   list. Items change identity only when their structure does.
 *
 * Reasoning a model wrote inline in its reply (`<think>...</think>`, job-events.md) is split out here: the
 * assistant message's text is only what a person reads, and each block becomes a `thinking` item just before it,
 * keyed `t:<messageId>#<n>`. When the server later records the same reasoning as a `thinking` event, that event
 * takes the blocks' place.
 *
 * `apply` ignores any event at or below `lastSeq`, which is what makes resuming after a reconnect safe: the
 * server replays from `afterSeq`, and a replay overlapping what we hold is harmless.
 */

export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

export interface ToolCall {
  type: "tool";
  key: string;
  callId: string;
  name: string;
  display?: ToolDisplay | undefined;
  title: string;
  category: ToolCategory;
  input: unknown;
  locations: { path: string; line?: number | undefined }[];
  status: "running" | "ok" | "error" | "cancelled";
  /** ISO times the server ingested the start and the end, for the duration on the row. */
  startedAt: string;
  endedAt?: string | undefined;
  /** Streamed output so far (at most 64 KB per call from the server). */
  output: string;
  summary?: string | undefined;
  outputRef?: { blobId: string; bytes: number; truncatedPreview: string } | undefined;
  /** The job a harness's own sub-agent run by this call is recorded in (jobs.md section 3). */
  childJobId?: string | undefined;
  diff?: {
    path: string;
    before?: string | undefined;
    after?: string | undefined;
    unified?: string | undefined;
  }[];
  /** An MCP tool's result as its server returned it, when it says more than text (job-events.md, "Tools"). */
  result?: McpToolResult | undefined;
  /** The latest progress its MCP server reported while it ran. */
  progress?:
    | { message?: string | undefined; progress?: number | undefined; total?: number | undefined }
    | undefined;
  /**
   * The seqs of this call's events that the first load shortened (job-events.md section 4, "Reading a thread"): its
   * row offers to load them whole.
   */
  trimmed?: readonly number[] | undefined;
  /**
   * The approval asked about this call, shown on its row rather than as a row of its own (ticket #80): waiting for
   * a person, then how it was answered.
   */
  approval?: CallApproval | undefined;
}

export interface CallApproval {
  approvalId: string;
  /** Only this person can answer it (their own sign-in). */
  forPerson?: PersonRef | undefined;
  /** Unset while it waits. */
  resolved?:
    | {
        option?: ApprovalOption | undefined;
        by: PersonRef | "timeout" | "cancelled";
        feedback?: string | undefined;
        /** TurnPanel allowed it itself under the job's Always allow or Allow edits (ticket #133). */
        auto?: boolean | undefined;
        /** The person's Director answered it, with its reason (director.md section 5). */
        director?: { jobId: string; reason: string } | undefined;
      }
    | undefined;
}

export type Item =
  | {
      type: "user";
      key: string;
      messageId: string;
      text: string;
      attachments: JobEventData<"message.user">["attachments"];
      at: string;
      turnId?: string | undefined;
      /** Who sent it (the turn's starter), when the turn said. */
      by?: ActorRef | undefined;
    }
  | {
      type: "steer";
      key: string;
      messageId: string;
      text: string;
      attachments: JobEventData<"message.user">["attachments"];
      at: string;
    }
  | {
      type: "assistant";
      key: string;
      messageId: string;
      complete: boolean;
      at: string;
      turnId?: string | undefined;
      /** The harness that wrote it, as the job was when it came (a switch doesn't rename earlier replies). */
      harness?: string | undefined;
      /** A short update written between tool calls, not the reply: drawn quietly in the run (v1's interim text). */
      interim?: boolean;
      phase?: "commentary" | "final" | undefined;
    }
  | {
      type: "thinking";
      key: string;
      messageId: string;
      hidden: boolean;
      complete: boolean;
      startedAt: string;
      endedAt?: string | undefined;
    }
  | ToolCall
  | {
      type: "approval";
      key: string;
      approvalId: string;
      callId?: string | undefined;
      title: string;
      detail: string;
      options: ApprovalOption[];
      forPerson?: PersonRef | undefined;
      expiresAt?: string | undefined;
      /** The harness asks to carry out a plan; `detail` is the plan in markdown. */
      plan?: boolean | undefined;
      /** What is asked about, shown apart from `detail` (job-events.md, "People in the loop"). */
      action?: ApprovalAction | undefined;
      command?: string | undefined;
      cwd?: string | undefined;
      path?: string | undefined;
      diff?: { path: string; before?: string | undefined; after?: string | undefined }[] | undefined;
      arguments?: string | undefined;
      /** Its call is in the transcript, whose row shows it (`ToolCall.approval`): it has no row of its own. */
      onCall?: boolean | undefined;
      resolved?:
        | {
            optionId: string;
            by: PersonRef | "timeout" | "cancelled";
            feedback?: string | undefined;
            auto?: boolean | undefined;
            director?: { jobId: string; reason: string } | undefined;
          }
        | undefined;
    }
  | {
      type: "question";
      key: string;
      questionId: string;
      text: string;
      choices?: string[] | undefined;
      allowFreeText: boolean;
      header?: string | undefined;
      choiceDescriptions?: string[] | undefined;
      multiSelect?: boolean | undefined;
      /** Questions asked together share it and are answered together. */
      groupId?: string | undefined;
      /** `declined`: the person replied in the conversation instead of answering. */
      resolved?:
        | {
            answer: string;
            by: PersonRef | "cancelled";
            declined?: boolean;
            director?: { jobId: string; reason: string } | undefined;
          }
        | undefined;
    }
  | {
      /** An MCP server asking the person for input through the harness: a form, or a link to open. */
      type: "elicitation";
      key: string;
      elicitationId: string;
      server: string;
      message: string;
      mode: "form" | "url";
      terminalSessionId?: string | undefined;
      requestedSchema?: Record<string, unknown> | undefined;
      url?: string | undefined;
      callId?: string | undefined;
      title?: string | undefined;
      resolved?:
        | {
            action: "accept" | "decline" | "cancel";
            content?: Record<string, unknown> | undefined;
            by: PersonRef | "cancelled";
            declined?: boolean;
          }
        | undefined;
    }
  | {
      /** A decision a call in this job left for a person elsewhere in the app (job-events.md, "Requests"). */
      type: "request";
      key: string;
      requestId: string;
      request: RequestSubject;
      resolved?: { outcome: RequestOutcome; by: PersonRef | "system" } | undefined;
    }
  | {
      type: "surface";
      key: string;
      surfaceId: string;
      title?: string | undefined;
      surface: Surface;
      result?: { outcome: Record<string, unknown>; by: PersonRef } | undefined;
    }
  | {
      type: "systemNote";
      key: string;
      note: SystemNote;
      at: string;
      count: number;
      noteIds: string[];
      /** The turn the note started or joined, so it shows with that turn (director.md section 11). */
      turnId?: string | undefined;
    }
  | {
      type: "notice";
      key: string;
      level: "info" | "warning";
      code: string;
      text: string;
      count?: number | undefined;
      raw?: string | undefined;
      /** When it happened, for a line that says so (a takeover). */
      at?: string | undefined;
    }
  /** What a helper this job started reported (jobs.md section 3, "Helpers report back"), drawn as a card. */
  | { type: "helper"; key: string; report: HelperReport; at?: string; reports?: HelperReport[] }
  | { type: "error"; key: string; error: JobError }
  | {
      type: "turnEnd";
      key: string;
      outcome: "done" | "stopped" | "failed" | "interrupted";
      error?: JobError | undefined;
    };

export interface PlanEntry {
  text: string;
  status: "pending" | "in_progress" | "done";
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Only what was reported; null when nothing reported a cost. */
  costUsd: number | null;
}

/** What one turn cost and how long it took, for the line under its last assistant message. */
export interface TurnStats {
  startedAt: string;
  endedAt?: string | undefined;
  outputTokens: number;
  costUsd: number | null;
  outcome?: "done" | "stopped" | "failed" | "interrupted" | undefined;
}

export type Rating = "up" | "down";

export interface Snapshot {
  items: readonly Item[];
  /** By turn id. */
  turns: Readonly<Record<string, TurnStats>>;
  /** Ratings by message id, then person id. A cleared rating is absent. */
  feedback: Readonly<Record<string, Readonly<Record<string, Rating>>>>;
  status: JobStatus | null;
  /** Archive state from the latest archive or restore event, if present in this view. */
  archived: boolean | null;
  resumesAt?: string | undefined;
  title: string | null;
  harness: string | null;
  model: string | null;
  /** The options chosen with a harness's own model (effort and the like), from `job.created` and `job.model`. */
  modelOptions: Readonly<Record<string, string | boolean>> | null;
  /** The permission mode after the latest `job.permission_mode`; null until one arrives (the job has its own). */
  permissionMode: string | null;
  createdBy: ActorRef | null;
  /** The owner after the latest takeover (`job.owner`); null until one arrives (the job has its own). */
  ownerId: string | null;
  /** A turn is in progress (between `turn.started` and `turn.ended`). */
  turnActive: boolean;
  /**
   * Messages waiting behind the running turn, whoever sent them (a `message_queued` notice that names one), until the
   * turn that sends each records it (`message.user` with its id) or the job says they won't be sent (`queued_not_sent`).
   */
  queued: readonly { messageId: string; text: string; at: string }[];
  plan: readonly PlanEntry[] | null;
  /**
   * What the harness suggested the person reply next, from the latest `turn.suggestions`, while it is still fresh:
   * gone once another turn starts, a message arrives or the job asks something. `key` names this suggestion.
   */
  suggestions: { key: string; turnId: string; items: readonly string[] } | null;
  /** The slash commands the harness reported last (`commands.available`); null until one arrives in this view. */
  commands: readonly HarnessCommand[] | null;
  /** The job's background tasks by task id, the latest `task.updated` of each (job-events.md section 2). */
  tasks: Readonly<Record<string, JobTask>>;
  usage: Usage;
  context: { usedTokens: number; windowTokens: number; at: string } | null;
  lastInputUsage: { tokens: number; at: string } | null;
  modelLoading: {
    model: string;
    node: string;
    progress?: number | undefined;
    queuePosition?: number | undefined;
  } | null;
  lastSeq: number;
  /**
   * What the job did before the events this view holds (`jobs.get`'s `earlier`), so its totals count the whole job
   * while only its latest part is loaded. Null when the view holds it all.
   */
  earlier: JobHistoryTotals | null;
}

/** Statuses a job settles in once its turn is over: none of them comes while a turn runs. */
const SETTLED: ReadonlySet<JobStatus> = new Set<JobStatus>([
  "idle",
  "interrupted",
  "failed",
  "paused_usage_limit",
]);

const EMPTY_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null };

function emptySnapshot(): Snapshot {
  return {
    items: [],
    turns: {},
    feedback: {},
    status: null,
    archived: null,
    title: null,
    harness: null,
    model: null,
    modelOptions: null,
    permissionMode: null,
    createdBy: null,
    ownerId: null,
    turnActive: false,
    queued: [],
    plan: null,
    suggestions: null,
    commands: null,
    tasks: {},
    usage: EMPTY_USAGE,
    context: null,
    lastInputUsage: null,
    modelLoading: null,
    lastSeq: 0,
    earlier: null,
  };
}

type Listener = () => void;

export class TranscriptStore {
  private snap: Snapshot = emptySnapshot();
  private texts = new Map<string, string>();
  /** An assistant message's text as it arrived, reasoning tags and all, by text id. */
  private raw = new Map<string, string>();
  /** How many reasoning blocks were split out of each assistant message, by message id. */
  private derived = new Map<string, number>();
  private listeners = new Set<Listener>();
  private textListeners = new Map<string, Set<Listener>>();
  /** Where each item lives, by the id its events use. */
  private index = new Map<string, number>();
  /** Who started each turn, so its user message can say who sent it. */
  private starters = new Map<string, ActorRef>();

  /** For `useSyncExternalStore`: stable between changes. */
  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): Snapshot => this.snap;

  /** The streamed text of one assistant or thinking message. */
  subscribeText = (id: string, listener: Listener): (() => void) => {
    let set = this.textListeners.get(id);
    if (!set) {
      set = new Set();
      this.textListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      if (set.delete(listener) && !set.size) this.textListeners.delete(id);
    };
  };
  getText = (id: string): string => this.texts.get(id) ?? "";

  /**
   * Starts again from `events` (older history arrived, or an event was loaded whole), keeping the subscribers:
   * everything they show is told it changed, once.
   */
  reset(events: readonly JobEvent[], earlier: JobHistoryTotals | null = null): void {
    this.snap = { ...emptySnapshot(), earlier };
    this.texts.clear();
    this.raw.clear();
    this.derived.clear();
    this.index.clear();
    this.starters.clear();
    const listeners = this.listeners;
    this.listeners = new Set();
    try {
      this.apply(events);
    } finally {
      this.listeners = listeners;
    }
    for (const l of this.listeners) l();
    for (const set of this.textListeners.values()) for (const l of set) l();
  }

  /** The totals of what came before the events held, as `jobs.get` counted them. */
  setEarlier(earlier: JobHistoryTotals | null): void {
    if (earlier === this.snap.earlier) return;
    this.snap = { ...this.snap, earlier };
    for (const l of this.listeners) l();
  }

  /** Applies events in `seq` order. Events already applied are skipped, so replays and overlaps are safe. */
  apply(events: readonly JobEvent[]): void {
    let snap = this.snap;
    const starters = this.starters;
    const turns: Record<string, TurnStats> = { ...snap.turns };
    let turnsChanged = false;
    let feedback = snap.feedback;
    let feedbackChanged = false;
    let items = snap.items as Item[];
    let itemsCopied = false;
    let structural = false;
    const dirtyText = new Set<string>();

    const edit = (): Item[] => {
      if (!itemsCopied) {
        items = [...items];
        itemsCopied = true;
      }
      return items;
    };
    const push = (key: string, item: Item) => {
      this.index.set(key, edit().length);
      edit().push(item);
      structural = true;
    };
    const replace = (key: string, update: (item: Item) => Item) => {
      const at = this.index.get(key);
      if (at === undefined) return false;
      const current = items[at];
      if (!current) return false;
      edit()[at] = update(current);
      structural = true;
      return true;
    };
    const addNote = (raw: SystemNote, at: string, turnId?: string) => {
      const note = raw.kind === "director.events" ? directorHistoryNote(raw) : raw;
      if (
        note.kind === "github.changed" &&
        note.noteId !== "legacy" &&
        !note.noteId.startsWith("legacy-github:") &&
        items.at(-1)?.type === "systemNote"
      ) {
        const last = items.at(-1);
        if (
          last?.type === "systemNote" &&
          last.note.noteId.startsWith("legacy-github:") &&
          last.note.agentText === note.agentText
        )
          return;
      }
      if (items.some((item) => item.type === "systemNote" && item.noteIds.includes(note.noteId))) return;
      const last = items.at(-1);
      // Director chains fold at render time so expanding one can show every original update.
      if (
        note.kind !== "director.events" &&
        last?.type === "systemNote" &&
        last.note.kind === note.kind &&
        last.turnId === turnId
      ) {
        replace(last.key, () => ({
          ...last,
          note,
          at,
          count: last.count + 1,
          noteIds: [...last.noteIds, note.noteId],
        }));
      } else
        push(`note:${note.noteId}`, {
          type: "systemNote",
          key: `note:${note.noteId}`,
          note,
          at,
          count: 1,
          noteIds: [note.noteId],
          turnId,
        });
    };
    const set = (patch: Partial<Snapshot>) => {
      snap = { ...snap, ...patch };
      structural = true;
    };
    const reindex = () => {
      this.index.clear();
      items.forEach((it, i) => {
        this.index.set(it.key, i);
      });
    };
    const insertBefore = (beforeKey: string, item: Item) => {
      const at = this.index.get(beforeKey);
      if (at === undefined) {
        push(item.key, item);
        return;
      }
      edit().splice(at, 0, item);
      reindex();
      structural = true;
    };
    const removeKeys = (keys: ReadonlySet<string>) => {
      if (keys.size === 0) return;
      items = items.filter((it) => !keys.has(it.key));
      itemsCopied = true;
      for (const k of keys) this.texts.delete(k);
      reindex();
      structural = true;
    };
    /**
     * Sets an assistant message's text from what arrived, splitting out inline reasoning. A message with no tags
     * (the common case) only sets its text, so streaming it never touches the item list.
     */
    const syncAssistant = (messageId: string, at: string, complete: boolean) => {
      const id = `a:${messageId}`;
      let raw = this.raw.get(id) ?? "";
      if (!complete) raw = raw.slice(0, raw.length - partialTagLength(raw));
      const had = this.derived.get(messageId) ?? 0;
      dirtyText.add(id);
      if (had === 0 && !hasReasoningMarkup(raw)) {
        // Director's quiet marker (director.md section 6) isn't shown: a reply that is only the marker isn't shown at all.
        this.texts.set(id, withoutQuietMarker(raw, complete));
        return;
      }
      const split = splitReasoning(raw);
      this.texts.set(id, withoutQuietMarker(split.visible.replace(/^\s+/, ""), complete));
      const blocks = split.live ? [...split.closed, split.live] : split.closed;
      const started = (items[this.index.get(id) ?? -1] as { at?: string } | undefined)?.at ?? at;
      blocks.forEach((block, n) => {
        const key = `t:${messageId}#${n}`;
        const done = complete || block !== split.live;
        this.texts.set(key, block.text);
        dirtyText.add(key);
        const known = this.index.get(key);
        if (known === undefined) {
          insertBefore(id, {
            type: "thinking",
            key,
            messageId: `${messageId}#${n}`,
            hidden: false,
            complete: done,
            // A block the prompt opened started with the message.
            startedAt: block.at === 0 ? started : at,
            endedAt: done ? at : undefined,
          });
        } else if (done && (items[known] as { complete?: boolean } | undefined)?.complete === false) {
          replace(key, (it) => ({
            ...(it as Extract<Item, { type: "thinking" }>),
            complete: true,
            endedAt: at,
          }));
        }
      });
      if (blocks.length < had) {
        const gone = new Set<string>();
        for (let n = blocks.length; n < had; n++) gone.add(`t:${messageId}#${n}`);
        removeKeys(gone);
      }
      this.derived.set(messageId, blocks.length);
    };

    for (const event of events) {
      if (event.seq <= snap.lastSeq) continue;
      snap = { ...snap, lastSeq: event.seq };
      structural = true;
      switch (event.kind) {
        case "job.created":
          set({
            harness: event.data.harness,
            model: event.data.model ?? snap.model,
            modelOptions: event.data.modelOptions ?? snap.modelOptions,
            createdBy: event.data.createdBy,
            title: event.data.title ?? snap.title,
          });
          break;
        case "job.status":
          // A turn is recorded before its harness starts (jobs.md section 2), so `queued` and `starting` come
          // inside it, as `running` and `waiting` do. Only a status the job settles in says the turn is over.
          set({
            status: event.data.status,
            resumesAt: event.data.resumesAt,
            turnActive: SETTLED.has(event.data.status) ? false : snap.turnActive,
          });
          break;
        case "job.title":
          set({ title: event.data.title });
          break;
        case "job.model":
          set({
            model: event.data.to,
            modelOptions: event.data.options ?? null,
            modelLoading: null,
            context: null,
            lastInputUsage: null,
          });
          break;
        case "job.permission_mode": {
          set({ permissionMode: event.data.to });
          const via = event.data.director ? ", via Director" : "";
          const by = event.data.byName
            ? ` by ${event.data.byName}${via}`
            : event.data.director
              ? " by Director"
              : "";
          const when = event.data.applies === "next_turn" ? ", from the next turn" : "";
          addNote(
            {
              noteId: `permission:${event.seq}`,
              kind: "permission.changed",
              summary: `Permission mode changed to ${event.data.label}${by}${when}.`,
              agentText: JSON.stringify(event.data, null, 2),
              details: permissionDetails(event.data),
            },
            event.at,
          );
          break;
        }
        case "job.harness":
          set({
            harness: event.data.to,
            context: null,
            lastInputUsage: null,
            model: event.data.model ?? null,
            modelOptions: null,
            permissionMode: event.data.permissionMode,
          });
          push(`n:${event.seq}`, {
            type: "notice",
            key: `n:${event.seq}`,
            level: "info",
            code: "harness_switched",
            text: `Switched to ${event.data.label}. It carries on this conversation from your next message.`,
            at: event.at,
          });
          break;
        case "job.owner":
          set({ ownerId: event.data.to.id, context: null, lastInputUsage: null });
          push(`n:${event.seq}`, {
            type: "notice",
            key: `n:${event.seq}`,
            level: "info",
            code: "taken_over",
            text: `Taken over by ${event.data.toName ?? "another member"}${event.data.fromName ? ` from ${event.data.fromName}` : ""}. It runs on ${event.data.toName ? `${event.data.toName}'s` : "their"} accounts from now on.`,
            at: event.at,
          });
          break;
        case "job.archived":
          set({ archived: true });
          break;
        case "job.unarchived":
          set({ archived: false });
          break;
        case "turn.started":
          set({ turnActive: true, modelLoading: null, suggestions: null });
          if (event.turnId) {
            starters.set(event.turnId, event.data.by);
            turns[event.turnId] = { startedAt: event.at, outputTokens: 0, costUsd: null };
            turnsChanged = true;
          }
          break;
        case "system.note":
          if (event.data.kind === "helper.delivered") break;
          if (event.data.kind === "helper.reported" && items.at(-1)?.type === "helper") break;
          addNote(event.data, event.at, event.turnId);
          break;
        case "message.user":
          // The message that wakes a job for its helpers' reports is TurnPanel's, not a person's: each report shows
          // as its own card already.
          {
            const note = readSystemNote(event.data.text, event.data.messageId);
            if (note) {
              if (
                note.kind === "helper.delivered" ||
                (note.kind === "helper.reported" && items.at(-1)?.type === "helper")
              )
                break;
              addNote(note, event.at, event.turnId);
              break;
            }
          }
          if (snap.suggestions) set({ suggestions: null });
          if (snap.queued.some((q) => q.messageId === event.data.messageId))
            set({ queued: snap.queued.filter((q) => q.messageId !== event.data.messageId) });
          push(`u:${event.data.messageId}`, {
            type: "user",
            key: `u:${event.data.messageId}`,
            messageId: event.data.messageId,
            text: event.data.text,
            attachments: event.data.attachments,
            at: event.at,
            turnId: event.turnId,
            by: event.turnId ? starters.get(event.turnId) : undefined,
          });
          break;
        case "steer.user":
          {
            const note = readSystemNote(event.data.text, event.data.messageId);
            if (note) {
              if (
                note.kind === "helper.delivered" ||
                (note.kind === "helper.reported" && items.at(-1)?.type === "helper")
              )
                break;
              addNote(note, event.at, event.turnId);
              break;
            }
          }
          if (snap.suggestions) set({ suggestions: null });
          push(`s:${event.data.messageId}`, {
            type: "steer",
            key: `s:${event.data.messageId}`,
            messageId: event.data.messageId,
            text: event.data.text,
            attachments: event.data.attachments ?? [],
            at: event.at,
          });
          break;
        case "message.delta": {
          const id = `a:${event.data.messageId}`;
          const known = this.index.get(id);
          const done = known !== undefined && (items[known] as { complete?: boolean } | undefined)?.complete;
          if (done) break; // The final message already superseded its deltas.
          this.raw.set(id, (this.raw.get(id) ?? "") + event.data.text);
          if (known === undefined)
            push(id, {
              type: "assistant",
              key: id,
              messageId: event.data.messageId,
              complete: false,
              at: event.at,
              turnId: event.turnId,
              harness: snap.harness ?? undefined,
            });
          syncAssistant(event.data.messageId, event.at, false);
          break;
        }
        case "message.assistant": {
          if (snap.suggestions) set({ suggestions: null });
          const id = `a:${event.data.messageId}`;
          this.raw.set(id, event.data.text);
          if (
            !replace(id, (it) => ({
              ...(it as Extract<Item, { type: "assistant" }>),
              complete: true,
              phase: event.data.phase,
            }))
          )
            push(id, {
              type: "assistant",
              key: id,
              messageId: event.data.messageId,
              phase: event.data.phase,
              complete: true,
              at: event.at,
              turnId: event.turnId,
              harness: snap.harness ?? undefined,
            });
          syncAssistant(event.data.messageId, event.at, true);
          this.raw.delete(id);
          break;
        }
        case "thinking.delta": {
          const id = `t:${event.data.messageId}`;
          const known = this.index.get(id);
          const done = known !== undefined && (items[known] as { complete?: boolean } | undefined)?.complete;
          if (done) break;
          this.texts.set(id, (this.texts.get(id) ?? "") + event.data.text);
          dirtyText.add(id);
          if (known === undefined)
            push(id, {
              type: "thinking",
              key: id,
              messageId: event.data.messageId,
              hidden: false,
              complete: false,
              startedAt: event.at,
            });
          break;
        }
        case "thinking": {
          const id = `t:${event.data.messageId}`;
          this.texts.set(id, event.data.text);
          dirtyText.add(id);
          const hidden = event.data.hidden === true;
          // The server recorded reasoning that streamed inline: this event takes the split-out blocks' place.
          const split = this.derived.get(event.data.messageId) ?? 0;
          const firstAt = this.index.get(`t:${event.data.messageId}#0`);
          if (split > 0 && firstAt !== undefined && !this.index.has(id)) {
            const first = items[firstAt] as Extract<Item, { type: "thinking" }>;
            const gone = new Set<string>();
            for (let k = 0; k < split; k++) gone.add(`t:${event.data.messageId}#${k}`);
            removeKeys(gone);
            this.derived.set(event.data.messageId, 0);
            edit().splice(firstAt, 0, {
              type: "thinking",
              key: id,
              messageId: event.data.messageId,
              hidden,
              complete: true,
              startedAt: first.startedAt,
              endedAt: event.at,
            });
            reindex();
            break;
          }
          if (
            !replace(id, (it) => ({
              ...(it as Extract<Item, { type: "thinking" }>),
              hidden,
              complete: true,
              endedAt: event.at,
            }))
          )
            push(id, {
              type: "thinking",
              key: id,
              messageId: event.data.messageId,
              hidden,
              complete: true,
              startedAt: event.at,
              endedAt: event.at,
            });
          break;
        }
        case "commands.available":
          set({ commands: event.data.commands });
          break;
        case "turn.suggestions":
          // Only for the turn that just ended: one that comes once the job has moved on is stale.
          if (!snap.turnActive && event.turnId)
            set({
              suggestions: {
                key: `${event.turnId}:${event.seq}`,
                turnId: event.turnId,
                items: event.data.suggestions,
              },
            });
          break;
        case "turn.ended": {
          if (event.turnId) starters.delete(event.turnId);
          set({ turnActive: false });
          if (event.turnId && turns[event.turnId]) {
            turns[event.turnId] = {
              ...(turns[event.turnId] as TurnStats),
              endedAt: event.at,
              outcome: event.data.outcome,
            };
            turnsChanged = true;
          }
          if (event.data.outcome !== "done") {
            push(`te:${event.seq}`, {
              type: "turnEnd",
              key: `te:${event.seq}`,
              outcome: event.data.outcome,
              error: event.data.error,
            });
          }
          // A turn that ended leaves nothing running: close any tool that never reported an end, and any
          // reasoning that never closed (it is reasoning now, not thinking).
          items.forEach((it, i) => {
            if (it.type === "tool" && it.status === "running" && it.name !== "agent.activity")
              edit()[i] = { ...it, status: "cancelled", endedAt: event.at };
            if (it.type === "thinking" && !it.complete)
              edit()[i] = { ...it, complete: true, endedAt: event.at };
          });
          break;
        }
        case "tool.started": {
          const key = `c:${event.data.callId}`;
          const activity = event.data.name === "agent.activity";
          if (
            activity &&
            replace(key, (it) =>
              it.type === "tool"
                ? {
                    ...it,
                    ...event.data,
                    ...trimmedWith(it, event),
                    status: "running",
                    summary: undefined,
                    endedAt: undefined,
                  }
                : it,
            )
          )
            break;
          push(key, {
            type: "tool",
            key,
            callId: event.data.callId,
            name: event.data.name,
            display: event.data.display,
            title: event.data.title,
            category: event.data.category,
            input: event.data.input,
            locations: event.data.locations ?? [],
            status: "running",
            startedAt: event.at,
            output: "",
            ...(event.data.childJobId ? { childJobId: event.data.childJobId } : {}),
            ...(event.trimmed ? { trimmed: [event.seq] } : {}),
          });
          break;
        }
        case "tool.output":
          replace(`c:${event.data.callId}`, (it) =>
            it.type === "tool"
              ? { ...it, output: it.output + event.data.text, ...trimmedWith(it, event) }
              : it,
          );
          break;
        case "tool.ended":
          replace(`c:${event.data.callId}`, (it) =>
            it.type === "tool"
              ? {
                  ...it,
                  ...trimmedWith(it, event),
                  status: event.data.status,
                  endedAt: event.at,
                  summary: event.data.summary,
                  outputRef: event.data.output,
                  diff: event.data.diff,
                  childJobId: it.childJobId ?? event.data.childJobId,
                  ...(event.data.result ? { result: event.data.result } : {}),
                }
              : it,
          );
          break;
        case "tool.progress": {
          const { callId, ...progress } = event.data;
          replace(`c:${callId}`, (it) => (it.type === "tool" ? { ...it, progress } : it));
          break;
        }
        case "elicitation.requested":
          push(`e:${event.data.elicitationId}`, {
            type: "elicitation",
            key: `e:${event.data.elicitationId}`,
            elicitationId: event.data.elicitationId,
            server: event.data.server,
            message: event.data.message,
            mode: event.data.mode,
            terminalSessionId: event.data.terminalSessionId,
            requestedSchema: event.data.requestedSchema,
            url: event.data.url,
            callId: event.data.callId,
            title: event.data.title,
          });
          break;
        case "elicitation.resolved":
          replace(`e:${event.data.elicitationId}`, (it) =>
            it.type === "elicitation"
              ? {
                  ...it,
                  resolved: {
                    action: event.data.action,
                    content: event.data.content,
                    by: event.data.by,
                    ...(event.data.declined ? { declined: true } : {}),
                  },
                }
              : it,
          );
          break;
        case "approval.requested": {
          if (snap.suggestions) set({ suggestions: null });
          const { approvalId, callId } = event.data;
          const onCall =
            callId !== undefined &&
            !event.data.plan &&
            replace(`c:${callId}`, (it) =>
              it.type === "tool" ? { ...it, approval: { approvalId, forPerson: event.data.forPerson } } : it,
            );
          push(`p:${event.data.approvalId}`, {
            type: "approval",
            key: `p:${event.data.approvalId}`,
            approvalId: event.data.approvalId,
            callId: event.data.callId,
            title: event.data.title,
            detail: event.data.detail,
            options: event.data.options,
            forPerson: event.data.forPerson,
            expiresAt: event.data.expiresAt,
            plan: event.data.plan,
            action: event.data.action,
            command: event.data.command,
            cwd: event.data.cwd,
            path: event.data.path,
            diff: event.data.diff,
            arguments: event.data.arguments,
            ...(onCall ? { onCall: true } : {}),
          });
          break;
        }
        case "approval.resolved": {
          const asked = items[this.index.get(`p:${event.data.approvalId}`) ?? -1];
          if (asked?.type === "approval" && asked.onCall && asked.callId) {
            const option = asked.options.find((o) => o.id === event.data.optionId);
            replace(`c:${asked.callId}`, (it) =>
              it.type === "tool"
                ? {
                    ...it,
                    approval: {
                      approvalId: event.data.approvalId,
                      forPerson: asked.forPerson,
                      resolved: {
                        option,
                        by: event.data.by,
                        feedback: event.data.feedback,
                        ...(event.data.auto ? { auto: true } : {}),
                        ...(event.data.director ? { director: event.data.director } : {}),
                      },
                    },
                  }
                : it,
            );
          }
          replace(`p:${event.data.approvalId}`, (it) =>
            it.type === "approval"
              ? {
                  ...it,
                  resolved: {
                    optionId: event.data.optionId,
                    by: event.data.by,
                    feedback: event.data.feedback,
                    ...(event.data.auto ? { auto: true } : {}),
                    ...(event.data.director ? { director: event.data.director } : {}),
                  },
                }
              : it,
          );
          break;
        }
        case "request.pending":
          push(`r:${event.data.requestId}`, {
            type: "request",
            key: `r:${event.data.requestId}`,
            requestId: event.data.requestId,
            request: event.data.request,
          });
          break;
        case "request.resolved":
          replace(`r:${event.data.requestId}`, (it) =>
            it.type === "request"
              ? { ...it, resolved: { outcome: event.data.outcome, by: event.data.by } }
              : it,
          );
          break;
        case "question.asked":
          if (snap.suggestions) set({ suggestions: null });
          push(`q:${event.data.questionId}`, {
            type: "question",
            key: `q:${event.data.questionId}`,
            questionId: event.data.questionId,
            text: event.data.text,
            choices: event.data.choices,
            allowFreeText: event.data.allowFreeText,
            header: event.data.header,
            choiceDescriptions: event.data.choiceDescriptions,
            multiSelect: event.data.multiSelect,
            groupId: event.data.groupId,
          });
          break;
        case "question.answered":
          replace(`q:${event.data.questionId}`, (it) =>
            it.type === "question"
              ? {
                  ...it,
                  resolved: {
                    answer: event.data.answer,
                    by: event.data.by,
                    ...(event.data.declined ? { declined: true } : {}),
                    ...(event.data.director ? { director: event.data.director } : {}),
                  },
                }
              : it,
          );
          break;
        case "surface.shown":
          push(`f:${event.data.surfaceId}`, {
            type: "surface",
            key: `f:${event.data.surfaceId}`,
            surfaceId: event.data.surfaceId,
            title: event.data.title,
            surface: event.data.surface as unknown as Surface,
          });
          break;
        case "surface.updated":
          replace(`f:${event.data.surfaceId}`, (it) => {
            if (it.type !== "surface") return it;
            const next = applyPatch(it.surface, event.data.patch as never);
            return next.ok ? { ...it, surface: next.surface } : it;
          });
          break;
        case "surface.result":
          replace(`f:${event.data.surfaceId}`, (it) =>
            it.type === "surface"
              ? { ...it, result: { outcome: event.data.outcome, by: event.data.by } }
              : it,
          );
          break;
        case "plan.updated":
          set({ plan: event.data.entries });
          break;
        case "task.updated": {
          const d = event.data;
          const before = snap.tasks[d.taskId];
          const callId = d.callId ?? before?.callId;
          const command = d.command ?? before?.command;
          const dueAt = d.dueAt ?? before?.dueAt;
          const task: JobTask = {
            taskId: d.taskId,
            kind: d.kind,
            title: d.title,
            status: d.status,
            ...(callId ? { callId } : {}),
            ...(command ? { command } : {}),
            ...(dueAt ? { dueAt } : {}),
            startedAt: before?.startedAt ?? event.at,
            ...(d.status !== "running" ? { endedAt: before?.endedAt ?? event.at } : {}),
          };
          set({ tasks: { ...snap.tasks, [d.taskId]: task } });
          break;
        }
        case "context.updated":
          set({ context: { ...event.data, at: event.at } });
          break;
        case "usage": {
          const input =
            (event.data.inputTokens ?? 0) +
            (event.data.cachedInputTokens ?? 0) +
            (event.data.cacheWriteTokens ?? 0) +
            (event.data.cacheWrite5mTokens ?? 0) +
            (event.data.cacheWrite1hTokens ?? 0);
          if (input > 0) set({ lastInputUsage: { tokens: input, at: event.at } });
          if (event.turnId && turns[event.turnId]) {
            const t = turns[event.turnId] as TurnStats;
            turns[event.turnId] = {
              ...t,
              outputTokens: t.outputTokens + (event.data.outputTokens ?? 0),
              costUsd: event.data.costUsd === undefined ? t.costUsd : (t.costUsd ?? 0) + event.data.costUsd,
            };
            turnsChanged = true;
          }
          const u = snap.usage;
          set({
            usage: {
              inputTokens: u.inputTokens + (event.data.inputTokens ?? 0),
              outputTokens: u.outputTokens + (event.data.outputTokens ?? 0),
              cachedInputTokens: u.cachedInputTokens + (event.data.cachedInputTokens ?? 0),
              costUsd: event.data.costUsd === undefined ? u.costUsd : (u.costUsd ?? 0) + event.data.costUsd,
            },
          });
          break;
        }
        case "notice": {
          if (event.data.code === "compacted") set({ context: null, lastInputUsage: null });
          if (event.data.queued) {
            const { messageId, text } = event.data.queued;
            set({ queued: [...snap.queued, { messageId, text, at: event.at }] });
          }
          if (event.data.code === "queued_not_sent" && snap.queued.length > 0) set({ queued: [] });
          // Bookkeeping: which helper reports the job's harness has had (jobs.md section 3, "Helpers report back").
          if (event.data.code === "helpers_reported") break;
          if (event.data.helper) {
            const helper = event.data.helper;
            const last = items.at(-1);
            if (last?.type === "helper" && last.report.event === helper.event) {
              const previous = last.reports ?? [last.report];
              const duplicate = previous.findIndex(
                (r) => r.jobId === helper.jobId && r.summary === helper.summary && r.result === helper.result,
              );
              const reports =
                duplicate < 0
                  ? [...previous, helper]
                  : previous.map((r, i) => (i === duplicate ? helper : r));
              replace(last.key, () => ({ ...last, report: helper, at: event.at, reports }));
            } else
              push(`n:${event.seq}`, { type: "helper", key: `n:${event.seq}`, report: helper, at: event.at });
            break;
          }
          if (event.data.code === "account_switched") {
            addNote(
              {
                noteId: `account:${event.seq}`,
                kind: "account.switched",
                summary: event.data.text,
                agentText: JSON.stringify(event.data, null, 2),
              },
              event.at,
            );
            break;
          }
          if (event.data.code === "github_changed") {
            addNote(
              {
                noteId: `legacy-github:${event.seq}`,
                kind: "github.changed",
                summary: "GitHub connection updated",
                agentText: event.data.text,
              },
              event.at,
            );
            break;
          }
          const usage =
            /^usage_(?:limit|burn)_/.test(event.data.code) ||
            (event.data.code === "rate_limit" &&
              event.data.text === "Claude Code is close to its usage limit.");
          const usageKey = `usage:${event.data.code}`;
          if (
            usage &&
            replace(usageKey, (it) =>
              it.type === "notice" ? { ...it, text: event.data.text, level: event.data.level } : it,
            )
          )
            break;
          const grouped = event.data.code === "unmapped_event";
          const key = usage
            ? usageKey
            : grouped
              ? `unmapped:${event.data.itemType ?? event.data.text}`
              : `n:${event.seq}`;
          if (
            grouped &&
            replace(key, (it) =>
              it.type === "notice"
                ? { ...it, count: (it.count ?? 1) + 1, raw: event.data.raw ?? it.raw }
                : it,
            )
          )
            break;
          push(key, {
            type: "notice",
            key,
            level: event.data.level,
            code: event.data.code,
            text: event.data.text,
            ...(grouped ? { count: 1, raw: event.data.raw } : {}),
          });
          break;
        }
        case "model.loading":
          set({ modelLoading: event.data });
          break;
        case "history.rewound": {
          const at = this.index.get(`u:${event.data.fromMessageId}`);
          if (at === undefined) break;
          const cut = items.slice(at);
          items = items.slice(0, at);
          itemsCopied = true;
          structural = true;
          for (const gone of cut) {
            this.index.delete(gone.key);
            if (gone.type === "assistant" || gone.type === "thinking") this.texts.delete(gone.key);
            if (gone.type === "assistant") {
              this.raw.delete(gone.key);
              this.derived.delete(gone.messageId);
            }
          }
          set({ turnActive: false, plan: null, modelLoading: null, suggestions: null });
          break;
        }
        case "message.feedback": {
          const forMessage = { ...(feedback[event.data.messageId] ?? {}) };
          if (event.data.rating === "none") delete forMessage[event.data.by.id];
          else forMessage[event.data.by.id] = event.data.rating;
          feedback = { ...feedback, [event.data.messageId]: forMessage };
          feedbackChanged = true;
          break;
        }
        case "error":
          push(`e:${event.seq}`, { type: "error", key: `e:${event.seq}`, error: event.data });
          break;
      }
    }

    if (turnsChanged) snap = { ...snap, turns };
    if (feedbackChanged) snap = { ...snap, feedback };
    if (structural) {
      this.snap = itemsCopied ? { ...snap, items } : snap;
      for (const l of this.listeners) l();
    }
    for (const id of dirtyText) for (const l of this.textListeners.get(id) ?? []) l();
  }
}

/** A call's shortened seqs with this event's, when the first load shortened it too. */
function trimmedWith(call: ToolCall, event: JobEvent): Pick<ToolCall, "trimmed"> {
  return event.trimmed ? { trimmed: [...(call.trimmed ?? []), event.seq] } : {};
}

/** Builds a snapshot from a list of events; for tests and one-off reads. */
export function buildTranscript(events: readonly JobEvent[]): {
  snapshot: Snapshot;
  text: (id: string) => string;
} {
  const store = new TranscriptStore();
  store.apply(events);
  return { snapshot: store.getSnapshot(), text: store.getText };
}

export const assistantTextId = (messageId: string) => `a:${messageId}`;
export const thinkingTextId = (messageId: string) => `t:${messageId}`;

/** Several tool calls of one category in a row, shown as one line that opens (job view: grouped by category). */
export interface ToolGroup {
  type: "toolGroup";
  key: string;
  category: ToolCategory;
  calls: ToolCall[];
}
export type Block = Exclude<Item, ToolCall> | ToolCall | ToolGroup;

/**
 * An approval its call's row shows has no line of its own once it is answered, or while it is answered in the
 * request panel (`inPanel`); one waiting for someone else, or with nowhere else to answer it, keeps its card.
 */
export function foldsIntoCall(item: Item, inPanel: (item: Item) => boolean = () => false): boolean {
  return item.type === "approval" && item.onCall === true && (item.resolved !== undefined || inPanel(item));
}

export function groupItems(items: readonly Item[], inPanel?: (item: Item) => boolean): Block[] {
  const out: Block[] = [];
  for (const item of items) {
    if (foldsIntoCall(item, inPanel)) continue;
    const last = out.at(-1);
    // A call that ran a sub-agent stands on its own line, so its link to the sub-agent's job stays in view.
    // So does a call waiting for a person, so its "Waiting for you" stays in view.
    const waits = (c: Item | Block | undefined) =>
      c?.type === "tool" && c.approval !== undefined && !c.approval.resolved;
    if (
      item.type === "tool" &&
      !item.childJobId &&
      !waits(item) &&
      !(last?.type === "tool" && (last.childJobId || waits(last)))
    ) {
      if (last?.type === "toolGroup" && last.category === item.category) {
        last.calls.push(item);
        continue;
      }
      if (last?.type === "tool" && last.category === item.category) {
        out[out.length - 1] = {
          type: "toolGroup",
          key: `g:${last.key}`,
          category: item.category,
          calls: [last, item],
        };
        continue;
      }
    }
    out.push(item);
  }
  return out;
}

/** Approvals, questions and elicitations nobody has answered: what the job is waiting for. */
export function waitingOn(items: readonly Item[]): Item[] {
  return items.filter(
    (i) => (i.type === "approval" || i.type === "question" || i.type === "elicitation") && !i.resolved,
  );
}

/** What sits in an agent's run: everything but the person's messages. */
export type RunPart = Exclude<Block, { type: "user" } | { type: "steer" }>;

/**
 * A finished stretch of work folded into one line that opens back up (v1's collapsed multi-tool step): the tool
 * calls, the reasoning that framed them and the short updates written between them.
 */
export interface Step {
  type: "step";
  key: string;
  parts: RunPart[];
  calls: ToolCall[];
}

/** The fewest calls a step folds at. */
export const STEP_MIN_CALLS = 2;

/**
 * Prose that carries its own structure is an answer, not a status update: a heading, table, list, code fence, or
 * three paragraphs or more. Such prose stays on the run even when more work follows it.
 */
export function isStructuredProse(text: string): boolean {
  if (/^\s{0,3}(?:#{1,6}\s|\||```|[-*+]\s|\d+[.)]\s)/m.test(text)) return true;
  return text.split(/\n\s*\n/).filter((p) => p.trim()).length >= 3;
}

export const callsOf = (part: RunPart): ToolCall[] =>
  part.type === "tool" ? [part] : part.type === "toolGroup" ? part.calls : [];

/**
 * Folds an agent's run into steps, by v1's rules:
 *
 * - A step is the work between two things a person reads: tool calls, reasoning, and updates that more work
 *   follows (prose without structure that comes before a later call in the run). Updates stay inside the step.
 * - Nothing folds while the turn is still going: the agent's work stays in view until it is done (`ended`).
 * - Then a step folds with at least two calls and none still running. A failed call folds with the rest; the
 *   line counts it.
 *
 * `textOf` gives an assistant message's visible text. `standsAlone` picks calls that never fold: like a sub-agent's
 * call, each ends the step before it and stays in view on its own line (the edits and writes of a person who shows
 * them expanded, Settings > Chat).
 */
export function foldSteps(
  parts: readonly RunPart[],
  o: {
    ended: boolean;
    director?: boolean | undefined;
    textOf: (messageId: string) => string;
    standsAlone?: ((part: RunPart) => boolean) | undefined;
  },
): (RunPart | Step)[] {
  const out: (RunPart | Step)[] = [];
  let phase: RunPart[] = [];
  const lastCall = parts.reduce((at, p, i) => (callsOf(p).length > 0 ? i : at), -1);
  const close = (finished: boolean) => {
    const calls = phase.flatMap(callsOf);
    if (finished && o.ended && calls.length >= STEP_MIN_CALLS && calls.every((c) => c.status !== "running")) {
      out.push({ type: "step", key: `st:${calls[0]?.key}`, parts: phase, calls });
    } else {
      out.push(...phase);
    }
    phase = [];
  };
  parts.forEach((part, i) => {
    // A call that ran one of the harness's own sub-agents is read like prose: it ends the step before it and
    // stays in view, with its link to the sub-agent's job.
    if ((part.type === "tool" && part.childJobId) || (callsOf(part).length > 0 && o.standsAlone?.(part))) {
      close(true);
      out.push(part);
      return;
    }
    if (part.type === "tool" || part.type === "toolGroup" || part.type === "thinking") {
      phase.push(part);
      return;
    }
    if (part.type === "assistant") {
      const text = o.textOf(part.messageId);
      if (!text.trim()) {
        phase.push(part);
        return;
      }
      const hasCalls = phase.some((p) => callsOf(p).length > 0);
      if (o.director && part.phase ? part.phase === "commentary" : i < lastCall && !isStructuredProse(text)) {
        // An update before more work joins the step, as in v1: a run of calls narrated one by one ("Now the
        // config", a call, "Next the tests", a call) folds into one line, with the updates inside it.
        phase.push({ ...part, interim: true });
        return;
      }
      close(hasCalls);
      out.push(part);
      return;
    }
    close(true);
    out.push(part);
  });
  close(o.ended);
  return out;
}

const STEP_ORDER: ToolCategory[] = [
  "fetch",
  "browser",
  "execute",
  "edit",
  "delete",
  "read",
  "search",
  "turnpanel",
  "think",
];

/** The kind of work that names a folded step's icon: the most telling one in it (v1's order), else `other`. */
export function stepCategory(calls: readonly ToolCall[]): ToolCategory {
  const kinds = new Set(calls.map((c) => c.category));
  return STEP_ORDER.find((k) => kinds.has(k)) ?? "other";
}

/** What a permission mode change says when opened: the modes by name, who changed it and when it applies. */
function permissionDetails(data: {
  label: string;
  fromLabel?: string | undefined;
  byName?: string | undefined;
  applies: "now" | "next_turn";
  director?: { reason: string } | undefined;
  confirmRequestId?: string | undefined;
}): string {
  return [
    data.fromLabel ? `From: ${data.fromLabel}` : undefined,
    `To: ${data.label}`,
    data.byName ? `Changed by: ${data.byName}${data.director ? ", via Director" : ""}` : undefined,
    data.director ? `Reason: ${data.director.reason}` : undefined,
    data.confirmRequestId ? "Allowed on a card in Director chat" : undefined,
    `Applies: ${data.applies === "now" ? "now, in the running turn" : "from the next turn"}`,
  ]
    .filter(Boolean)
    .join("\n");
}
