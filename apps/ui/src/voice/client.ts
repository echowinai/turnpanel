import { ApiError } from "@turnpanel/api";
import type { VoiceMode, VoiceState } from "@turnpanel/api/voice-live";
import { voiceEvent } from "@turnpanel/api/voice-live";
import type { Channel } from "../api/stream";
import { MicEncoder, speechFor } from "./frames";
import type { Mic, MicOpener } from "./mic";
import { micErrorMessage } from "./mic";
import { level } from "./pcm";
import { Playback, type PlaybackContext } from "./playback";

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
}

export interface ChannelHandlers {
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
  }): Promise<{ sessionId: string; topic: string }>;
  stopSession(sessionId: string): Promise<void>;
  openMic: MicOpener;
  /** Where speech plays; tests give a fake. */
  playbackFor?(mic: Mic): PlaybackContext;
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
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private sessionId: string | undefined;
  private mode: VoiceMode = "agent";
  /** Bumped by every start and stop, so a start that finishes late sees it is no longer wanted. */
  private generation = 0;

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

  async start(input: { mode: VoiceMode; spaceId: string; jobId?: string }): Promise<void> {
    if (this.snap.phase === "starting" || this.snap.phase === "live") return;
    const generation = ++this.generation;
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
        onEvent: (e) => this.onEvent(e),
        onBinary: (data) => this.onBinary(data),
      });
      this.channel = channel;
      // The microphone opens here, inside the person's press, and not before.
      const mic = await this.deps.openMic((block) => this.onBlock(block));
      if (generation !== this.generation) {
        mic.stop();
        return;
      }
      this.mic = mic;
      this.encoder = new MicEncoder(channel.id, mic.sampleRate);
      this.playback = new Playback(this.deps.playbackFor?.(mic) ?? mic.context, (playing) => {
        // Speaker sound can reach the microphone after the last scheduled sample finishes.
        this.echoTailMs = playing ? 0 : 300;
        this.set({ playing });
        if (!playing && this.drainTimer) this.finishSession("idle");
      });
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

  setMuted(muted: boolean): void {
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
    this.sessionId = undefined;
  }

  private onBlock(block: Float32Array): void {
    if (this.snap.muted || !this.encoder || !this.channel) return;
    if (this.levelListeners.size) {
      const rms = level(block);
      for (const l of this.levelListeners) l(rms);
    }
    // The playback queue is the authority. Server speech can finish well before the last sample plays.
    const guarded = this.playback?.playing || this.echoTailMs > 0;
    const ms = (block.length / (this.mic?.sampleRate ?? 16_000)) * 1000;
    this.echoTailMs = Math.max(0, this.echoTailMs - ms);
    const samples = guarded ? new Float32Array(block.length) : block;
    for (const frame of this.encoder.encode(samples)) this.channel.sendBinary(frame);
  }

  interrupt(): void {
    if (!this.playback?.playing) return;
    this.playback.flush();
    this.channel?.input({ type: "barge_in" });
  }

  private onBinary(data: Uint8Array): void {
    if (!this.channel || !this.playback) return;
    const frame = speechFor(this.channel.id, data);
    if (frame) this.playback.enqueue(frame.pcm, frame.sampleRate);
  }

  private onEvent(raw: unknown): void {
    const parsed = voiceEvent.safeParse(raw);
    if (!parsed.success) return;
    const e = parsed.data;
    switch (e.type) {
      case "state":
        this.set({ state: e.state });
        break;
      case "transcript":
        if (!e.final) {
          this.set({ partial: { role: e.role, text: e.text } });
        } else {
          this.set({ partial: null, lines: [...this.snap.lines, { role: e.role, text: e.text }] });
        }
        break;
      case "flush":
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
