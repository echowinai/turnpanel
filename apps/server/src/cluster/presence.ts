/**
 * Who is reachable. A link that stays down for 30 seconds marks the other node offline, and when it
 * comes back it is online again (cluster.md section 4). The rail's offline markers and the
 * `node.offline` and `node.online` audit events come from here.
 */
export interface PresenceOptions {
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  offlineAfterMs?: number;
  onOffline?: (nodeId: string, sinceIso: string) => void;
  onOnline?: (nodeId: string) => void;
}

export class NodePresence {
  private readonly downSince = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();
  private readonly offlineNodes = new Set<string>();
  private readonly now: () => number;
  private readonly setT: (fn: () => void, ms: number) => unknown;
  private readonly clearT: (h: unknown) => void;
  private readonly after: number;
  private stopped = false;

  constructor(private readonly opts: PresenceOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.setT =
      opts.setTimeout ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.clearT = opts.clearTimeout ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.after = opts.offlineAfterMs ?? 30_000;
  }

  /** Starts the clock for a node we expect to hear from, such as every peer at start. */
  expect(nodeId: string): void {
    if (!this.downSince.has(nodeId) && !this.offlineNodes.has(nodeId)) this.down(nodeId);
  }

  up(nodeId: string): void {
    const timer = this.timers.get(nodeId);
    if (timer) this.clearT(timer);
    this.timers.delete(nodeId);
    this.downSince.delete(nodeId);
    if (this.offlineNodes.delete(nodeId)) this.opts.onOnline?.(nodeId);
  }

  down(nodeId: string): void {
    if (this.stopped || this.downSince.has(nodeId)) return;
    const since = this.now();
    this.downSince.set(nodeId, since);
    this.timers.set(
      nodeId,
      this.setT(() => {
        this.timers.delete(nodeId);
        if (!this.downSince.has(nodeId)) return;
        this.offlineNodes.add(nodeId);
        this.opts.onOffline?.(nodeId, new Date(since).toISOString());
      }, this.after),
    );
  }

  start(): void {
    this.stopped = false;
  }

  /** Stops every clock, for a node that is shutting down; later changes are ignored. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) this.clearT(timer);
    this.timers.clear();
  }

  /** Stops tracking a node that was removed. */
  forget(nodeId: string): void {
    const timer = this.timers.get(nodeId);
    if (timer) this.clearT(timer);
    this.timers.delete(nodeId);
    this.downSince.delete(nodeId);
    this.offlineNodes.delete(nodeId);
  }

  isOffline(nodeId: string): boolean {
    return this.offlineNodes.has(nodeId);
  }

  /** The nodes that have been unreachable for more than 30 seconds, and since when. */
  offline(): { nodeId: string; since: string }[] {
    return [...this.offlineNodes].map((nodeId) => ({
      nodeId,
      since: new Date(this.downSince.get(nodeId) ?? this.now()).toISOString(),
    }));
  }

  since(nodeId: string): string | undefined {
    const t = this.downSince.get(nodeId);
    return t === undefined ? undefined : new Date(t).toISOString();
  }
}
