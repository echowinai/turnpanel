import {
  type Job,
  type JobEvent,
  type JobHistoryTotals,
  type JobStatus,
  jobStatus,
  withoutQuietMarker,
} from "@turnpanel/api";
import type { ApiClient } from "../api/client";
import { isLowSpecDevice } from "../design/device";
import { type SavedThread, threadDisk } from "./thread-disk";
import { TranscriptStore } from "./transcript";

/**
 * Long threads open fast (ticket #112, job-events.md section 4, "Reading a thread"): a job view loads the latest
 * page of a job's events in the light form, older pages as the person scrolls up, and keeps the threads opened
 * lately, in memory and on disk, so opening one again shows it at once and fetches only what is new.
 */

/** About two screens of turns: the first page. Events here are what `limit` counts (deltas aside). */
export const FIRST_PAGE = 150;
export const OLDER_PAGE = 300;
// Leave room for long stretches of silent Director wakes without loading an entire thread.
export const DIRECTOR_HISTORY_PAGES = 16;
/** A thread that fell further behind than this while closed is loaded again from its latest page. */
export const CATCH_UP = 300;
/** How many threads, and events across them, stay in memory. The least recently opened go first. */
export const MAX_THREADS = 12;
export const MAX_EVENTS = 40_000;

type Api = Pick<ApiClient, "callTool">;

/** Statuses a turn is under way in, or about to be. */
export const LIVE: ReadonlySet<JobStatus> = new Set<JobStatus>(["running", "starting", "queued", "waiting"]);

interface Page {
  job: Job;
  events: JobEvent[];
  more: boolean;
  from?: number | undefined;
  to?: number | undefined;
  older?: boolean | undefined;
  pinned?: JobEvent[] | undefined;
  earlier?: JobHistoryTotals | undefined;
}

const isFinal = (e: JobEvent) => e.kind === "message.assistant" || e.kind === "thinking";
const deltaKey = (e: JobEvent): string | null =>
  e.kind === "message.delta"
    ? `message.assistant:${e.data.messageId}`
    : e.kind === "thinking.delta"
      ? `thinking:${e.data.messageId}`
      : null;

/** One job's thread as the view holds it: the events from `from` on, and what it needs from before them. */
export class Thread {
  readonly store = new TranscriptStore();
  job: Job | null = null;
  /** Events before `from` the view needs now (open requests, the turn still running), as the server chose them. */
  pinned: JobEvent[] = [];
  /** Every event held, `from` on, in seq order. */
  events: JobEvent[] = [];
  from = 1;
  /** The last seq covered, deltas left out included: where the stream resumes. */
  to = 0;
  older = false;
  earlier: JobHistoryTotals | null = null;
  /** Its content is in the store (loaded, or from the cache), so the view can show it. */
  ready = false;
  /**
   * Up to date and followed by a view's stream (useJobTranscript sets it). A thread the view let go of stops
   * following its stream, so what it holds may be behind: a turn that ended meanwhile still looks running until
   * the catch-up lands.
   */
  current = false;
  private loadingOlder: Promise<void> | null = null;
  private opening: Promise<void> | null = null;
  /** Message ids whose deltas are held while no final message has arrived. */
  private streaming = new Set<string>();

  constructor(
    readonly spaceId: string,
    readonly jobId: string,
    /** Who opened it; empty until the session is known. */
    public personId = "",
  ) {}

  private get(api: Api, input: Record<string, unknown>): Promise<Page> {
    return api.callTool("jobs.get", { jobId: this.jobId, ...input } as never, {
      space: this.spaceId,
    }) as Promise<Page>;
  }

  /** Brings the thread up to date: its latest page when it holds nothing, else what arrived since it was open. */
  open(api: Api): Promise<void> {
    this.opening ??= (this.ready ? this.catchUp(api) : this.loadLatest(api)).finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async loadLatest(api: Api): Promise<void> {
    const page = await this.get(api, { latest: true, limit: FIRST_PAGE, light: true });
    this.job = page.job;
    this.events = page.events;
    this.pinned = page.pinned ?? [];
    this.from = page.from ?? 1;
    this.to = page.to ?? page.events.at(-1)?.seq ?? 0;
    this.older = page.older ?? false;
    this.earlier = page.earlier ?? null;
    this.streaming = new Set(this.events.map(deltaKey).filter((k): k is string => k !== null));
    this.rebuild();
    this.ready = true;
  }

  private async catchUp(api: Api): Promise<void> {
    const page = await this.get(api, { afterSeq: this.to, limit: CATCH_UP, light: true });
    // Too far behind to be worth joining: start again from the latest page.
    if (page.more) return this.loadLatest(api);
    this.job = page.job;
    this.append(page.events);
    this.to = Math.max(this.to, page.to ?? 0);
  }

  /** Newer events, from the stream or a catch-up. Deltas a final message superseded are let go. */
  append(events: readonly JobEvent[]): void {
    const fresh = events.filter((e) => e.seq > this.to);
    if (fresh.length === 0) return;
    let superseded: Set<string> | null = null;
    for (const e of fresh) {
      const key = deltaKey(e);
      if (key) this.streaming.add(key);
      else if (isFinal(e) && this.streaming.has(`${e.kind}:${e.data.messageId}`)) {
        superseded ??= new Set();
        superseded.add(`${e.kind}:${e.data.messageId}`);
        this.streaming.delete(`${e.kind}:${e.data.messageId}`);
      }
      this.events.push(e);
    }
    if (superseded) {
      const gone = superseded;
      this.events = this.events.filter((e) => {
        const key = deltaKey(e);
        return key === null || !gone.has(key);
      });
    }
    this.to = Math.max(this.to, fresh.at(-1)?.seq ?? 0);
    this.store.apply(fresh);
  }

  /**
   * A Director tab can follow background work for days. Keep recent complete turns in memory,
   * leaving older ones pageable. Ask for just the boundary event to get the server's exact
   * pinned requests and usage totals. Never replace newer events with a stale response.
   */
  async trimHistory(api: Api, stillFollowing: () => boolean): Promise<void> {
    if (this.events.length <= 5 * OLDER_PAGE || this.loadingOlder) return;
    let at = this.events.length - 2 * OLDER_PAGE;
    // Keep the most recent exchange if background work would otherwise evict it.
    const floor = Math.max(0, this.events.length - DIRECTOR_HISTORY_PAGES * OLDER_PAGE);
    let user = false;
    let reply = false;
    for (let i = this.events.length - 1; i >= floor && !(user && reply); i--) {
      const e = this.events[i];
      if (e?.kind === "message.user" && !user) user = true;
      else if (
        e?.kind === "message.assistant" &&
        !reply &&
        e.data.phase !== "commentary" &&
        withoutQuietMarker(e.data.text).trim()
      )
        reply = true;
      else continue;
      at = Math.min(at, i);
    }
    while (at > 0 && this.events[at]?.kind !== "turn.started") at--;
    const boundary = this.events[at];
    if (!boundary || at < OLDER_PAGE) return;
    const page = await this.get(api, { beforeSeq: boundary.seq + 1, limit: 1, light: true });
    if (
      !stillFollowing() ||
      this.loadingOlder ||
      this.events[at] !== boundary ||
      page.from !== boundary.seq ||
      !page.older ||
      !page.earlier ||
      !page.pinned
    )
      return;
    this.job = page.job;
    this.events = this.events.slice(at);
    this.from = boundary.seq;
    this.older = true;
    this.earlier = page.earlier;
    this.pinned = page.pinned;
    this.streaming = new Set(this.events.map(deltaKey).filter((k): k is string => k !== null));
    this.rebuild();
  }

  /** The page before the earliest held; resolves at once when there is none. */
  loadOlder(api: Api): Promise<void> {
    if (!this.older) return Promise.resolve();
    this.loadingOlder ??= (async () => {
      const page = await this.get(api, { beforeSeq: this.from, limit: OLDER_PAGE, light: true });
      const before = page.events.filter((e) => e.seq < this.from);
      this.events = [...before, ...this.events];
      for (const e of before) {
        const key = deltaKey(e);
        if (key) this.streaming.add(key);
      }
      this.pinned = page.pinned ?? [];
      this.from = page.from ?? 1;
      this.older = page.older ?? false;
      this.earlier = page.earlier ?? null;
      this.rebuild();
    })().finally(() => {
      this.loadingOlder = null;
    });
    return this.loadingOlder;
  }

  /** Every page, for what needs the whole thread (find, coming back scrolled up). */
  async loadAll(api: Api): Promise<void> {
    while (this.older) await this.loadOlder(api);
  }

  /** Older pages until an event matching `match` is held; false when the thread has none. */
  async loadUntil(api: Api, match: (e: JobEvent) => boolean): Promise<boolean> {
    for (;;) {
      if (this.events.some(match)) return true;
      if (!this.older) return false;
      await this.loadOlder(api);
    }
  }

  /** Loads shortened events whole (a call's full output or diff) and shows them. */
  async loadWhole(api: Api, seqs: readonly number[]): Promise<void> {
    const pages = await Promise.all(seqs.map((seq) => this.get(api, { afterSeq: seq - 1, limit: 1 })));
    const whole = new Map<number, JobEvent>();
    for (const p of pages) for (const e of p.events) whole.set(e.seq, e);
    const swap = (e: JobEvent) => whole.get(e.seq) ?? e;
    this.events = this.events.map(swap);
    this.pinned = this.pinned.map(swap);
    this.rebuild();
  }

  /** The store from what is held: pinned first, then the events in order. */
  rebuild(): void {
    this.store.reset([...this.pinned, ...this.events], this.older ? this.earlier : null);
  }

  /** What it holds shows a turn under way. */
  get looksLive(): boolean {
    const snap = this.store.getSnapshot();
    return snap.turnActive || (snap.status !== null && LIVE.has(snap.status));
  }

  get size(): number {
    return this.events.length + this.pinned.length;
  }

  /** What the disk keeps of it. */
  saved(): SavedThread | null {
    if (!this.ready || !this.job) return null;
    return {
      job: this.job,
      pinned: this.pinned,
      events: this.events,
      from: this.from,
      to: this.to,
      older: this.older,
      earlier: this.earlier,
    };
  }

  /** Takes a copy from the disk, shown at once and brought up to date by `open`. */
  restore(saved: SavedThread): void {
    if (this.ready) return;
    this.job = saved.job;
    this.pinned = saved.pinned;
    this.events = saved.events;
    this.from = saved.from;
    this.to = saved.to;
    this.older = saved.older;
    this.earlier = saved.earlier;
    this.streaming = new Set(this.events.map(deltaKey).filter((k): k is string => k !== null));
    this.rebuild();
    this.ready = true;
  }
}

/**
 * The threads opened lately, least recently used first out. Each belongs to the person who opened it: a cache never
 * shows one person's thread to another (and sign-out clears it all).
 */
export class ThreadCache {
  private readonly threads = new Map<string, Thread>();

  constructor(
    private readonly maxThreads = MAX_THREADS,
    private readonly maxEvents = MAX_EVENTS,
  ) {}

  static key(spaceId: string, jobId: string): string {
    return `${spaceId}:${jobId}`;
  }

  /** The thread held for this person, if any. */
  peek(personId: string, spaceId: string, jobId: string): Thread | undefined {
    const t = this.threads.get(ThreadCache.key(spaceId, jobId));
    // One opened before the session was known may become anyone's; a known person's is only theirs.
    return t && (t.personId === personId || t.personId === "") ? t : undefined;
  }

  /**
   * The thread for this person, made when there is none; it becomes the most recently used. A thread opened before
   * the person was known (the session still loading) becomes theirs, so the view keeps what it shows.
   */
  take(personId: string, spaceId: string, jobId: string): Thread {
    const key = ThreadCache.key(spaceId, jobId);
    let thread = this.peek(personId, spaceId, jobId);
    if (!thread) thread = new Thread(spaceId, jobId, personId);
    else if (thread.personId === "") thread.personId = personId;
    this.threads.delete(key);
    this.threads.set(key, thread);
    this.evict(key);
    return thread;
  }

  delete(spaceId: string, jobId: string): void {
    this.threads.delete(ThreadCache.key(spaceId, jobId));
  }

  clear(): void {
    this.threads.clear();
  }

  /** Lets go of the least recently used threads past the limits, never `keep`. */
  evict(keep?: string): void {
    let total = 0;
    for (const t of this.threads.values()) total += t.size;
    for (const [key, t] of this.threads) {
      if (this.threads.size <= this.maxThreads && total <= this.maxEvents) break;
      if (key === keep) continue;
      this.threads.delete(key);
      total -= t.size;
    }
  }

  get keys(): string[] {
    return [...this.threads.keys()];
  }
}

const LOW_SPEC_MAX_THREADS = 4;
const LOW_SPEC_MAX_EVENTS = 8_000;

export const threadCache = isLowSpecDevice()
  ? new ThreadCache(LOW_SPEC_MAX_THREADS, LOW_SPEC_MAX_EVENTS)
  : new ThreadCache();

/** Starting threads, so a hover and the click after it share one request. */
const prefetching = new Map<string, Promise<void>>();

/**
 * Loads the first page of a thread likely to be opened next (a hover or focus on its row), when it isn't held yet.
 * Cheap and quiet: a failure is left for the job view to report when it opens.
 */
export function prefetchThread(api: Api, personId: string, spaceId: string, jobId: string): Promise<void> {
  const key = ThreadCache.key(spaceId, jobId);
  const held = threadCache.peek(personId, spaceId, jobId);
  if (held?.ready) return Promise.resolve();
  const running = prefetching.get(key);
  if (running) return running;
  const thread = threadCache.take(personId, spaceId, jobId);
  const p = openThread(api, thread)
    .catch(() => {})
    .finally(() => prefetching.delete(key));
  prefetching.set(key, p);
  return p;
}

/**
 * Shows a copy from the disk when the thread holds nothing yet (telling `onShown`), then brings it up to date from
 * the server.
 */
export async function openThread(api: Api, thread: Thread, onShown?: () => void): Promise<void> {
  if (!thread.ready && thread.personId) {
    const saved = await threadDisk.load(thread.personId, thread.spaceId, thread.jobId);
    if (saved) {
      thread.restore(saved);
      onShown?.();
    }
  }
  await thread.open(api);
  threadCache.evict(ThreadCache.key(thread.spaceId, thread.jobId));
}

/** How long after a job settles its held thread is caught up again, while it still shows the turn under way. */
export const SETTLE_RETRY_MS: readonly number[] = [1_000, 4_000];

/**
 * Jobs whose settling is being caught up, or was and gave up: one round of tries per settling, however many list
 * events follow. A job going live again starts a new round.
 */
const settling = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();

/**
 * A job's turn ended while no view follows its thread (the person is on another job): the copy held stopped where
 * they left it, still running. It is caught up now, in memory and on disk, so coming back shows how the job ended
 * at once, without the stale turn or a wait (useJobTranscript). The space's job stream tells of the change; a thread
 * a view follows is up to date by its own stream. The status can reach the list before the turn's last events can
 * be read, so a catch-up that still shows the turn under way is tried again a few times (SETTLE_RETRY_MS), then left
 * for the job view to catch up on opening. Only this person's thread is touched, with their session. Quiet: a
 * failure is left for the job view too. A status this client doesn't know is neither live nor settled: left alone.
 */
export function refreshSettledThread(
  api: Api,
  personId: string,
  spaceId: string,
  jobId: string,
  status: string,
): void {
  const known = jobStatus.safeParse(status);
  if (!known.success || !personId) return;
  const key = ThreadCache.key(spaceId, jobId);
  if (LIVE.has(known.data)) {
    clearTimeout(settling.get(key)?.timer);
    settling.delete(key);
    return;
  }
  if (settling.has(key)) return;
  const stale = () => {
    const thread = threadCache.peek(personId, spaceId, jobId);
    return thread?.ready && !thread.current && thread.looksLive ? thread : undefined;
  };
  const round: { timer?: ReturnType<typeof setTimeout> } = {};
  settling.set(key, round);
  const attempt = (tries: number): void => {
    const thread = stale();
    if (!thread) {
      settling.delete(key);
      return;
    }
    // openThread, not thread.open: what it adds counts against the cache's limits.
    void openThread(api, thread)
      .then(() => {
        const saved = thread.personId === personId ? thread.saved() : null;
        if (saved) return threadDisk.save(personId, spaceId, jobId, saved);
      })
      .catch(() => {})
      .finally(() => {
        // Gone live again, or cleared on sign-out, meanwhile: this round is over.
        if (settling.get(key) !== round) return;
        if (!stale()) settling.delete(key);
        else if (tries < SETTLE_RETRY_MS.length)
          round.timer = setTimeout(() => attempt(tries + 1), SETTLE_RETRY_MS[tries]);
        // Out of tries: the round stays, so later list events for this job don't fetch again.
      });
  };
  attempt(0);
}

/** Forgets every thread, in memory and on disk: on sign-out. */
export function forgetThreads(): void {
  threadCache.clear();
  prefetching.clear();
  for (const round of settling.values()) clearTimeout(round.timer);
  settling.clear();
  void threadDisk.clear();
}
