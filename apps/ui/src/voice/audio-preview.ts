import { applyOutputDevice, inputDeviceConstraint } from "./audio-devices";
import { micErrorMessage } from "./mic";

/** Check-your-pick helpers for the audio settings: a level meter for the chosen microphone and a short tone through the chosen speaker. Both are started by a press and fully torn down on stop. */

/** Sine tone: quiet, short, and unmistakably "the app", not a system beep. */
const TONE_HZ = 660;
const TONE_SECONDS = 0.45;
const TONE_PEAK_GAIN = 0.14;

/**
 * Play a short tone through `deviceId` (empty string = system default).
 * Resolves when the tone has finished so the caller can un-disable its button.
 */
export const playTestTone = async (deviceId: string): Promise<void> => {
  if (typeof AudioContext === "undefined") {
    throw new Error("This browser can't play audio previews.");
  }
  const ctx = new AudioContext();
  try {
    await applyOutputDevice(ctx, deviceId);
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = TONE_HZ;
    const start = ctx.currentTime;
    const end = start + TONE_SECONDS;
    // Ramped in and out , a raw start/stop on a sine clicks on both ends.
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(TONE_PEAK_GAIN, start + 0.04);
    gain.gain.setValueAtTime(TONE_PEAK_GAIN, end - 0.08);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(end);
    await new Promise<void>((resolve) => {
      osc.onended = () => resolve();
    });
  } finally {
    await ctx.close().catch(() => undefined);
  }
};

/**
 * Live input level from one microphone, for the "Test mic" meter. Also the
 * path that earns device *labels*: browsers blank every label until mic
 * permission is granted, so the first successful probe is what turns
 * "Microphone 2" into its real name.
 */
export class MicLevelProbe {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private frame: number | null = null;

  /** Running while a probe is open , the caller mirrors this into button state. */
  get active(): boolean {
    return this.stream !== null;
  }

  /**
   * Open `deviceId` and report levels (0..1) until stop(). Throws with a
   * human-readable message on permission/hardware failures, same vocabulary as
   * the voice session (voice-surface.ts).
   */
  async start(deviceId: string, onLevel: (level: number) => void): Promise<void> {
    await this.stop();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("This browser can't use a microphone.");
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        // No echo cancellation / AGC here: the meter should show the raw
        // signal so a too-quiet mic reads as too quiet instead of being
        // silently boosted into looking fine.
        audio: {
          channelCount: 1,
          ...inputDeviceConstraint(deviceId),
        },
      });
    } catch (err) {
      throw new Error(micErrorMessage(err));
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(this.stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const tick = () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += (samples[i] as number) ** 2;
      // Same 6x display gain as the voice HUD waveform, so a level that looks
      // healthy here looks healthy there.
      onLevel(Math.min(1, Math.sqrt(sum / samples.length) * 6));
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  /** Close the mic and the meter. Safe to call when not running. */
  async stop(): Promise<void> {
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    if (this.ctx) {
      await this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
