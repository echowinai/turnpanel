import {
  hasReasoningMarkup,
  type JobEvent,
  type Principal,
  partialTagLength,
  splitReasoning,
  withoutQuietMarker,
  withoutReasoning,
} from "@turnpanel/api";
import type { JobPort } from "./job-port.js";
import { SentenceStream, SpokenWords, speechDraft, toSpeakable } from "./speech-text.js";

/** Progress notes are spoken at most this often, and never the same one twice. */
const NOTE_EVERY_MS = 8_000;

export interface BridgeContext {
  trace?: import("./trace.js").VoiceTrace;
  principal: Principal;
  spaceId: string;
  /** The job being talked to; the agent can start one when there is none. */
  jobId?: string;
  director?: boolean;
  reply?(messageId: string, text: string): void;
}

/**
 * Between a voice session and a job: what was said goes in as a message, what the job answers comes back as
 * speakable sentences. It adds only text in and text out, so every harness works the same (voice.md section 5).
 */
export class JobBridge {
  suppress: (reason: string) => void = () => {};
  spokenNoteId?: string;
  private sending?: { text: string };
  private origin?: string;
  private readonly requests = new Set<string>();
  private stopWatching: (() => void) | undefined;

  constructor(
    private readonly port: JobPort,
    private readonly ctx: BridgeContext,
    private readonly now: () => number = Date.now,
  ) {}

  get jobId(): string | undefined {
    return this.ctx.jobId;
  }

  /** Sends words to the job as a message from the person. Starts a job when the session has none. */
  async send(
    text: string,
    opts?: {
      spoken?: boolean;
      voiceView?: import("@turnpanel/api/voice-live").VoiceView;
      voiceAlert?: string;
    },
  ): Promise<"turn" | "steer" | "queued"> {
    if (!this.ctx.jobId) {
      this.ctx.jobId = await this.port.start(this.ctx.principal, this.ctx.spaceId, text);
      return "turn";
    }
    const delivery = { text };
    if (this.ctx.director && opts?.spoken) {
      this.sending = delivery;
      this.origin = undefined;
      this.spokenNoteId = undefined;
    }
    try {
      return await this.port.send(this.ctx.principal, this.ctx.spaceId, this.ctx.jobId, text, opts);
    } finally {
      if (this.sending === delivery) this.sending = undefined;
    }
  }

  async stopTurn(): Promise<void> {
    if (this.ctx.jobId)
      await this.port.stop(this.ctx.principal, this.ctx.spaceId, this.ctx.jobId).catch(() => undefined);
  }

  /**
   * Director streams complete words into Soprano. Other sessions use sentence boundaries.
   */
  readReplies(
    speaker: () => {
      sentence: (text: string) => void;
      part: ((id: string, text: string, final: boolean) => void) | undefined;
    },
    onTurnEnded: () => void,
    supersede?: () => void,
  ): void {
    const jobId = this.ctx.jobId;
    if (!jobId) return;
    // Reading survives speech cancellation, queued turns and TTS filtering.
    let readingTurn: string | undefined;
    const drafts = new Map<string, string | null>();
    const spoken = new Set<string>();
    let lastSeq = -1;
    const finished = new Set<string>();
    // Some harnesses prefix the final answer with their pre-tool progress line.
    let first: { id: string; text: string } | undefined;
    let working = false;
    let queued: string | undefined;
    const fresh = (id: string, draft: string, final: boolean) => {
      const text = speechDraft(draft);
      if (!this.ctx.director || !text) return text;
      if (!first || first.id === id) {
        first = { id, text: text.trim() };
        return text;
      }
      if (!/^[^.!?]{1,140}[.!?]$/.test(first.text)) return text;
      const raw = text.trimStart();
      if (!final && first.text.startsWith(raw)) return "";
      return raw.startsWith(first.text) ? raw.slice(first.text.length).trimStart() : text;
    };
    // Keep the same playback state for the entire message.
    const create = () => ({
      ...speaker(),
      words: new SpokenWords(),
      stream: new SentenceStream(),
      text: "",
      drained: false,
    });
    const open = new Map<string, ReturnType<typeof create>>();
    const slot = (id: string) => {
      let s = open.get(id);
      if (!s) {
        s = create();
        open.set(id, s);
      }
      return s;
    };
    const drain = (id: string, raw: string) => {
      const s = slot(id);
      const text = fresh(id, raw, true);
      if (s.part) {
        const tail = s.words.feed(text, true);
        s.part(id, tail, true);
      } else for (const sentence of s.stream.flush(text)) s.sentence(sentence);
    };
    this.suppress = (reason) => {
      if (!this.ctx.director) return;
      if (["interrupt", "new-speech"].includes(reason)) this.sending = undefined;
      this.ctx.trace?.write("reply.cancel", { reason, pending: open.size });
      for (const id of open.keys()) finished.add(id);
      open.clear();
      spoken.clear();
      this.spokenNoteId = undefined;
      first = undefined;
      working = false;
    };
    this.stopWatching?.();
    this.stopWatching = this.port.watch(jobId, (event) => {
      if (this.ctx.director && (event.jobId !== jobId || event.spaceId !== this.ctx.spaceId)) return;
      // Job watches deliver ordered events. Replayed frames must never speak twice.
      if (event.seq <= lastSeq) {
        this.ctx.trace?.write("reply.drop", { reason: "replay", seq: event.seq });
        return;
      }
      lastSeq = event.seq;
      const trace = this.ctx.trace;
      if (event.kind === "turn.started" || event.kind === "steer.user" || event.kind === "message.user")
        trace?.bind({ turnId: event.turnId, personMessageId: event.data.messageId });
      if (event.kind === "message.delta" || event.kind === "message.assistant")
        trace?.write(event.kind, {
          turnId: event.turnId,
          messageId: event.data.messageId,
          chars: event.data.text.length,
        });
      else if (["turn.started", "turn.ended", "steer.user", "tool.started"].includes(event.kind))
        trace?.write(event.kind, { turnId: event.turnId });
      if (this.ctx.director) {
        if (event.kind === "notice" && event.data.code === "message_queued" && event.data.queued) {
          queued = event.data.queued.messageId;
          if (this.sending?.text === event.data.queued.text) {
            this.origin = queued;
            this.requests.add(queued);
          }
          this.suppress("queued");
          supersede?.();
        }
        if (event.kind === "steer.user" || event.kind === "message.user") {
          if (readingTurn !== event.turnId) drafts.clear();
          readingTurn = undefined;
          if (this.sending?.text === event.data.text) {
            this.origin = event.data.messageId;
            this.requests.add(event.data.messageId);
          }
          // Starting a queued request is not a second utterance. The queue notice already flushed earlier speech.
          if (!queued) {
            this.suppress(event.kind);
            supersede?.();
          }
        }
        if (event.kind === "system.note" && event.data.kind === "voice.spoken" && event.turnId) {
          readingTurn =
            event.data.messageId && this.requests.delete(event.data.messageId) ? event.turnId : undefined;
          if (queued && queued !== event.data.messageId) {
            trace?.write("reply.drop", { reason: "superseded" });
            return;
          }
          queued = undefined;
          trace?.bind({ turnId: event.turnId, personMessageId: event.data.messageId });
          if (this.origin && this.origin === event.data.messageId) this.spokenNoteId = event.data.noteId;
          spoken.add(event.turnId);
        }
        if (
          readingTurn &&
          readingTurn === event.turnId &&
          (event.kind === "message.delta" || event.kind === "message.assistant")
        ) {
          const { messageId, text } = event.data;
          const final = event.kind === "message.assistant";
          if (!final && drafts.get(messageId) === null) return;
          const raw = final ? text : (drafts.get(messageId) ?? "") + text;
          drafts.set(messageId, final ? null : raw);
          const visible = final ? raw : raw.slice(0, raw.length - partialTagLength(raw));
          this.ctx.reply?.(messageId, withoutQuietMarker(withoutReasoning(visible), final).trim());
        }
        if (event.kind === "turn.ended") {
          if (readingTurn === event.turnId) {
            readingTurn = undefined;
            drafts.clear();
          }
          if (event.turnId) spoken.delete(event.turnId);
          this.spokenNoteId = undefined;
          if (!queued) this.sending = undefined;
        } else if (!event.turnId || !spoken.has(event.turnId)) {
          if (event.kind === "message.delta" || event.kind === "message.assistant")
            trace?.write("reply.drop", { reason: "inactive", messageId: event.data.messageId });
          return;
        }
      }
      if (
        (event.kind === "message.delta" || event.kind === "message.assistant") &&
        finished.has(event.data.messageId)
      ) {
        trace?.write("reply.drop", { reason: "finished", messageId: event.data.messageId });
        return;
      }
      if (this.ctx.director) {
        if (event.kind === "tool.started" && /(?:^|[._])voice[._]stop$/i.test(event.data.name)) {
          return;
        }
        const tool = event.kind === "tool.started" && event.data.category !== "think";
        const next =
          event.kind === "message.delta" || event.kind === "message.assistant"
            ? event.data.messageId
            : undefined;
        for (const [id, s] of open) {
          if ((tool && !working) || event.kind === "turn.ended" || (next && next !== id && !s.drained)) {
            drain(id, s.text);
            s.drained = true;
          }
        }
        if (tool && !working) {
          working = true;
          trace?.write("ack.decision", { reason: "tool", hasText: !!first?.text });
        }
      }
      if (event.kind === "message.delta") {
        const s = slot(event.data.messageId);
        s.drained = false;
        const previous = s.text;
        s.text += event.data.text;
        // A first bare close can reclassify the entire prefix. Its offsets no longer
        // describe the answer. Keep this message's speaker and mute generation.
        if (
          previous &&
          !hasReasoningMarkup(previous) &&
          hasReasoningMarkup(s.text) &&
          splitReasoning(s.text).closed[0]?.at === 0
        ) {
          s.words = new SpokenWords();
          s.stream.reset();
          if (first?.id === event.data.messageId) first = undefined;
        }
        // Drain a complete spoken line immediately, even without trailing whitespace.
        // Tool work may start before the harness finalizes this message.
        const raw = fresh(event.data.messageId, s.text, false);
        const boundary = !!this.ctx.director && /[a-zA-Z][.!?]\s*$/.test(raw);
        const text = boundary && !/\s$/.test(raw) ? `${raw} ` : raw;
        if (s.part) {
          const piece = s.words.feed(boundary ? raw : text, boundary);
          if (piece) s.part(event.data.messageId, piece, boundary);
        } else for (const sentence of s.stream.feed(text)) s.sentence(sentence);
      } else if (event.kind === "message.assistant") {
        // The whole message: what was not spoken from the deltas is spoken now, so nothing is read twice.
        drain(event.data.messageId, event.data.text);
        open.delete(event.data.messageId);
        finished.add(event.data.messageId);
      } else if (event.kind === "turn.ended") {
        first = undefined;
        working = false;
        open.clear();
        finished.clear();
        onTurnEnded();
      }
    });
  }

  /**
   * Sends words to the job and waits for the turn to end, for Gemini's `ask_agent`. Resolves with what the job
   * said, ready to be spoken. `progress` hears short notes about what the job is doing meanwhile.
   */
  async delegate(text: string, progress: (note: string) => void, signal: AbortSignal): Promise<string> {
    const startedJob = !this.ctx.jobId;
    const answers: string[] = [];
    let ended: ((outcome: "done" | "stopped" | "failed" | "interrupted") => void) | undefined;
    let failure = "";
    let needs = "";
    let lastNote = "";
    let lastNoteAt = 0;
    const done = new Promise<"done" | "stopped" | "failed" | "interrupted">((resolve) => {
      ended = resolve;
    });
    let skipEnds = 0;
    const seen = new Set<number>();
    const onEvent = (event: JobEvent) => {
      // The same event can arrive from the watch and from the stored history.
      if (seen.has(event.seq)) return;
      seen.add(event.seq);
      switch (event.kind) {
        case "message.assistant":
          answers.push(speechDraft(event.data.text));
          break;
        case "tool.started": {
          if (event.data.category === "think") break;
          const note = event.data.title;
          if (note !== lastNote && this.now() - lastNoteAt >= NOTE_EVERY_MS) {
            lastNote = note;
            lastNoteAt = this.now();
            progress(note);
          }
          break;
        }
        case "approval.requested":
          needs = `The job is waiting for an approval on screen: ${event.data.title}.`;
          break;
        case "question.asked":
          needs = `The job is asking you something on screen: ${event.data.text}`;
          break;
        case "elicitation.requested":
          needs = `${event.data.server} is asking for input on screen: ${event.data.message}`;
          break;
        case "error":
          failure = event.data.message;
          break;
        case "turn.ended":
          if (skipEnds > 0) {
            skipEnds--;
            answers.length = 0;
            needs = "";
            failure = "";
          } else ended?.(event.data.outcome);
          break;
      }
    };

    let unwatch: (() => void) | undefined;
    const onAbort = () => {
      void this.stopTurn();
      ended?.("stopped");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      // A new job's id is only known after it starts, so its events are watched from then; the first turn
      // can't have ended before the job exists.
      if (!startedJob) unwatch = this.port.watch(this.ctx.jobId as string, onEvent);
      const delivered = await this.send(text, { spoken: true });
      if (startedJob) {
        unwatch = this.port.watch(this.ctx.jobId as string, onEvent);
        for (const event of await this.port.history(
          this.ctx.principal,
          this.ctx.spaceId,
          this.ctx.jobId as string,
        )) {
          onEvent(event);
        }
      }
      // A queued message runs after the turn that is running now ends; that earlier end is not ours.
      if (delivered === "queued") skipEnds = 1;
      const outcome = await done;
      if (signal.aborted) return "";
      const spoken = toSpeakable(answers.join("\n\n"));
      if (spoken) return spoken;
      if (needs) return needs;
      if (outcome === "failed" || failure)
        return `The job failed: ${failure || "no reason was given"}. The details are in the job.`;
      return startedJob
        ? "I started that in a job, but it said nothing back yet."
        : "The job finished without saying anything.";
    } finally {
      signal.removeEventListener("abort", onAbort);
      unwatch?.();
    }
  }

  close(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
  }
}
