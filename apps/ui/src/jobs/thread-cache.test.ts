import type { JobEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { makeJob } from "../testing/fixtures";
import {
  prefetchThread,
  refreshSettledThread,
  SETTLE_RETRY_MS,
  Thread,
  ThreadCache,
  threadCache,
} from "./thread-cache";

const at = "2026-11-01T09:00:00.000Z";
const base = { jobId: "job_1", spaceId: "spc_1", at };

/** A turn's events from `seq`: the person's message and the reply. */
function turn(n: number, seq: number): JobEvent[] {
  return [
    {
      ...base,
      id: `evt_${seq}`,
      seq,
      turnId: `t${n}`,
      kind: "turn.started",
      data: { by: { type: "person", id: "usr_sam" }, messageId: `u${n}` },
    },
    {
      ...base,
      id: `evt_${seq + 1}`,
      seq: seq + 1,
      turnId: `t${n}`,
      kind: "message.user",
      data: { messageId: `u${n}`, text: `Question ${n}`, attachments: [] },
    },
    {
      ...base,
      id: `evt_${seq + 2}`,
      seq: seq + 2,
      turnId: `t${n}`,
      kind: "message.assistant",
      data: { messageId: `m${n}`, text: `Answer ${n}` },
    },
    {
      ...base,
      id: `evt_${seq + 3}`,
      seq: seq + 3,
      turnId: `t${n}`,
      kind: "turn.ended",
      data: { outcome: "done" },
    },
  ] as JobEvent[];
}

/** A server holding `turns` turns that pages like `jobs.get` does, counting what it was asked. */
function server(turns: number) {
  let events = Array.from({ length: turns }, (_, i) => turn(i + 1, i * 4 + 1)).flat();
  const calls: Record<string, unknown>[] = [];
  const page = (input: Record<string, unknown>) => {
    calls.push(input);
    const last = events.at(-1)?.seq ?? 0;
    const job = makeJob({ id: "job_1", title: "Long", spaceId: "spc_1", lastSeq: last });
    const limit = input.limit as number;
    if (input.latest || input.beforeSeq !== undefined) {
      const end = input.latest ? last + 1 : (input.beforeSeq as number);
      const from = Math.max(1, end - limit);
      const totals = { workedMs: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null };
      return {
        job,
        events: events.filter((e) => e.seq >= from && e.seq < end),
        more: end <= last,
        from,
        to: end - 1,
        older: from > 1,
        pinned: [],
        earlier: { turns: Math.floor((from - 1) / 4), ...totals },
      };
    }
    const after = input.afterSeq as number;
    const got = events.filter((e) => e.seq > after).slice(0, limit);
    return {
      job,
      events: got,
      more: events.some((e) => e.seq > after + limit),
      to: got.at(-1)?.seq ?? after,
    };
  };
  return {
    api: {
      callTool: async (_name: string, input: unknown) => page(input as Record<string, unknown>),
    } as never,
    calls,
    add(n: number) {
      const seq = (events.at(-1)?.seq ?? 0) + 1;
      const more = turn(n, seq);
      events = [...events, ...more];
      return more;
    },
  };
}

const userTexts = (thread: Thread) =>
  thread.store
    .getSnapshot()
    .items.filter((i) => i.type === "user")
    .map((i) => (i as { text: string }).text);

describe("a thread loaded a page at a time", () => {
  it("releases old turns while following live work and can page them back without losing new arrivals", async () => {
    const s = server(1);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    for (let n = 2; n <= 400; n++) thread.append(s.add(n));
    const before = thread.to;
    const trimming = thread.trimHistory(s.api, () => true);
    thread.append(s.add(401));
    await trimming;
    expect(thread.older).toBe(true);
    expect(thread.size).toBe(604);
    expect(thread.to).toBe(before + 4);
    expect(thread.events[0]?.kind).toBe("turn.started");
    expect(thread.store.getSnapshot().earlier?.turns).toBe(250);
    expect(userTexts(thread).at(-1)).toBe("Question 401");
    await thread.loadAll(s.api);
    expect(userTexts(thread)).toEqual(Array.from({ length: 401 }, (_, i) => `Question ${i + 1}`));
  });

  it("keeps the last conversation through a long stretch of quiet Director wakes", async () => {
    const s = server(1);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    for (let n = 2; n <= 500; n++) {
      const events = s.add(n);
      for (const e of events) if (e.kind === "message.assistant" && n > 100) e.data.text = "[quiet]";
      thread.append(events.filter((e) => n <= 100 || e.kind !== "message.user"));
    }
    await thread.trimHistory(s.api, () => true);
    expect(thread.from).toBe(397);
    expect(userTexts(thread)).toEqual(["Question 100"]);
    expect(thread.store.getText("a:m100")).toBe("Answer 100");
  });

  it("keeps the history if the person scrolls away while the boundary is being read", async () => {
    const s = server(1);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    for (let n = 2; n <= 400; n++) thread.append(s.add(n));
    let following = true;
    const trimming = thread.trimHistory(s.api, () => following);
    following = false;
    await trimming;
    expect(thread.size).toBe(1600);
    expect(thread.older).toBe(false);
  });

  it("opens on its latest page, then pages back with the cursor each page gives", async () => {
    const s = server(100);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    expect(s.calls[0]).toMatchObject({ latest: true, light: true });
    expect(thread.older).toBe(true);
    expect(thread.to).toBe(400);
    const first = thread.from;
    expect(first).toBeGreaterThan(1);
    // The turns before the page are counted, not held.
    expect(thread.store.getSnapshot().earlier?.turns).toBe(Math.floor((first - 1) / 4));

    await thread.loadOlder(s.api);
    expect(s.calls[1]).toMatchObject({ beforeSeq: first, light: true });
    expect(thread.from).toBeLessThan(first);
    await thread.loadAll(s.api);
    expect(thread.older).toBe(false);
    expect(thread.store.getSnapshot().earlier).toBeNull();
    expect(userTexts(thread)).toHaveLength(100);
    expect(userTexts(thread)[0]).toBe("Question 1");
    // Every event once, in order.
    const seqs = thread.events.map((e) => e.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
  });

  it("loads older pages until it holds an old event a link points at", async () => {
    const s = server(100);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    const hit = (e: JobEvent) => e.kind === "message.user" && e.data.messageId === "u3";
    expect(thread.events.some(hit)).toBe(false);
    expect(await thread.loadUntil(s.api, hit)).toBe(true);
    expect(userTexts(thread)).toContain("Question 3");
    expect(await thread.loadUntil(s.api, (e) => e.id === "evt_missing")).toBe(false);
  });

  it("takes live events after what it covers, once each", async () => {
    const s = server(3);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    const more = s.add(4);
    thread.append(more);
    thread.append(more);
    expect(userTexts(thread)).toEqual(["Question 1", "Question 2", "Question 3", "Question 4"]);
    expect(thread.to).toBe(16);
  });
});

describe("the cache of threads opened lately", () => {
  it("shows a thread opened before at once, then fetches only what is new since its last event", async () => {
    const s = server(3);
    const first = threadCache.take("usr_sam", "spc_1", "job_1");
    await first.open(s.api);
    s.add(4);
    // Opened again: the same thread, its content already there.
    const again = threadCache.take("usr_sam", "spc_1", "job_1");
    expect(again).toBe(first);
    expect(again.ready).toBe(true);
    expect(userTexts(again)).toHaveLength(3);
    s.calls.length = 0;
    await again.open(s.api);
    expect(s.calls).toEqual([{ jobId: "job_1", afterSeq: 12, limit: 300, light: true }]);
    expect(userTexts(again)).toHaveLength(4);
  });

  it("starts again from the latest page when the thread fell too far behind while closed", async () => {
    const s = server(2);
    const thread = new Thread("spc_1", "job_1");
    await thread.open(s.api);
    for (let n = 3; n <= 100; n++) s.add(n);
    s.calls.length = 0;
    await thread.open(s.api);
    expect(s.calls.map((c) => Object.keys(c).includes("latest"))).toEqual([false, true]);
    expect(userTexts(thread).at(-1)).toBe("Question 100");
    expect(thread.older).toBe(true);
  });

  it("lets the least recently opened threads go past its limits, never the one in use", () => {
    const cache = new ThreadCache(2, 1000);
    cache.take("usr_sam", "spc_1", "job_a");
    cache.take("usr_sam", "spc_1", "job_b");
    cache.take("usr_sam", "spc_1", "job_a");
    cache.take("usr_sam", "spc_1", "job_c");
    expect(cache.keys).toEqual(["spc_1:job_a", "spc_1:job_c"]);
  });

  it("is per person, so a cache never shows one person's thread to another", () => {
    const cache = new ThreadCache();
    const sams = cache.take("usr_sam", "spc_1", "job_1");
    expect(cache.peek("usr_priya", "spc_1", "job_1")).toBeUndefined();
    expect(cache.take("usr_priya", "spc_1", "job_1")).not.toBe(sams);
    // One opened before the session was known becomes the person's, keeping what it shows.
    const early = cache.take("", "spc_1", "job_2");
    expect(cache.take("usr_sam", "spc_1", "job_2")).toBe(early);
    expect(early.personId).toBe("usr_sam");
  });

  it("prefetches a thread once, and the view opening it uses what arrived", async () => {
    const s = server(3);
    await Promise.all([
      prefetchThread(s.api, "usr_sam", "spc_1", "job_1"),
      prefetchThread(s.api, "usr_sam", "spc_1", "job_1"),
    ]);
    expect(s.calls).toHaveLength(1);
    await prefetchThread(s.api, "usr_sam", "spc_1", "job_1");
    expect(s.calls).toHaveLength(1);
    expect(threadCache.peek("usr_sam", "spc_1", "job_1")?.ready).toBe(true);
  });
});

describe("a job that settles while its thread is held", () => {
  const ev = (seq: number, kind: string, data: unknown): JobEvent =>
    ({ ...base, jobId: "job_r", id: `evt_r${seq}`, seq, turnId: "t1", kind, data }) as JobEvent;
  const mid = [
    ev(1, "turn.started", { by: { type: "person", id: "usr_sam" }, messageId: "u1" }),
    ev(2, "message.user", { messageId: "u1", text: "Sort the photos", attachments: [] }),
    ev(3, "tool.started", { callId: "c1", name: "ls", title: "List photos", category: "read", input: {} }),
  ];
  const rest = [
    ev(4, "tool.ended", { callId: "c1", status: "ok" }),
    ev(5, "message.assistant", { messageId: "a1", text: "Sorted into 4 albums." }),
    ev(6, "turn.ended", { outcome: "done" }),
  ];
  const job = makeJob({ id: "job_r", title: "Photos", spaceId: "spc_1" });
  /** A server whose catch-ups hold back the turn's end for the first `late` of them, as when it isn't read yet. */
  function api(late = 0) {
    const calls: Record<string, unknown>[] = [];
    return {
      calls,
      callTool: (async (_: string, input: Record<string, unknown>) => {
        calls.push(input);
        if (input.afterSeq === undefined) return { job, events: [...mid], more: false, to: 3 };
        const ready = calls.filter((c) => c.afterSeq !== undefined).length > late;
        const events = ready ? rest.filter((e) => e.seq > (input.afterSeq as number)) : [];
        return { job, events, more: false, to: ready ? 6 : (input.afterSeq as number) };
      }) as never,
    };
  }
  async function held(personId = "usr_sam") {
    threadCache.delete("spc_1", "job_r");
    const thread = threadCache.take(personId, "spc_1", "job_r");
    await thread.open(api());
    thread.current = false;
    return thread;
  }

  it("catches up a thread left mid-turn, so it opens finished", async () => {
    const thread = await held();
    expect(thread.looksLive).toBe(true);
    const server = api();
    refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "idle");
    await vi.waitFor(() => expect(thread.looksLive).toBe(false));
    expect(server.calls).toEqual([expect.objectContaining({ afterSeq: 3 })]);
    expect(thread.store.getSnapshot().items.some((i) => i.type === "assistant")).toBe(true);
  });

  it("leaves alone a thread a view follows, a job still running, one not held, and a status it doesn't know", async () => {
    const thread = await held();
    const server = api();
    refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "running");
    refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "compacting");
    thread.current = true;
    refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "idle");
    refreshSettledThread(server, "usr_sam", "spc_1", "job_other", "idle");
    await Promise.resolve();
    expect(server.calls).toEqual([]);
    expect(thread.looksLive).toBe(true);
  });

  it("never touches another person's thread", async () => {
    const thread = await held("usr_alex");
    const server = api();
    refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "idle");
    await Promise.resolve();
    expect(server.calls).toEqual([]);
    expect(thread.looksLive).toBe(true);
  });

  it("tries again when the turn's end wasn't there yet, then stops, however many list events follow", async () => {
    vi.useFakeTimers();
    try {
      const thread = await held();
      const server = api(SETTLE_RETRY_MS.length + 1);
      refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "idle");
      for (const ms of SETTLE_RETRY_MS) {
        refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "idle");
        await vi.advanceTimersByTimeAsync(ms);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "failed");
      await vi.advanceTimersByTimeAsync(0);
      expect(server.calls).toHaveLength(SETTLE_RETRY_MS.length + 1);
      expect(thread.looksLive).toBe(true);

      // Live again, then settled: a new round, which this time finds the end.
      const later = api();
      refreshSettledThread(later, "usr_sam", "spc_1", "job_r", "running");
      refreshSettledThread(later, "usr_sam", "spc_1", "job_r", "idle");
      await vi.advanceTimersByTimeAsync(0);
      expect(later.calls).toHaveLength(1);
      expect(thread.looksLive).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("catches up once the turn's end can be read", async () => {
    vi.useFakeTimers();
    try {
      const thread = await held();
      const server = api(1);
      refreshSettledThread(server, "usr_sam", "spc_1", "job_r", "idle");
      await vi.advanceTimersByTimeAsync(0);
      expect(thread.looksLive).toBe(true);
      await vi.advanceTimersByTimeAsync(SETTLE_RETRY_MS[0] ?? 0);
      expect(thread.looksLive).toBe(false);
      expect(server.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
