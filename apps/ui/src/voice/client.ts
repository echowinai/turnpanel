import { ApiError } from "@turnpanel/api";
import type { VoiceMode, VoiceState } from "@turnpanel/api/voice-live";
import { inspectSpeech, type VoiceInput, voiceEvent } from "@turnpanel/api/voice-live";
import { parseInlineTags } from "@turnpanel/ui-schema";
import type { Channel } from "../api/stream";
import { ONSET_BLOCKS } from "./echo";
import { MicEncoder, speechFor } from "./frames";
import type { Mic, MicOpener } from "./mic";
import { micErrorMessage } from "./mic";
import { level } from "./pcm";
import { Playback, type PlaybackContext } from "./playback";

// Retain up to 300 ms before the loud window for softer first words.
const LEAD_BLOCKS = 15;

export interface TranscriptLine {
  role: "user" | "assistant";
  text: string;
}

export interface VoiceSnapshot {
  phase: "idle" | "starting" | "live" | "ended";
  /** What the session is doing, from the server. */
  state: VoiceState;
  /** The line being spoken or heard right now, not final yet. */
  partial: { role: "user" | "assistant"; text: string } | null;
  lines: TranscriptLine[];
  muted: boolean;
  playing: boolean;
  /** The microphone is open: the recording indicator shows exactly when this is true. */
  recording: boolean;
  error: string | null;
  endedReason: string | null;
  review?: string | null;
  speakerMuted?: boolean;
  replies?: { messageId: string; text: string }[];
  reconnecting?: boolean;
}

export interface ChannelHandlers {
  onError?: (code: string, message: string) => void;
  onEvent: (event: unknown) => void;
  onBinary: (data: Uint8Array, subId: string) => void;
}

export interface VoiceClientDeps {
  /** The stream channel for a topic, and the tool call that starts a session. */
  open(topic: `voice:${string}`, handlers: ChannelHandlers): Channel;
  startSession(input: {
    mode: VoiceMode;
    spaceId: string;
    jobId?: string;
    /** `local` asks for the server's own speech models instead of Gemini Live. */
    engine?: "local";
    director?: boolean;
  }): Promise<{ sessionId: string; topic: string }>;
  stopSession(sessionId: string): Promise<void>;
  openMic: MicOpener;
  /** Offline experiments only. Speaker leakage can otherwise submit Director's own speech. */
  automaticInterruption?: boolean;
  /** Where speech plays; tests give a fake. */
  playbackFor?(mic: Mic): PlaybackContext;
}

/** Keep action targets and widgets in the full chat. Hold unfinished tags while streaming. */
function replyText(raw: string): string {
  return parseInlineTags(raw)
    .map((segment) => {
      if (segment.kind === "text")
        return segment.text.replace(/<(?:action|button|options|app|image|video)\b[^>]*(?:>[^<]*)?$/i, "");
      const tag = segment.tag;
      if (tag.tag === "button") return tag.label;
      if (tag.tag === "image") return tag.caption;
      return "";
    })
    .join("")
    .trim();
}

const INITIAL: VoiceSnapshot = {
  phase: "idle",
  state: "starting",
  partial: null,
  lines: [],
  muted: false,
  playing: false,
  recording: false,
  error: null,
  endedReason: null,
};

/**
 * One voice session as the page sees it: starts it, sends the microphone up and plays the reply, and exposes a
 * snapshot to render. It talks to the server only through `voice.start`, `voice.stop` and the stream topic.
 */
export class VoiceClient {
  private snap: VoiceSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<(level: number) => void>();
  private channel: Channel | undefined;
  private mic: Mic | undefined;
  private playback: Playback | undefined;
  private encoder: MicEncoder | undefined;
  private echoTailMs = 0;
  private guardedUntil = 0;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private sessionId: string | undefined;
  private mode: VoiceMode = "agent";
  /** Bumped by every start and stop, so a start that finishes late sees it is no longer wanted. */
  private generation = 0;
  private debug = false;
  private director = false;
  private lastSeq = 0;
  private cancelling = false;
  private onset: Float32Array[] = [];
  private onsetMs = 0;
  private lead: Float32Array[] = [];

  private clearOnset(): void {
    this.lead.length = 0;
    this.onset.length = 0;
    this.onsetMs = 0;
  }

  private activeMic = false;
  private log(
    stage: Extract<VoiceInput, { type: "voice_debug" }>["stage"],
    seq?: number,
    checksum?: number,
    reason?: Extract<VoiceInput, { type: "voice_debug" }>["reason"],
  ) {
    if (this.debug)
      this.channel?.input({ type: "voice_debug", at: Date.now(), stage, seq, checksum, reason });
  }

  constructor(private readonly deps: VoiceClientDeps) {}

  getSnapshot = (): VoiceSnapshot => this.snap;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * The microphone's loudness (RMS, about 0 to 0.5) for each block while it is open. Kept off the snapshot so a
   * waveform can redraw at the block rate without re-rendering everything that reads the snapshot.
   */
  onLevel = (listener: (level: number) => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  private set(patch: Partial<VoiceSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of [...this.listeners]) l();
  }

  async start(input: {
    mode: VoiceMode;
    spaceId: string;
    jobId?: string;
    director?: boolean;
    engine?: "local";
  }): Promise<void> {
    if (this.snap.phase === "starting" || this.snap.phase === "live") return;
    const generation = ++this.generation;
    this.debug = false;
    this.cancelling = false;
    this.director = !!input.director;
    this.lastSeq = 0;
    this.mode = input.mode;
    this.snap = { ...INITIAL, phase: "starting" };
    this.set({});
    try {
      const started = await this.deps.startSession(input);
      if (generation !== this.generation) {
        await this.deps.stopSession(started.sessionId).catch(() => undefined);
        return;
      }
      this.sessionId = started.sessionId;
      const channel = this.deps.open(started.topic as `voice:${string}`, {
        onError: (_code, message) => {
          if (generation === this.generation) {
            this.set({ error: message });
            void this.stop();
          }
        },
        onEvent: (e) => {
          if (generation === this.generation) this.onEvent(e);
        },
        onBinary: (data) => {
          if (generation === this.generation) this.onBinary(data);
        },
      });
      this.channel = channel;
      // The microphone opens here, inside the person's press, and not before.
      const mic = await this.deps.openMic(
        (block, capturedAt) => this.onBlock(block, capturedAt),
        input.director,
      );
      if (generation !== this.generation) {
        mic.stop();
        return;
      }
      this.mic = mic;
      mic.onLost?.(() => {
        if (generation === this.generation) {
          this.set({ error: "Microphone disconnected. Start voice again." });
          void this.stop();
        }
      });
      this.log("mic.open");
      this.encoder = new MicEncoder(channel.id, mic.sampleRate);
      this.playback = new Playback(
        this.deps.playbackFor?.(mic) ?? mic.context,
        (playing) => {
          this.clearOnset();
          // Speaker sound can reach the microphone after the last scheduled sample finishes.
          this.echoTailMs = playing ? 0 : 300;
          if (!playing && input.director) this.guardedUntil = mic.context.currentTime + 0.3;
          this.set({ playing });
          if (input.director) this.channel?.input({ type: "playback", playing });
          if (!playing && this.drainTimer) this.finishSession("idle");
        },
        mic.renderTap,
      );
      if (this.snap.speakerMuted) channel.input({ type: "speaker", muted: true });
      this.set({ phase: "live", recording: true });
    } catch (err) {
      if (generation !== this.generation) return;
      const message = err instanceof ApiError ? err.message : micErrorMessage(err);
      const id = this.sessionId;
      await this.teardown();
      this.set({ phase: "ended", recording: false, error: message, endedReason: "error" });
      if (id) await this.deps.stopSession(id).catch(() => undefined);
    }
  }

  directorOptions(view: import("@turnpanel/api/voice-live").VoiceView | null, enabled: boolean) {
    this.channel?.input({ type: "view", view });
    this.channel?.input({ type: "alerts", enabled });
  }

  connection(lost: boolean) {
    if (this.snap.phase !== "live" || !!this.snap.reconnecting === lost) return;
    this.clearOnset();
    this.set({ reconnecting: lost });
    this.mic?.mute?.(lost || this.snap.muted);
    if (lost) {
      this.cancelling = false;
      this.lastSeq = 0;
      this.playback?.flush();
    } else {
      this.channel?.input({ type: "mute", muted: true });
      this.channel?.input({ type: "mute", muted: this.snap.muted });
      this.channel?.input({ type: "playback", playing: false });
      if (this.director) this.channel?.input({ type: "speaker", muted: !!this.snap.speakerMuted });
    }
  }

  setSpeakerMuted(muted: boolean): void {
    if (!this.director || muted === !!this.snap.speakerMuted) return;
    this.set({ speakerMuted: muted });
    if (muted) {
      this.cancelling = true;
      this.playback?.flush();
    }
    this.channel?.input({ type: "speaker", muted });
  }

  setMuted(muted: boolean): void {
    this.clearOnset();
    this.mic?.mute?.(muted || !!this.snap.reconnecting);
    this.set({ muted });
    this.channel?.input({ type: "mute", muted });
  }

  /** Ends the session. Safe to call at any time, and twice. */
  async stop(): Promise<void> {
    if (this.snap.phase === "idle" || this.snap.phase === "ended") return;
    this.generation++;
    const id = this.sessionId;
    await this.teardown();
    this.set({ phase: "ended", recording: false, endedReason: "stopped" });
    if (id) await this.deps.stopSession(id).catch(() => undefined);
  }

  private finishSession(reason: string): void {
    void this.teardown().then(() =>
      this.set({
        phase: "ended",
        recording: false,
        endedReason: reason,
        state: "ended",
      }),
    );
  }

  private async teardown(): Promise<void> {
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.mic?.stop();
    this.mic = undefined;
    this.playback?.flush();
    this.playback = undefined;
    this.channel?.close();
    this.channel = undefined;
    this.encoder = undefined;
    this.echoTailMs = 0;
    this.guardedUntil = 0;
    this.clearOnset();
    this.sessionId = undefined;
  }

  private onBlock(block: Float32Array, capturedAt?: number): void {
    if (this.snap.muted || this.snap.reconnecting || !this.encoder || !this.channel) return;
    const rms = level(block);
    if (this.debug && !this.activeMic && rms > 0.02) this.log("mic.active");
    this.activeMic = rms > 0.02;
    if (this.levelListeners.size) {
      for (const l of this.levelListeners) l(rms);
    }
    // The playback queue is the authority. Server speech can finish well before the last sample plays.
    // Delayed worklet messages can arrive after playback has already ended.
    const guarded =
      this.playback?.playing ||
      (capturedAt === undefined ? this.echoTailMs > 0 : capturedAt < this.guardedUntil);
    const ms = (block.length / (this.mic?.sampleRate ?? 16_000)) * 1000;
    this.echoTailMs = Math.max(0, this.echoTailMs - ms);
    // Only Director has a local speech gate. Preserve the onset until sustained
    // echo-cancelled input is distinguishable from a short click.
    const automatic = this.director && this.deps.automaticInterruption && this.playback?.playing;
    if (automatic && !this.playback?.duringOutput(capturedAt)) {
      // Preserve a word crossing the prebuffer, but never let queued audio alone arm cancellation.
      if (this.onset.length) this.clearOnset();
      this.lead.push(block);
      if (this.lead.length > LEAD_BLOCKS) this.lead.shift();
    } else if (automatic) {
      this.onset.push(block);
      if (rms > 0.035) this.onsetMs += ms;
      // Nine voiced blocks in the last twelve tolerate small gaps between syllables.
      const old = this.onset.at(-ONSET_BLOCKS - 1);
      if (old && level(old) > 0.035) this.onsetMs -= ms;
      const echo = this.mic?.echo;
      // Keep a contiguous onset. Every block, including silence, ages the prebuffer lead.
      if (this.lead.length + this.onset.length > LEAD_BLOCKS + ONSET_BLOCKS) this.lead.shift();
      const limit = ONSET_BLOCKS + (echo || this.lead.length ? LEAD_BLOCKS : 0);
      if (this.onset.length > limit) this.onset.splice(0, this.onset.length - limit);
      if (this.onsetMs >= 180) {
        const blocks = echo
          ? this.onset.slice(0, -ONSET_BLOCKS).concat(echo.cleanOnset(this.onset.slice(-ONSET_BLOCKS)))
          : this.onset;
        this.log("barge.detect");
        const input = this.lead.concat(blocks);
        this.interrupt(true);
        for (const part of input)
          for (const frame of this.encoder.encode(part)) this.channel.sendBinary(frame);
        return;
      }
    } else {
      this.clearOnset();
    }
    const samples = guarded ? new Float32Array(block.length) : block;
    for (const frame of this.encoder.encode(samples)) this.channel.sendBinary(frame);
  }

  interrupt(provisional = false): void {
    if (!this.playback?.playing && this.snap.state !== "speaking") return;
    this.playback?.flush();
    this.cancelling = this.director;
    if (provisional || !this.director) {
      this.echoTailMs = 0;
      this.guardedUntil = 0;
    }
    this.clearOnset();
    this.log("cancel.send");
    this.channel?.input(provisional ? { type: "barge_in", provisional: true } : { type: "barge_in" });
  }

  private onBinary(data: Uint8Array): void {
    if (this.snap.speakerMuted || this.snap.reconnecting || !this.channel || !this.playback) return;
    const frame = speechFor(this.channel.id, data);
    if (!frame) {
      this.log("play.drop", undefined, undefined, "invalid");
      return;
    }
    if (!this.director) {
      this.playback.enqueue(frame.pcm, frame.sampleRate);
      return;
    }
    const { pcm, sampleRate, seq } = frame;
    const { checksum, reason } = inspectSpeech(pcm, sampleRate);
    if (seq <= this.lastSeq) {
      this.log("play.drop", seq, checksum, "order");
      return;
    }
    this.lastSeq = seq;
    if (this.cancelling) {
      this.log("play.drop", seq, checksum, "cancel");
      return;
    }
    if (reason || pcm.length > 1920) {
      this.log("play.drop", seq, checksum, reason ?? "format");
      return;
    }
    this.log("play.enqueue", seq, checksum);
    this.playback.enqueue(
      pcm,
      sampleRate,
      this.debug
        ? (stage) => this.log(stage, seq, checksum, stage === "play.drop" ? "cancel" : undefined)
        : undefined,
    );
  }

  private onEvent(raw: unknown): void {
    const parsed = voiceEvent.safeParse(raw);
    if (!parsed.success) return;
    const e = parsed.data;
    switch (e.type) {
      case "voice_debug":
        this.debug = true;
        if (this.mic) this.log("mic.open");
        break;
      case "director.reply": {
        if (!this.director) break;
        const replies = [...(this.snap.replies ?? [])];
        const index = replies.findIndex((r) => r.messageId === e.messageId);
        const text = replyText(e.text);
        if (text === (replies[index]?.text ?? "")) break;
        if (index !== -1) replies.splice(index, 1);
        if (text) replies.splice(index === -1 ? replies.length : index, 0, { messageId: e.messageId, text });
        this.set({ replies: replies.slice(-8) });
        break;
      }
      case "review":
        this.set({ review: e.route });
        break;
      case "state":
        this.set({ state: e.state });
        break;
      case "transcript":
        if (!e.final) {
          this.set({ partial: { role: e.role, text: e.text } });
        } else {
          this.set({ partial: null, lines: [...this.snap.lines.slice(-49), { role: e.role, text: e.text }] });
        }
        break;
      case "flush":
        this.cancelling = false;
        this.log("cancel.receive");
        if (this.snap.partial?.role === "assistant") this.set({ partial: null });
        this.playback?.flush();
        break;
      case "error":
        this.set({ error: e.message });
        break;
      case "ended":
        this.generation++;
        // Closing the microphone also closes its AudioContext. Let the last scheduled samples play first.
        if (e.reason === "idle" && this.playback?.playing) {
          this.channel?.close();
          this.channel = undefined;
          this.sessionId = undefined;
          this.drainTimer = setTimeout(() => this.finishSession("idle"), 10_000);
          return;
        }
        this.finishSession(e.reason);
        break;
    }
  }

  /** For tests and the panel: which mode this session runs in. */
  get currentMode(): VoiceMode {
    return this.mode;
  }
}
