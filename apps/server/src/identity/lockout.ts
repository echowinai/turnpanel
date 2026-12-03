/**
 * Lockout that grows with every failed attempt for one email (identity.md §3). The first few
 * failures are free so a typo doesn't lock anyone out; after that each failure doubles the wait,
 * up to an hour. Kept in memory: it protects against online guessing on this node, and a restart
 * forgetting it only gives an attacker a fresh few tries, which the per-client rate limit also bounds.
 */
export class FailureTracker {
  private readonly entries = new Map<string, { failures: number; lockedUntil: number; last: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly freeAttempts = 5,
    private readonly baseSeconds = 30,
    private readonly maxSeconds = 3600,
  ) {}

  /** Seconds the caller must still wait, or 0 when an attempt is allowed. */
  waitSeconds(key: string): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    return Math.max(0, Math.ceil((entry.lockedUntil - this.now()) / 1000));
  }

  failed(key: string): number {
    const t = this.now();
    this.sweep(t);
    const entry = this.entries.get(key) ?? { failures: 0, lockedUntil: 0, last: t };
    entry.failures += 1;
    entry.last = t;
    const over = entry.failures - this.freeAttempts;
    entry.lockedUntil =
      over > 0 ? t + Math.min(this.maxSeconds, this.baseSeconds * 2 ** (over - 1)) * 1000 : 0;
    this.entries.set(key, entry);
    return this.waitSeconds(key);
  }

  succeeded(key: string): void {
    this.entries.delete(key);
  }

  /** Forgets entries that haven't failed for a day, so the map can't grow without bound. */
  private sweep(t: number): void {
    if (this.entries.size < 1000) return;
    for (const [key, entry] of this.entries) {
      if (t - entry.last > 24 * 3600 * 1000) this.entries.delete(key);
    }
  }
}

/** A plain sliding-window counter, used to limit emailed codes per email address. */
export class WindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a hit and says whether it is within the limit. */
  allow(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((h) => t - h < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) if (v.every((h) => t - h >= this.windowMs)) this.hits.delete(k);
    }
    return true;
  }
}
