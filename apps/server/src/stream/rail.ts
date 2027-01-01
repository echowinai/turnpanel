import type { JobEvent, RailMarker, Topic } from "@turnpanel/api";
import type { Hub } from "./hub.js";

/** What the rail needs to know; the composition root answers from the directory and the space databases. */
export interface RailSources {
  /** Spaces that show on a rail. */
  spaces(): string[];
  /** The people who can see a space: its members and the workspace's admins. */
  people(spaceId: string): string[];
  /** Approvals, questions and elicitations this person may answer in the space (jobs.md §4). */
  attention(spaceId: string, personId: string): number;
  /** Whether any job in the space is working now. */
  running(spaceId: string): boolean;
  /** Set when the space can't run: its node is offline, or its VM is down. */
  offline(spaceId: string): { since?: string } | undefined;
}

const IDLE = { attention: 0, running: false, offline: false } as const;

/**
 * The markers on the rail (screens.md §1): for each person and space, whether something waits for them,
 * work is running, or the space is offline. It watches the hub for what can change them and publishes a
 * marker on `workspace:rail` only when one actually changed; the stream delivers each person only their own.
 */
export class RailMarkers {
  private readonly last = new Map<string, string>();
  private detach: (() => void) | undefined;

  constructor(
    private readonly hub: Hub,
    private readonly sources: RailSources,
  ) {}

  start(): void {
    this.detach = this.hub.tap((topic: Topic, event: unknown) => {
      const space = /^space:([^:]+):(jobs|runtime)$/.exec(topic)?.[1];
      if (space) return this.refresh(space);
      if (topic.startsWith("job:")) {
        const e = event as Partial<JobEvent> | null;
        const kind = e?.kind;
        if (
          e?.spaceId &&
          (kind === "approval.requested" ||
            kind === "approval.resolved" ||
            kind === "question.asked" ||
            kind === "question.answered" ||
            kind === "elicitation.requested" ||
            kind === "elicitation.resolved")
        ) {
          this.refresh(e.spaceId);
        }
      }
    });
  }

  stop(): void {
    this.detach?.();
    this.detach = undefined;
  }

  private marker(spaceId: string, personId: string): RailMarker {
    const off = this.sources.offline(spaceId);
    return {
      spaceId,
      attention: this.sources.attention(spaceId, personId),
      running: this.sources.running(spaceId),
      offline: off !== undefined,
      ...(off?.since ? { offlineSince: off.since } : {}),
    };
  }

  /** The markers that differ from an idle space, for a person who just subscribed. */
  snapshot(personId: string): RailMarker[] {
    const out: RailMarker[] = [];
    for (const spaceId of this.sources.spaces()) {
      if (!this.sources.people(spaceId).includes(personId)) continue;
      const m = this.marker(spaceId, personId);
      if (m.attention !== IDLE.attention || m.running !== IDLE.running || m.offline !== IDLE.offline) {
        // Remember a busy snapshot even if the job started before this server.
        const key = `${personId}:${spaceId}`;
        if (!this.last.has(key)) this.last.set(key, JSON.stringify(m));
        out.push(m);
      }
    }
    return out;
  }

  /** Recomputes one space for everyone who sees it and publishes what changed. */
  refresh(spaceId: string): void {
    for (const personId of this.sources.people(spaceId)) {
      const m = this.marker(spaceId, personId);
      const key = `${personId}:${spaceId}`;
      const json = JSON.stringify(m);
      const before = this.last.get(key) ?? JSON.stringify({ spaceId, ...IDLE });
      if (json === before) continue;
      this.last.set(key, json);
      this.hub.publish("workspace:rail", { personId, ...m });
    }
  }
}
