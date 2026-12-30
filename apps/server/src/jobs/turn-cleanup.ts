import { ApiError, type JobCleanupItem } from "@turnpanel/api";
import type { JobTab } from "../browser/service.js";
import type { JobTerminal } from "../terminal/service.js";

/** How long a terminal has to be quiet before the end of a turn may stop it, and how long a turn end settles. */
export const CLEANUP_IDLE_MS = 60_000;
export const CLEANUP_QUIET_MS = 5_000;

export interface TurnCleanupDeps {
  /** The job still exists, isn't archived and has no turn running. */
  settled(spaceId: string, jobId: string): boolean;
  terminals(spaceId: string, jobId: string): JobTerminal[];
  stopTerminal(
    spaceId: string,
    jobId: string,
    terminalId: string,
    reason: "idle-after-turn" | "person",
  ): Promise<boolean>;
  tabs?(spaceId: string, jobId: string): JobTab[];
  closeTabs?(spaceId: string, jobId: string, tabIds: readonly string[]): Promise<string[]>;
  /** The job was archived or deleted: close every tab it opened (its terminals are stopped by the terminal service). */
  closeAllTabs?(spaceId: string, jobId: string): Promise<unknown>;
  /** Whether a process of the job listens on a port (the guest attributes ports to a job, not to one terminal). */
  listens(spaceId: string, jobId: string): Promise<boolean>;
  /** Shows the prompt on the job, replacing an open one; answers its request id. */
  ask(spaceId: string, jobId: string, items: JobCleanupItem[]): string;
  /** The open prompt, if any, is no longer the question: closed without a decision. */
  withdraw(spaceId: string, jobId: string): void;
  /** The open prompt's items, while request `requestId` is the job's open one. */
  asked(spaceId: string, jobId: string, requestId: string): JobCleanupItem[] | undefined;
  /** Records the person's answer on the request. */
  answered(spaceId: string, jobId: string, closedAny: boolean, personId: string): Promise<void>;
  timing?: { idleMs?: number; quietMs?: number };
}

/**
 * What a job left open when a turn ended (terminal.md and browser.md, "When the job is done"). Each turn end waits a
 * short quiet period, so a quick follow-up doesn't flash a prompt, then stops the job's terminals that are clearly
 * idle and asks the person once about everything else it left open: the prompt is replaced at the next turn end, not
 * stacked, and withdrawn when a turn starts. Terminals and tabs a person controls, or a handoff waits on, are never
 * closed or asked about; "Keep open" makes an item stick for the job. The agent closing its own work, as its
 * guidance asks, stays the main path; this is the safety net.
 */
export class TurnCleanup {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Bumped by every turn start and end, so an evaluation that outlived its turn end does nothing. */
  private readonly generation = new Map<string, number>();
  private readonly kept = new Map<string, Set<string>>();
  private readonly idleMs: number;
  private readonly quietMs: number;

  constructor(private readonly d: TurnCleanupDeps) {
    this.idleMs = d.timing?.idleMs ?? CLEANUP_IDLE_MS;
    this.quietMs = d.timing?.quietMs ?? CLEANUP_QUIET_MS;
  }

  private key(spaceId: string, jobId: string): string {
    return `${spaceId}\u0000${jobId}`;
  }

  private bump(spaceId: string, jobId: string): number {
    const key = this.key(spaceId, jobId);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    const next = (this.generation.get(key) ?? 0) + 1;
    this.generation.set(key, next);
    return next;
  }

  private schedule(spaceId: string, jobId: string, gen: number, ms: number, last: boolean): void {
    const key = this.key(spaceId, jobId);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.evaluate(spaceId, jobId, gen, last).catch(() => {});
    }, ms);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  /** A turn of the job ended, however it ended. */
  turnEnded(spaceId: string, jobId: string): void {
    const gen = this.bump(spaceId, jobId);
    this.schedule(spaceId, jobId, gen, this.quietMs, false);
  }

  /** A turn started: a pending check is cancelled and an open prompt withdrawn (the next turn end asks again). */
  turnStarted(spaceId: string, jobId: string): void {
    this.bump(spaceId, jobId);
    this.d.withdraw(spaceId, jobId);
  }

  /** The job was archived or deleted: its tabs close and it is forgotten, kept items included. */
  jobGone(spaceId: string, jobId: string): void {
    this.bump(spaceId, jobId);
    const key = this.key(spaceId, jobId);
    this.generation.delete(key);
    this.kept.delete(key);
    this.d.withdraw(spaceId, jobId);
    void this.d.closeAllTabs?.(spaceId, jobId).catch(() => {});
  }

  /**
   * Follows the hub: a job's `turn.ended` and `turn.started` on `job:<id>`, and its archiving or deletion (the
   * `job.archived` event, or `job.updated` with `archivedAt` and `job.deleted` on `space:<id>:jobs`).
   */
  tap(topic: string, raw: unknown): void {
    // After the publish that called this has reached every subscriber: withdrawing a prompt records an event, which
    // must not reach a client ahead of the turn event that caused it.
    queueMicrotask(() => this.follow(topic, raw));
  }

  private follow(topic: string, raw: unknown): void {
    const e = raw as {
      kind?: string;
      jobId?: string;
      spaceId?: string;
      type?: string;
      job?: { id: string; archivedAt?: string | null };
    };
    if (topic.startsWith("job:") && e.spaceId && e.jobId) {
      if (e.kind === "turn.ended") this.turnEnded(e.spaceId, e.jobId);
      else if (e.kind === "turn.started") this.turnStarted(e.spaceId, e.jobId);
      else if (e.kind === "job.archived") this.jobGone(e.spaceId, e.jobId);
      return;
    }
    const spaceId = /^space:([^:]+):jobs$/.exec(topic)?.[1];
    if (!spaceId) return;
    if (e.type === "job.updated" && e.job?.archivedAt) this.jobGone(spaceId, e.job.id);
    if (e.type === "job.deleted" && e.jobId) this.jobGone(spaceId, e.jobId);
  }

  private current(spaceId: string, jobId: string, gen: number): boolean {
    return this.generation.get(this.key(spaceId, jobId)) === gen && this.d.settled(spaceId, jobId);
  }

  private async evaluate(spaceId: string, jobId: string, gen: number, last: boolean): Promise<void> {
    if (!this.current(spaceId, jobId, gen)) return;
    const kept = this.kept.get(this.key(spaceId, jobId)) ?? new Set<string>();
    const terminals = this.d
      .terminals(spaceId, jobId)
      .filter((t) => !t.personHas && !kept.has(`terminal:${t.terminalId}`));
    const tabs = (this.d.tabs?.(spaceId, jobId) ?? []).filter(
      (t) => !t.personHas && !kept.has(`tab:${t.tabId}`),
    );
    const listens = terminals.length > 0 && (await this.d.listens(spaceId, jobId).catch(() => true));
    if (!this.current(spaceId, jobId, gen)) return;

    const ask: JobCleanupItem[] = [];
    const idle: JobTerminal[] = [];
    let wait = 0;
    for (const t of terminals) {
      const item = { id: `terminal:${t.terminalId}`, kind: "terminal" as const, title: t.title };
      if (t.waiting) ask.push({ ...item, why: "waiting" });
      else if (listens) ask.push({ ...item, why: "port" });
      else if (t.watched) ask.push({ ...item, why: "watched" });
      else if (t.quietMs >= this.idleMs) idle.push(t);
      else if (last) ask.push({ ...item, why: "busy" });
      else wait = Math.max(wait, this.idleMs - t.quietMs);
    }
    if (wait > 0) {
      // Something may only just have finished: look again once it has been quiet long enough.
      this.schedule(spaceId, jobId, gen, wait, true);
      return;
    }
    for (const t of idle) await this.d.stopTerminal(spaceId, jobId, t.terminalId, "idle-after-turn");
    for (const t of tabs)
      ask.push({
        id: `tab:${t.tabId}`,
        kind: "tab",
        title: t.title || t.url,
        why: t.watched ? "watched" : "open",
      });
    if (!this.current(spaceId, jobId, gen)) return;
    if (ask.length) this.d.ask(spaceId, jobId, ask.slice(0, 64));
    else this.d.withdraw(spaceId, jobId);
  }

  /**
   * The person's answer (`requests.cleanup`): the items in `close` are stopped or closed, every other item in the
   * prompt is kept and not asked about again in this job.
   */
  async decide(
    spaceId: string,
    jobId: string,
    requestId: string,
    close: readonly string[],
    personId: string,
  ): Promise<{ closed: string[]; kept: string[] }> {
    const items = this.d.asked(spaceId, jobId, requestId);
    if (!items)
      throw new ApiError(
        "not_found",
        "That prompt isn't open any more. The job may have closed things itself.",
      );
    const unknown = close.filter((id) => !items.some((i) => i.id === id));
    if (unknown.length) throw new ApiError("invalid_input", `Not in this prompt: ${unknown.join(", ")}.`);
    const key = this.key(spaceId, jobId);
    const kept = this.kept.get(key) ?? new Set<string>();
    this.kept.set(key, kept);
    const closed: string[] = [];
    const keptNow: string[] = [];
    const tabIds: string[] = [];
    for (const item of items) {
      if (!close.includes(item.id)) {
        kept.add(item.id);
        keptNow.push(item.id);
        continue;
      }
      const id = item.id.slice(item.id.indexOf(":") + 1);
      if (item.kind === "tab") tabIds.push(id);
      else if (await this.d.stopTerminal(spaceId, jobId, id, "person")) closed.push(item.id);
    }
    if (tabIds.length)
      for (const id of (await this.d.closeTabs?.(spaceId, jobId, tabIds)) ?? []) closed.push(`tab:${id}`);
    await this.d.answered(spaceId, jobId, close.length > 0, personId);
    return { closed, kept: keptNow };
  }

  stopAll(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
