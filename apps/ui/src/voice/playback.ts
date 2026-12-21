import { int16ToFloat } from "./pcm";

/** The part of an AudioContext playback uses, so tests can drive it with a fake clock. */
export interface PlaybackNode {
  start(when: number): void;
  stop(): void;
  connect(destination: unknown, output?: number, input?: number): void;
  onended: ((event: Event) => void) | null;
  buffer: unknown;
}
export interface PlaybackContext {
  readonly currentTime: number;
  getOutputTimestamp?(): { contextTime?: number };
  readonly destination: unknown;
  createBuffer(
    channels: number,
    length: number,
    sampleRate: number,
  ): { getChannelData(channel: number): Float32Array };
  createBufferSource(): PlaybackNode;
}

/** Audio is held back this long before the first sound, so a late frame doesn't leave a gap mid-sentence. */
const PREBUFFER_SECONDS = 0.12;

/**
 * Plays the speech frames the server sends, back to back with no gaps, and drops everything queued when the
 * person presses Interrupt. Frames can arrive faster than they play: each is scheduled at the end of
 * the one before.
 */
export class Playback {
  private nextTime = 0;
  private startTime = 0;
  private prebufferUntil = 0;
  private readonly active = new Map<PlaybackNode, () => void>();

  constructor(
    private readonly ctx: PlaybackContext,
    private readonly onIdleChange: (playing: boolean) => void = () => undefined,
    private readonly renderTap?: AudioWorkletNode,
  ) {}

  get playing(): boolean {
    return this.active.size > 0;
  }

  /** Queue occupancy includes the prebuffer. The output clock can lag the render clock. */
  duringOutput(capturedAt?: number): boolean {
    if (!this.playing) return false;
    // The audio clock can advance in bursts. A worklet batch cannot shorten the real prebuffer.
    if (capturedAt !== undefined && performance.now() < this.prebufferUntil) return false;
    const time = this.ctx.getOutputTimestamp?.().contextTime ?? this.ctx.currentTime;
    // Both the captured samples and the current device output must belong to this reply.
    const start = capturedAt ?? time;
    return start >= this.startTime && start < this.nextTime && time >= this.startTime && time < this.nextTime;
  }

  enqueue(
    pcm: Int16Array,
    sampleRate: number,
    report?: (stage: "play.start" | "play.end" | "play.drop") => void,
  ): void {
    if (pcm.length === 0) return;
    const buffer = this.ctx.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(int16ToFloat(pcm));
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    // Tap the same source after context resampling, including actual gaps and stops.
    if (this.renderTap) source.connect(this.renderTap, 0, 1);
    const now = this.ctx.currentTime;
    // After a pause the queue has run dry: start again slightly ahead of now.
    const when = this.nextTime > now ? this.nextTime : now + PREBUFFER_SECONDS;
    if (!this.playing || this.nextTime <= now) {
      this.startTime = when;
      this.prebufferUntil = performance.now() + PREBUFFER_SECONDS * 1000;
    }
    this.nextTime = when + pcm.length / sampleRate;
    const wasIdle = this.active.size === 0;
    const timer = report
      ? setTimeout(() => report("play.start"), Math.max(0, (when - now) * 1000))
      : undefined;
    this.active.set(source, () => {
      clearTimeout(timer);
      report?.("play.drop");
    });
    source.onended = () => {
      clearTimeout(timer);
      report?.("play.end");
      this.active.delete(source);
      if (this.active.size === 0) this.onIdleChange(false);
    };
    source.start(when);
    if (wasIdle) this.onIdleChange(true);
  }

  /** Stops what is playing and forgets what is queued. */
  flush(): void {
    const stopped = [...this.active];
    this.active.clear();
    this.nextTime = 0;
    for (const [node, drop] of stopped) {
      drop();
      node.onended = null;
      try {
        node.stop();
      } catch {
        // Already finished.
      }
    }
    if (stopped.length > 0) this.onIdleChange(false);
  }
}
