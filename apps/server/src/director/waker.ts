import { type Job, type JobStatus, newId, type SystemNote } from "@turnpanel/api";
import type { NotificationCandidate } from "../notifications/service.js";
import type { Hub } from "../stream/hub.js";
import { startedByDirector } from "./answers.js";
import type { DirectorSettings } from "./store.js";

/** Gathering: events wait this long after the first before they go (director.md section 6). */
export const GATHER_MS = 30_000;
/** At most one note a minute. */
export const MIN_GAP_MS = 60_000;
/** How often the waker looks at its queues and heartbeats. */
export const TICK_MS = 5_000;
const MAX_EVENTS = 40;

/** Statuses of a job Director started that it hears about, in words. */
const STATUS_WORDS: Partial<Record<JobStatus, string>> = {
  idle: "finished its turn",
  completed: "completed",
  failed: "failed",
  stopped: "was stopped",
  interrupted: "was interrupted",
  waiting: "is waiting for an answer",
  paused_usage_limit: "paused at a usage limit",
};

export interface WakerDeps {
  hub: Pick<Hub, "tap">;
  notifications: { observe(fn: (c: NotificationCandidate) => void): () => void };
  director: {
    /** The settings of a Director that may be woken now, else undefined. */
    active(personId: string): DirectorSettings | undefined;
    enabledPeople(): string[];
  };
  /** A job on this node, or undefined. */
  job(spaceId: string, jobId: string): Job | undefined;
  /** Whether the person's own message waits in the Director job: notes hold until it has gone. */
  personMessageWaiting?(spaceId: string, jobId: string): boolean;
  /** Hands the Director job a system note (JobService.deliverNote). */
  deliver(spaceId: string, jobId: string, note: SystemNote): void;
  /** Whether something the person's Director started is running or waiting on this node. */
  liveWork(personId: string): boolean;
  spaceName?(spaceId: string): string | undefined;
  clock?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

interface Pending {
  line: string;
  at: number;
}

interface Queue {
  events: Pending[];
  /** When the gathered events may go. */
  dueAt: number;
  folded: number;
}

/**
 * Wakes each person's Director when something concerns them (director.md section 6): their notifications, taken before
 * their own rules, and what happens to the jobs their Director started. Events gather for 30 seconds and go as one
 * system note, at most one a minute, only while the Director is on and unpaused. A heartbeat note checks in while
 * work it started is still going.
 */
export class DirectorWaker {
  private readonly queues = new Map<string, Queue>();
  private readonly lastSent = new Map<string, number>();
  private readonly lastHeartbeat = new Map<string, number>();
  private readonly statuses = new Map<string, JobStatus>();
  private readonly detach: (() => void)[] = [];
  private timer: unknown;
  private readonly now: () => number;

  constructor(private readonly d: WakerDeps) {
    this.now = d.clock ?? Date.now;
  }

  start(): void {
    this.detach.push(this.d.notifications.observe((c) => this.onNotification(c)));
    this.detach.push(this.d.hub.tap((topic, raw) => this.onHub(topic, raw)));
    const every = this.d.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms).unref());
    this.timer = every(() => this.tick(), TICK_MS);
  }

  stop(): void {
    for (const off of this.detach.splice(0)) off();
    if (this.timer !== undefined)
      (this.d.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  /** Events waiting for one person, for tests and diagnostics. */
  waiting(personId: string): number {
    return this.queues.get(personId)?.events.length ?? 0;
  }

  /**
   * A notification for a person (feed A). Left out: Director's own kinds; anything about the Director's own job or
   * space (its approvals and questions are for the person, its own `notify.send` messages are what it said); and
   * anything about a job the Director started, which feed B reports, so nothing arrives twice.
   */
  private onNotification(c: NotificationCandidate): void {
    if (c.kind.startsWith("director.")) return;
    const s = this.d.director.active(c.personId);
    if (!s) return;
    if (c.spaceId && c.spaceId === s.spaceId) return;
    if (c.source.kind === "job" && c.source.id) {
      if (c.source.id === s.jobId) return;
      const job = c.spaceId ? this.d.job(c.spaceId, c.source.id) : undefined;
      if (job && job.ownerId === c.personId && startedByDirector(job, (id) => this.d.job(job.spaceId, id)))
        return;
    }
    const where = c.spaceId ? ` in ${this.spaceLabel(c.spaceId)}` : "";
    const parts = [`${c.title}${where}`];
    if (c.body) parts.push(c.body);
    if (c.request) parts.push(`request ${c.request.requestId} in job ${c.request.jobId}`);
    if (c.link) parts.push(`link ${c.link.route}`);
    this.add(c.personId, `[${c.priority}] ${parts.join(". ")}`);
  }

  /** What happens to jobs Director started (feed B), from the space job summaries. */
  private onHub(topic: string, raw: unknown): void {
    const m = /^space:([^:]+):jobs$/.exec(topic);
    const spaceId = m?.[1];
    if (!spaceId) return;
    const update = raw as { type?: string; job?: { id: string; status: JobStatus; title?: string | null } };
    if (update?.type !== "job.updated" || !update.job) return;
    const { id, status } = update.job;
    const before = this.statuses.get(id);
    this.statuses.set(id, status);
    if (before === status) return;
    const words = STATUS_WORDS[status];
    if (!words) return;
    const job = this.d.job(spaceId, id);
    if (!job || job.origin?.kind === "harness_subagent") return;
    if (!startedByDirector(job, (pid) => this.d.job(spaceId, pid))) return;
    if (!this.d.director.active(job.ownerId)) return;
    const title = job.title ?? update.job.title ?? "A job";
    this.add(
      job.ownerId,
      `Your job "${title}" ${words} (job ${job.id} in ${this.spaceLabel(spaceId)}, link /spaces/${spaceId}/jobs/${job.id}).`,
    );
  }

  private add(personId: string, line: string): void {
    const now = this.now();
    const queue = this.queues.get(personId);
    if (queue) {
      if (queue.events.length >= MAX_EVENTS) queue.folded += 1;
      else queue.events.push({ line, at: now });
      return;
    }
    const last = this.lastSent.get(personId);
    const dueAt = Math.max(now + GATHER_MS, last === undefined ? 0 : last + MIN_GAP_MS);
    this.queues.set(personId, { events: [{ line, at: now }], dueAt, folded: 0 });
  }

  /** Sends what is due and the heartbeats. Public so tests can drive it. */
  tick(): void {
    const now = this.now();
    for (const [personId, queue] of this.queues) {
      if (now < queue.dueAt) continue;
      const s = this.d.director.active(personId);
      // Off, paused or over budget: nothing wakes it, and what happened meanwhile isn't kept for later.
      if (!s?.spaceId || !s.jobId) {
        this.queues.delete(personId);
        continue;
      }
      // The person's own message goes first; the note follows, with whatever arrives meanwhile.
      if (this.d.personMessageWaiting?.(s.spaceId, s.jobId)) continue;
      this.queues.delete(personId);
      this.lastSent.set(personId, now);
      this.d.deliver(s.spaceId, s.jobId, eventsNote(queue));
    }
    for (const personId of this.d.director.enabledPeople()) this.heartbeat(personId, now);
  }

  private heartbeat(personId: string, now: number): void {
    const s = this.d.director.active(personId);
    if (!s?.spaceId || !s.jobId || s.heartbeatMinutes === null) {
      this.lastHeartbeat.delete(personId);
      return;
    }
    const since = this.lastHeartbeat.get(personId);
    if (since === undefined) {
      this.lastHeartbeat.set(personId, now);
      return;
    }
    if (now - since < s.heartbeatMinutes * 60_000) return;
    this.lastHeartbeat.set(personId, now);
    // An idle heartbeat costs nothing: it goes only while work the Director started is still going.
    if (!this.d.liveWork(personId)) return;
    if (this.d.personMessageWaiting?.(s.spaceId, s.jobId)) return;
    this.d.deliver(s.spaceId, s.jobId, heartbeatNote());
  }

  private spaceLabel(spaceId: string): string {
    const name = this.d.spaceName?.(spaceId);
    return name ? `${name} (${spaceId})` : spaceId;
  }
}

function eventsNote(queue: Queue): SystemNote {
  const n = queue.events.length + queue.folded;
  const lines = queue.events.map((e) => `- ${new Date(e.at).toISOString()} ${e.line}`);
  if (queue.folded)
    lines.push(`- and ${queue.folded} more. Read notifications.list and jobs.recent for the rest.`);
  return {
    noteId: newId("message"),
    kind: "director.events",
    summary: n === 1 ? "1 update for Director" : `${n} updates for Director`,
    agentText: `Things that happened for your person since you last heard. Decide what needs doing: act on work you started, and tell your person about the rest in a short reply only when it matters to them.\n\n${lines.join("\n")}`,
  };
}

function heartbeatNote(): SystemNote {
  return {
    noteId: newId("message"),
    kind: "director.heartbeat",
    summary: "Director checked in",
    agentText:
      "Heartbeat. Check on the work you started (jobs.get on each), carry on anything stuck, and tell your person only what they need to know. Spaces on other computers in the organization don't wake you yet: read jobs.recent and notifications.list for them.",
  };
}
