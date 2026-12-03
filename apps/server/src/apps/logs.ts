import type { appTools } from "@turnpanel/api";

type AppLogEntry = appTools.AppLogEntry;

export const APP_LOG_CAPACITY = 200;
const MESSAGE_MAX = 500;

export interface NewAppLog {
  level: "warn" | "error";
  source: AppLogEntry["source"];
  message: string;
  personId: string | null;
  view: string | null;
}

/**
 * What running apps printed as warnings or errors, for the agent that has to find out why an app is broken
 * (apps.md section 4). A bounded ring per space and app, in memory: a restart clears it, and it never holds
 * what an app stores, only what the app itself printed or the host reported about its calls.
 */
export class AppLogs {
  private readonly rings = new Map<string, AppLogEntry[]>();

  constructor(
    private readonly clock: () => Date = () => new Date(),
    private readonly capacity = APP_LOG_CAPACITY,
  ) {}

  add(spaceId: string, appId: string, entry: NewAppLog): void {
    const key = `${spaceId}/${appId}`;
    let ring = this.rings.get(key);
    if (!ring) {
      ring = [];
      this.rings.set(key, ring);
    }
    const message =
      entry.message.length > MESSAGE_MAX ? `${entry.message.slice(0, MESSAGE_MAX)}...` : entry.message;
    const last = ring[ring.length - 1];
    if (
      last &&
      last.message === message &&
      last.level === entry.level &&
      last.source === entry.source &&
      last.personId === entry.personId &&
      last.view === entry.view
    ) {
      last.count += 1;
      last.at = this.clock().toISOString();
      return;
    }
    ring.push({
      at: this.clock().toISOString(),
      level: entry.level,
      source: entry.source,
      message,
      count: 1,
      personId: entry.personId,
      view: entry.view,
    });
    if (ring.length > this.capacity) ring.splice(0, ring.length - this.capacity);
  }

  list(
    spaceId: string,
    appId: string,
    filter: { since?: string | undefined; level: "warn" | "error"; limit: number },
  ): { entries: AppLogEntry[]; total: number } {
    const all = this.rings.get(`${spaceId}/${appId}`) ?? [];
    const since = filter.since ? Date.parse(filter.since) : Number.NaN;
    const matching = all.filter(
      (e) =>
        (filter.level === "warn" || e.level === "error") && (Number.isNaN(since) || Date.parse(e.at) > since),
    );
    return { entries: matching.slice(-filter.limit).map((e) => ({ ...e })), total: matching.length };
  }

  clear(spaceId: string, appId: string): void {
    this.rings.delete(`${spaceId}/${appId}`);
  }
}
