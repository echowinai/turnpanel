import type { JobEvent, Principal } from "@turnpanel/api";
import type { JobPort } from "./job-port.js";
import { SentenceStream, toSpeakable } from "./speech-text.js";

/** Progress notes are spoken at most this often, and never the same one twice. */
const NOTE_EVERY_MS = 8_000;

export interface BridgeContext {
  principal: Principal;
  spaceId: string;
  /** The job being talked to; the agent can start one when there is none. */
  jobId?: string;
}

/**
 * Between a voice session and a job: what was said goes in as a message, what the job answers comes back as
 * speakable sentences. It adds only text in and text out, so every harness works the same (voice.md section 5).
 */
export class JobBridge {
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
  async send(text: string): Promise<"turn" | "steer" | "queued"> {
    if (!this.ctx.jobId) {
      this.ctx.jobId = await this.port.start(this.ctx.principal, this.ctx.spaceId, text);
      return "turn";
    }
    return this.port.send(this.ctx.principal, this.ctx.spaceId, this.ctx.jobId, text);
  }

  async stopTurn(): Promise<void> {
    if (this.ctx.jobId)
      await this.port.stop(this.ctx.principal, this.ctx.spaceId, this.ctx.jobId).catch(() => undefined);
  }

  /**
   * Speaks the job's assistant messages as they stream in, a sentence at a time (local voice). Does nothing
   * until the session has a job.
   */
  readReplies(onSentence: (text: string) => void, onTurnEnded: () => void): void {
    const jobId = this.ctx.jobId;
    if (!jobId) return;
    const open = new Map<string, { stream: SentenceStream; text: string }>();
    const slot = (id: string) => {
      let s = open.get(id);
      if (!s) {
        s = { stream: new SentenceStream(), text: "" };
        open.set(id, s);
      }
      return s;
    };
    this.stopWatching?.();
    this.stopWatching = this.port.watch(jobId, (event) => {
      if (event.kind === "message.delta") {
        const s = slot(event.data.messageId);
        s.text += event.data.text;
        for (const sentence of s.stream.feed(s.text)) onSentence(sentence);
      } else if (event.kind === "message.assistant") {
        // The whole message: what was not spoken from the deltas is spoken now, so nothing is read twice.
        const s = slot(event.data.messageId);
        for (const sentence of s.stream.flush(event.data.text)) onSentence(sentence);
        open.delete(event.data.messageId);
      } else if (event.kind === "turn.ended") {
        open.clear();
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
          answers.push(event.data.text);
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
      const delivered = await this.send(text);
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
