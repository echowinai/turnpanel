/**
 * Decides, from microphone levels, that the person is talking over the reply. The microphone is opened with echo
 * cancellation, so the reply mostly doesn't come back through it; what is left is a low level that a short blip
 * of room noise could cross. So speech has to stay above the bar for a stretch before it counts, as in v1.
 */

export const BARGE_IN_LEVEL = 0.06;
export const BARGE_IN_HOLD_MS = 250;

export class BargeInDetector {
  private loudMs = 0;
  private fired = false;

  /** Feed each block's level and length while the reply is playing. Returns true once, when talking over is confirmed. */
  hear(blockLevel: number, blockMs: number, replyPlaying: boolean): boolean {
    if (!replyPlaying) {
      this.reset();
      return false;
    }
    if (blockLevel < BARGE_IN_LEVEL) {
      this.loudMs = 0;
      return false;
    }
    this.loudMs += blockMs;
    if (this.fired || this.loudMs < BARGE_IN_HOLD_MS) return false;
    this.fired = true;
    return true;
  }

  reset(): void {
    this.loudMs = 0;
    this.fired = false;
  }
}
