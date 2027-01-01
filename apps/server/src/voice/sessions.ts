import { ApiError, type AuditRecordInput, type Principal } from "@turnpanel/api";
import {
  VOICE_DOWN_SAMPLE_RATE,
  VOICE_UP_SAMPLE_RATE,
  type VoiceAudioOut,
  type VoiceEvent,
  type VoiceFrame,
  type VoiceInput,
  type VoiceMode,
} from "@turnpanel/api/voice-live";
import type { Hub } from "../stream/hub.js";
import type { EngineId, VoiceService, VoiceSession, VoiceSink } from "./types.js";

/** A session whose last subscriber left is ended after this long: a reloaded tab has time to come back. */
export const RECONNECT_GRACE_MS = 8_000;
/** Nothing heard and nothing said for this long ends the session. */
export const IDLE_END_MS = 10 * 60_000;
const WATCH_EVERY_MS = 2_000;

interface Live {
  id: string;
  topic: `voice:${string}`;
  personId: string;
  spaceId: string;
  jobId?: string;
  mode: VoiceMode;
  engine: EngineId;
  session: VoiceSession;
  startedAt: number;
  director: boolean;
  lastActivity: number;
  /** When the last subscriber went away, or the session started and nobody has subscribed yet. */
  unwatchedSince: number | undefined;
  everWatched: boolean;
  outSeq: number;
  lastState?: VoiceEvent;
  ended: boolean;
}

export interface VoiceSessionsOptions {
  service: VoiceService;
  hub: Hub;
  audit: { record(input: AuditRecordInput): unknown };
  now?: () => number;
  /** Tests turn the watchdog off and call `sweep` themselves. */
  watch?: boolean;
}

export interface StartedVoice {
  sessionId: string;
  topic: string;
  mode: VoiceMode;
  engine: EngineId;
}

/**
 * Every live voice session: who owns it, where its output goes (the `voice:<sessionId>` stream topic), and
 * the audit record at both ends. A person has one live session; starting another ends the first.
 */
export class VoiceSessions {
  private startup = new AbortController();
  private readonly live = new Map<string, Live>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly o: VoiceSessionsOptions) {
    this.now = o.now ?? Date.now;
    if (o.watch !== false) {
      this.timer = setInterval(() => this.sweep(), WATCH_EVERY_MS);
      this.timer.unref?.();
    }
  }

  async start(
    principal: Principal,
    spaceId: string,
    input: { director?: boolean; engine?: EngineId; mode: VoiceMode; jobId?: string; language?: string },
  ): Promise<StartedVoice> {
    const personId = principal.personId;
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");

    // The session's id exists only once the service has made it, but its sink needs the id to publish: so the
    // sink looks the session up lazily, and only a worker failure needs to survive until the first subscription.
    let current: Live | undefined;
    const { signal } = this.startup;
    const sink = this.sinkFor(() => (signal.aborted || current?.ended ? undefined : current));
    let warmupError: VoiceEvent | undefined;
    const report = sink.error;
    sink.error = (code, message) => {
      if (code === "worker_failed" && !signal.aborted && !current) {
        warmupError = { type: "error", code, message };
        return;
      }
      report(code, message);
    };
    // Registering a session that already ended would leave a client listening to nothing.
    let over = false;
    const ended = sink.ended;
    sink.ended = (reason) => {
      over = true;
      ended(reason);
    };
    const session = await this.o.service.start(
      {
        startup: signal,
        principal,
        personId,
        spaceId,
        director: input.director,
        engine: input.engine,
        mode: input.mode,
        jobId: input.jobId,
        language: input.language,
      },
      sink,
    );
    // Policy can change after the service returns but before this continuation runs.
    if (signal.aborted) {
      await session.stop("stopped").catch(() => undefined);
      throw signal.reason;
    }
    if (over) throw new ApiError("unavailable", "Voice ended while it was starting. Try again.");
    const now = this.now();
    current = {
      id: session.id,
      topic: `voice:${session.id}`,
      personId,
      spaceId,
      jobId: input.jobId,
      mode: session.mode,
      engine: session.engine,
      session,
      startedAt: now,
      director: input.director === true,
      lastActivity: now,
      unwatchedSince: now,
      everWatched: false,
      outSeq: 0,
      // Engines report "listening" as they open, before this record exists, so that is where a session begins.
      lastState: warmupError ?? { type: "state", state: "listening" },
      ended: false,
    };
    // Validate the replacement first. end removes its entry synchronously before closing the engine.
    const replacing: Promise<void>[] = [];
    for (const other of this.live.values()) {
      if (other.personId === personId) replacing.push(this.end(other, "replaced"));
    }
    this.live.set(session.id, current);
    this.o.audit.record({
      actor: { type: "person", id: personId, via: "session" },
      action: "voice.session_started",
      outcome: "success",
      target: { type: "voice_session", id: session.id },
      context: { space: spaceId, ...(input.jobId ? { job: input.jobId } : {}) },
      details: { mode: session.mode, engine: session.engine },
    });
    await Promise.all(replacing);
    signal.throwIfAborted();
    return { sessionId: session.id, topic: current.topic, mode: session.mode, engine: session.engine };
  }

  /** Who may subscribe to and send audio on a session: the person who started it. */
  owns(sessionId: string, personId: string | undefined): boolean {
    const s = this.live.get(sessionId);
    return Boolean(s && personId && s.personId === personId);
  }

  /** A Director call must still belong to this exact spoken request. */
  async stopSpoken(principal: Principal, noteId: string) {
    const current = [...this.live.values()].find(
      (s) =>
        s.director &&
        s.engine === "local" &&
        principal.caller === "director" &&
        principal.personId === s.personId &&
        principal.directorSpaceId === s.spaceId &&
        principal.jobId === s.jobId &&
        s.session.ownsSpokenNote?.(noteId),
    );
    if (!current) throw new ApiError("not_found", "That spoken request is no longer active.");
    await this.end(current, "stopped");
  }

  async stop(
    sessionId: string,
    personId: string,
    reason: "stopped" | "idle" | "disconnected" = "stopped",
  ): Promise<void> {
    const s = this.live.get(sessionId);
    if (!s || s.personId !== personId) {
      // Stopping a session that is already over is not an error: the caller wanted it ended.
      return;
    }
    await this.end(s, reason);
  }

  pushAudio(
    sessionId: string,
    personId: string | undefined,
    frame: Pick<VoiceFrame, "pcm" | "sampleRate">,
  ): void {
    const s = this.live.get(sessionId);
    if (!s || !personId || s.personId !== personId || s.ended) return;
    // The microphone is always sent at 16 kHz; anything else would be misheard, so it is refused loudly.
    if (frame.sampleRate !== VOICE_UP_SAMPLE_RATE) {
      this.publish(s, {
        type: "error",
        code: "bad_audio",
        message: `Send microphone audio at ${VOICE_UP_SAMPLE_RATE} Hz.`,
      });
      return;
    }
    s.session.pushAudio(frame.pcm);
  }

  control(sessionId: string, personId: string | undefined, input: VoiceInput): void {
    const s = this.live.get(sessionId);
    if (!s || !personId || s.personId !== personId) return;
    s.lastActivity = this.now();
    s.session.control(input);
  }

  /** A client just subscribed: tell it where the session is, because what was published before is gone. */
  subscribed(sessionId: string): void {
    const s = this.live.get(sessionId);
    if (!s) return;
    s.everWatched = true;
    s.unwatchedSince = undefined;
    const initial = s.lastState;
    if (initial?.type === "error") s.lastState = undefined;
    if (initial) this.o.hub.publish(s.topic, initial);
    if (s.session.debug) this.publish(s, { type: "voice_debug" });
  }

  /** The watchdog: ends sessions nobody listens to any more, or that have gone quiet. */
  sweep(): void {
    const now = this.now();
    for (const s of [...this.live.values()]) {
      if (s.ended) continue;
      const watchers = this.o.hub.subscriberCount(s.topic);
      if (watchers > 0) {
        s.unwatchedSince = undefined;
        s.everWatched = true;
      } else if (s.unwatchedSince === undefined) {
        s.unwatchedSince = now;
      } else if (now - s.unwatchedSince >= RECONNECT_GRACE_MS) {
        void this.end(s, "disconnected");
        continue;
      }
      if (!s.director && now - s.lastActivity >= IDLE_END_MS) void this.end(s, "idle");
    }
  }

  async stopAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.stopActive();
  }

  async stopActive(): Promise<void> {
    // A later re-enable permits fresh starts without reviving any pending ones.
    this.startup.abort(new ApiError("forbidden", "Voice was stopped during startup."));
    this.startup = new AbortController();
    await Promise.all([...this.live.values()].map((s) => this.end(s, "stopped")));
  }

  activeCount(): number {
    return this.live.size;
  }

  private async end(
    s: Live,
    reason: "stopped" | "idle" | "error" | "disconnected" | "replaced",
  ): Promise<void> {
    if (s.ended) return;
    s.ended = true;
    this.live.delete(s.id);
    // Engines call sink.ended themselves when they give up; stopping twice is harmless.
    await s.session.stop(reason).catch(() => undefined);
    this.publish(s, { type: "ended", reason });
    this.o.audit.record({
      actor: { type: "person", id: s.personId, via: "session" },
      action: "voice.session_ended",
      outcome: reason === "error" ? "failure" : "success",
      target: { type: "voice_session", id: s.id },
      context: { space: s.spaceId, ...(s.jobId ? { job: s.jobId } : {}) },
      details: {
        mode: s.mode,
        engine: s.engine,
        reason,
        durationSeconds: Math.round((this.now() - s.startedAt) / 1000),
      },
    });
  }

  private publish(s: Live, event: VoiceEvent): void {
    if (event.type === "state") s.lastState = event;
    this.o.hub.publish(s.topic, event);
  }

  private sinkFor(get: () => Live | undefined): VoiceSink {
    const touch = (s: Live) => {
      s.lastActivity = this.now();
    };
    return {
      reply: (messageId, text) => {
        const s = get();
        if (s) this.publish(s, { type: "director.reply", messageId, text });
      },
      review: (route) => {
        const s = get();
        if (s) this.publish(s, { type: "review", route });
      },
      state: (state) => {
        const s = get();
        if (s) this.publish(s, { type: "state", state });
      },
      transcript: (role, text, final) => {
        const s = get();
        if (!s) return;
        touch(s);
        this.publish(s, { type: "transcript", role, text, final });
      },
      audio: (pcm, sampleRate, sent) => {
        const s = get();
        if (!s) return;
        touch(s);
        const frame: VoiceAudioOut = {
          voiceAudio: true,
          ...(sent ? { sent } : {}),
          seq: ++s.outSeq,
          sampleRate: sampleRate || VOICE_DOWN_SAMPLE_RATE,
          pcm,
        };
        this.o.hub.publish(s.topic, frame);
      },
      flush: () => {
        const s = get();
        if (s) this.publish(s, { type: "flush" });
      },
      error: (code, message) => {
        const s = get();
        if (!s) return;
        const event = { type: "error" as const, code, message };
        if (code === "worker_failed") {
          // Never replay "listening" after a failed warmup. Deliver the error once.
          if (!s.everWatched && !this.o.hub.subscriberCount(s.topic)) {
            s.lastState = event;
            return;
          }
          s.lastState = undefined;
        }
        this.publish(s, event);
      },
      ended: (reason) => {
        const s = get();
        if (s) void this.end(s, reason);
      },
    };
  }
}
