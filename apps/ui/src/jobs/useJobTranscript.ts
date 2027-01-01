import { type Job, type JobEvent, type JobStatus, jobEvent, lightenJobEvent } from "@turnpanel/api";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { useApi, useStreamTopic } from "../api/hooks";
import { isLowSpecDevice } from "../design/device";
import { LIVE, openThread, type Thread, threadCache } from "./thread-cache";
import { threadDisk } from "./thread-disk";
import type { Snapshot, TranscriptStore } from "./transcript";

/** What the job view can ask of the history it doesn't hold yet. */
export interface ThreadHistory {
  /** There are older events than those held. */
  older: boolean;
  /** First sequence in the loaded page range, excluding pinned events. */
  from?: number;
  /** An older page is on its way. */
  loadingOlder: boolean;
  loadOlder(): Promise<void>;
  loadAll(): Promise<void>;
  /** Older pages until an event matches; false when none does. */
  loadUntil(match: (e: JobEvent) => boolean): Promise<boolean>;
  /** Loads shortened events whole. */
  loadWhole(seqs: readonly number[]): Promise<void>;
}

export interface JobTranscript {
  store: TranscriptStore;
  snapshot: Snapshot;
  /** The job record as `jobs.get` returned it; status, title and model on the snapshot are newer. */
  job: Job | null;
  loading: boolean;
  error: Error | null;
  history: ThreadHistory;
  trimHistory(stillFollowing: () => boolean): Promise<void>;
}

const FLUSH_MS = 40;
const LOW_SPEC_FLUSH_MS = 64;
// A busy tool can publish output and progress much faster than a person can read them.
// Group those bursts without slowing down batches that start with streamed prose.
const TOOL_FLUSH_MS = 100;
const BACKGROUND_FLUSH_MS = 1000;

/**
 * Validates a streamed job event. Hot-path token deltas (`message.delta` and `thinking.delta`, 95%+ of
 * streamed events) bypass the 30-branch Zod discriminated union with an exact structural check; every
 * other kind falls back to `jobEvent.safeParse`.
 */
export function parseJobStreamEvent(raw: unknown): JobEvent | null {
  if (raw !== null && typeof raw === "object") {
    const e = raw as Record<string, unknown>;
    const kind = e.kind;
    if (
      (kind === "message.delta" || kind === "thinking.delta") &&
      typeof e.id === "string" &&
      typeof e.jobId === "string" &&
      typeof e.spaceId === "string" &&
      typeof e.seq === "number" &&
      Number.isInteger(e.seq) &&
      e.seq > 0 &&
      typeof e.at === "string" &&
      (e.turnId === undefined || typeof e.turnId === "string") &&
      (e.trimmed === undefined || e.trimmed === true) &&
      e.data !== null &&
      typeof e.data === "object"
    ) {
      const d = e.data as Record<string, unknown>;
      if (typeof d.messageId === "string" && typeof d.text === "string") {
        const out: JobEvent = {
          id: e.id,
          jobId: e.jobId,
          spaceId: e.spaceId,
          seq: e.seq,
          at: e.at,
          kind,
          data: { messageId: d.messageId, text: d.text },
        };
        if (e.turnId !== undefined) out.turnId = e.turnId;
        if (e.trimmed === true) out.trimmed = true;
        return out;
      }
      return null;
    }
  }
  const parsed = jobEvent.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Loads a job's thread: from the cache of threads opened lately when it is there (shown at once, then brought up to
 * date), else its latest page (thread-cache.ts). Then follows `job:<id>` from the last event it covers, so the
 * stream resumes after `afterSeq` and a reconnect continues from the last event seen (api.md §4). Streamed events
 * are applied in small batches: a burst of deltas costs one pass.
 *
 * `listed` is the job's status as the job list has it, kept live by the space stream. A thread left mid-turn stops
 * following its stream, so when the list says the job has settled since, the copy held would show a turn still
 * running (its heartbeat, a spinning call, a half-streamed reply) until the catch-up lands. The space's job stream
 * usually catches it up as the job settles (refreshSettledThread), so it opens already finished; coming back before
 * that has landed, the stale copy isn't shown: the view loads until the thread is up to date.
 */
export function useJobTranscript(
  spaceId: string,
  jobId: string,
  personId = "",
  listed?: JobStatus,
): JobTranscript {
  const api = useApi();
  // The page is keyed by job, so one thread serves this view for its whole life.
  const thread = useMemo<Thread>(
    () => threadCache.take(personId, spaceId, jobId),
    [personId, spaceId, jobId],
  );
  // What the view shows is the thread's own state, read at render; this redraws when it changes.
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const [afterSeq, setAfterSeq] = useState<{ thread: Thread; seq: number } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const pending = useRef<JobEvent[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        // A copy from the disk is shown before the server answers.
        await openThread(api, thread, () => {
          if (live) changed();
        });
        // Caught up after the view left: nothing follows it now, so it may fall behind again.
        if (!live) {
          thread.current = false;
          return;
        }
        thread.current = true;
        changed();
        setAfterSeq({ thread, seq: thread.to });
        if (personId) {
          const saved = thread.saved();
          if (saved) void threadDisk.save(personId, spaceId, jobId, saved);
        }
      } catch (e) {
        if (!live) return;
        threadCache.delete(spaceId, jobId);
        if (personId) void threadDisk.forget(personId, spaceId, jobId);
        setError(e instanceof Error ? e : new Error("The job couldn't be loaded."));
      }
    })();
    return () => {
      live = false;
      // The stream lets go of it with the view: from here what it holds may fall behind.
      thread.current = false;
      // Kept as it was left, for coming back.
      const saved = personId ? thread.saved() : null;
      if (saved) void threadDisk.save(personId, spaceId, jobId, saved);
    };
  }, [api, thread, personId, spaceId, jobId]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const batch = pending.current;
    pending.current = [];
    thread.append(batch);
  }, [thread]);

  // Keep background work batched even with an active audio session. Catch up immediately on return.
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden && pending.current.length) flush();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(timer.current);
      timer.current = undefined;
      pending.current = [];
    };
  }, [flush]);

  // The stream follows the thread on show, from the last event it covers.
  const resume = afterSeq?.thread === thread ? afterSeq.seq : null;
  const flushMs = isLowSpecDevice() ? LOW_SPEC_FLUSH_MS : FLUSH_MS;
  useStreamTopic(resume === null ? null : `job:${jobId}`, resume ?? undefined, (raw) => {
    const parsed = parseJobStreamEvent(raw);
    if (!parsed) return;
    // Match light history before buffering. The full event stays loadable by seq.
    pending.current.push(lightenJobEvent(parsed));
    if (timer.current) return;
    const delay = parsed.kind.startsWith("tool.") ? TOOL_FLUSH_MS : flushMs;
    timer.current = setTimeout(flush, document.hidden ? BACKGROUND_FLUSH_MS : delay);
  });

  const track = useCallback(
    async <T>(work: () => Promise<T>): Promise<T> => {
      setLoadingOlder(true);
      try {
        return await work();
      } finally {
        setLoadingOlder(false);
        changed();
      }
    },
    [thread],
  );
  const { older, from } = thread;
  // The actions stay the same functions while the thread does, so effects can depend on them.
  const actions = useMemo(
    () => ({
      loadOlder: () => track(() => thread.loadOlder(api)),
      loadAll: () => track(() => thread.loadAll(api)),
      loadUntil: (match: (e: JobEvent) => boolean) => track(() => thread.loadUntil(api, match)),
      loadWhole: (seqs: readonly number[]) => thread.loadWhole(api, seqs),
    }),
    [track, thread, api],
  );
  const history = useMemo<ThreadHistory>(
    () => ({ older, from, loadingOlder, ...actions }),
    [older, from, loadingOlder, actions],
  );

  const trimHistory = useCallback(
    (stillFollowing: () => boolean) => thread.trimHistory(api, stillFollowing),
    [api, thread],
  );
  const snapshot = useSyncExternalStore(thread.store.subscribe, thread.store.getSnapshot);
  // Read from the snapshot rendered, so the view redraws as the catch-up lands.
  const looksLive = snapshot.turnActive || (snapshot.status !== null && LIVE.has(snapshot.status));
  const outdated = thread.ready && !thread.current && looksLive && listed !== undefined && !LIVE.has(listed);
  return {
    store: thread.store,
    snapshot,
    job: thread.job,
    loading: (!thread.ready || outdated) && error === null,
    error,
    history,
    trimHistory,
  };
}

/** One message's streamed text; only the component that calls this re-renders as it grows. */
export function useStreamedText(store: TranscriptStore, id: string): string {
  return useSyncExternalStore(
    (listener) => store.subscribeText(id, listener),
    () => store.getText(id),
  );
}
