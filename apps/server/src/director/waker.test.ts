import type { Job, SystemNote } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import type { NotificationCandidate } from "../notifications/service.js";
import type { DirectorSettings } from "./store.js";
import { DirectorWaker, GATHER_MS, MIN_GAP_MS } from "./waker.js";

const PERSON = "usr_avery";
const DSPACE = "spc_director";
const DJOB = "job_director";
const WORK = "spc_work";

function settings(over: Partial<DirectorSettings> = {}): DirectorSettings {
  return {
    personId: PERSON,
    spaceId: DSPACE,
    jobId: DJOB,
    enabled: true,
    pausedReason: null,
    harness: "pi",
    model: null,
    modelOptions: {},
    permissionMode: null,
    budgetUsdMonth: null,
    heartbeatMinutes: 60,
    answerAfterMinutes: 10,
    budgetWarnedPeriod: null,
    setUpAt: "2026-12-01T00:00:00.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function job(id: string, over: Partial<Job> = {}): Job {
  return {
    id,
    spaceId: WORK,
    title: `Job ${id}`,
    ownerId: PERSON,
    status: "running",
    harness: "pi",
    ...over,
  } as Job;
}

function setup(opts: { settings?: DirectorSettings | undefined; jobs?: Job[]; live?: boolean } = {}) {
  const held = { value: false };
  let now = Date.parse("2026-12-11T10:00:00.000Z");
  let observer: ((c: NotificationCandidate) => void) | undefined;
  let tap: ((topic: string, raw: unknown) => void) | undefined;
  const state = { settings: "settings" in opts ? opts.settings : settings(), live: opts.live ?? false };
  const jobs = new Map((opts.jobs ?? []).map((j) => [j.id, j]));
  const delivered: { spaceId: string; jobId: string; note: SystemNote }[] = [];
  const waker = new DirectorWaker({
    hub: {
      tap: (fn) => {
        tap = fn as typeof tap;
        return () => {};
      },
    },
    notifications: {
      observe: (fn) => {
        observer = fn;
        return () => {};
      },
    },
    director: {
      active: (personId) =>
        personId === PERSON && state.settings?.enabled && !state.settings.pausedReason
          ? state.settings
          : undefined,
      enabledPeople: () => (state.settings?.enabled ? [PERSON] : []),
    },
    job: (_spaceId, id) => jobs.get(id),
    deliver: (spaceId, jobId, note) => delivered.push({ spaceId, jobId, note }),
    liveWork: () => state.live,
    personMessageWaiting: () => held.value,
    spaceName: (id) => (id === WORK ? "Website" : undefined),
    clock: () => now,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  waker.start();
  return {
    waker,
    delivered,
    state,
    held,
    advance(ms: number) {
      now += ms;
      waker.tick();
    },
    notify(c: Partial<NotificationCandidate> = {}) {
      observer?.({
        personId: PERSON,
        kind: "automation.failed",
        group: "automation_failed",
        priority: "important",
        spaceId: WORK,
        title: "An automation failed",
        source: { kind: "automation", id: "aut_1" },
        ...c,
      });
    },
    status(id: string, status: Job["status"]) {
      tap?.(`space:${WORK}:jobs`, { type: "job.updated", job: { id, status, title: `Job ${id}` } });
    },
  };
}

describe("DirectorWaker", () => {
  it("gathers notifications for 30 seconds and sends them as one note", () => {
    const t = setup();
    t.notify();
    t.notify({ title: "A job failed", kind: "job.failed", source: { kind: "job", id: "job_other" } });
    t.advance(GATHER_MS - 1000);
    expect(t.delivered).toHaveLength(0);
    t.advance(1000);
    expect(t.delivered).toHaveLength(1);
    const { note, jobId, spaceId } = t.delivered[0] as (typeof t.delivered)[number];
    expect({ jobId, spaceId }).toEqual({ jobId: DJOB, spaceId: DSPACE });
    expect(note.kind).toBe("director.events");
    expect(note.summary).toBe("2 updates for Director");
    expect(note.agentText).toContain("An automation failed in Website (spc_work)");
  });

  it("sends at most one note a minute", () => {
    const t = setup();
    t.notify();
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    t.notify();
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    t.advance(MIN_GAP_MS - GATHER_MS);
    expect(t.delivered).toHaveLength(2);
  });

  it("leaves out Director's own kinds, its own space and job, and jobs it started", () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const child = job("job_child", { parentJobId: "job_started" });
    const t = setup({ jobs: [started, child] });
    t.notify({ kind: "director.budget" });
    t.notify({ spaceId: DSPACE, kind: "job.question" });
    t.notify({ kind: "job.failed", source: { kind: "job", id: "job_child" } });
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(0);
    expect(t.waker.waiting(PERSON)).toBe(0);
  });

  it("reports what happens to jobs it started, once per status", () => {
    const started = job("job_started", { origin: { kind: "director", directorJobId: DJOB } });
    const mine = job("job_mine");
    const t = setup({ jobs: [started, mine] });
    t.status("job_started", "running");
    t.status("job_started", "waiting");
    t.status("job_started", "waiting");
    t.status("job_mine", "failed");
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(1);
    const text = t.delivered[0]?.note.agentText ?? "";
    expect(text).toContain('"Job job_started" is waiting for an answer');
    expect(text.match(/job_started" is waiting/g)).toHaveLength(1);
    expect(text).not.toContain("job_mine");
  });

  it("delivers nothing while Director is paused, and drops what gathered", () => {
    const t = setup();
    t.notify();
    t.state.settings = settings({ pausedReason: "budget" });
    t.advance(GATHER_MS);
    expect(t.delivered).toHaveLength(0);
    t.state.settings = settings();
    t.advance(MIN_GAP_MS);
    expect(t.delivered).toHaveLength(0);
  });

  it("holds the note while the person's own message waits, folding in what arrives", () => {
    const t = setup();
    t.notify();
    t.held.value = true;
    t.advance(GATHER_MS);
    t.notify({ title: "A service stopped" });
    t.advance(MIN_GAP_MS);
    expect(t.delivered).toHaveLength(0);
    t.held.value = false;
    t.advance(5_000);
    expect(t.delivered).toHaveLength(1);
    expect(t.delivered[0]?.note.summary).toBe("2 updates for Director");
  });

  it("ignores people without an active Director", () => {
    const t = setup({ settings: undefined });
    t.notify();
    t.advance(GATHER_MS);
    expect(t.waker.waiting(PERSON)).toBe(0);
    expect(t.delivered).toHaveLength(0);
  });

  it("sends a heartbeat only while work it started is still going", () => {
    const t = setup({ settings: settings({ heartbeatMinutes: 15 }) });
    t.advance(5_000);
    t.advance(15 * 60_000);
    expect(t.delivered).toHaveLength(0);
    t.state.live = true;
    t.advance(15 * 60_000);
    expect(t.delivered.map((d) => d.note.kind)).toEqual(["director.heartbeat"]);
  });

  it("sends no heartbeat when it is off", () => {
    const t = setup({ settings: settings({ heartbeatMinutes: null }), live: true });
    t.advance(5_000);
    t.advance(24 * 60 * 60_000);
    expect(t.delivered).toHaveLength(0);
  });
});
