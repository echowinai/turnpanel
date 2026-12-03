import { harnessTools } from "@turnpanel/api";

type Window = harnessTools.HarnessUsageWindow;
type Sample = { at: number; used: number };

/** Recent account allowance deltas, never token estimates. A reset or account change starts a new history. */
export class UsageBurn {
  private readonly samples = new Map<string, Sample[]>();

  read(accountKey: string, windows: Window[], at: number, now: number): Window[] {
    // Bound memory even when accounts rotate or a server runs for months.
    for (const [key, samples] of this.samples)
      if ((samples.at(-1)?.at ?? 0) < now - 15 * 60_000) this.samples.delete(key);
    return windows.map((window) => {
      const remainingPercent = window.usedPercent === null ? null : 100 - window.usedPercent;
      const empty = { ...window, remainingPercent, burnPercentPerMinute: null, minutesToLimit: null };
      if (window.usedPercent === null || !window.resetsAt || Date.parse(window.resetsAt) <= now) return empty;
      const key = JSON.stringify([accountKey, window.id, window.resetsAt]);
      let samples = (this.samples.get(key) ?? []).filter((sample) => sample.at >= at - 10 * 60_000);
      const last = samples.at(-1);
      // Ignore cached, out-of-order and stale readings. A falling counter restarts the measurement.
      if (last && at < last.at) return empty;
      if (last && window.usedPercent < last.used) samples = [];
      if (!last || at > last.at) samples.push({ at, used: window.usedPercent });
      this.samples.set(key, samples.slice(-100));
      const first = samples[0];
      if (
        !first ||
        samples.length < 3 ||
        at - first.at < 120_000 ||
        now - at > harnessTools.USAGE_BURN_FRESH_MS ||
        at > now
      )
        return empty;
      // Least-squares fit: a single spike or noisy readings must not sound a confident alarm.
      const points = samples.map((sample) => ({ x: (sample.at - first.at) / 60_000, y: sample.used }));
      const meanX = points.reduce((sum, p) => sum + p.x, 0) / points.length;
      const meanY = points.reduce((sum, p) => sum + p.y, 0) / points.length;
      const xx = points.reduce((sum, p) => sum + (p.x - meanX) ** 2, 0);
      const yy = points.reduce((sum, p) => sum + (p.y - meanY) ** 2, 0);
      const xy = points.reduce((sum, p) => sum + (p.x - meanX) * (p.y - meanY), 0);
      const confidence = xx > 0 && yy > 0 ? xy ** 2 / (xx * yy) : 0;
      if (confidence < 0.9) return empty;
      const burn = Math.max(0, xy / xx);
      const minutes = burn > 0 && remainingPercent !== null ? remainingPercent / burn : null;
      // A limit that resets first will not be exhausted at this rate.
      const minutesToLimit =
        minutes !== null && now + minutes * 60_000 < Date.parse(window.resetsAt) ? minutes : null;
      return { ...window, remainingPercent, burnPercentPerMinute: burn, minutesToLimit };
    });
  }
}
