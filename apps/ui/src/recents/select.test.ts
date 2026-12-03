import { describe, expect, it } from "vitest";
import { makeJob } from "../testing/fixtures";
import {
  activeSpaces,
  completionHappened,
  countAppRows,
  filterAssignedTo,
  filterBySpace,
  filterOutApps,
  holdSeen,
  isAppWork,
  normalizePins,
  type RecentSignals,
  rowName,
  rowsFor,
  selectRecent,
  setPinned,
  shadowJob,
  signalsFor,
  statusStamps,
} from "./select";

const none: RecentSignals = { needsYou: new Set(), busy: new Set(), unread: new Set() };
const at = (m: number) => new Date(Date.UTC(2026, 9, 20, 12, 0) - m * 60000).toISOString();
const job = (
  id: string,
  minutes: number,
  extra: Parameters<typeof makeJob>[0] extends infer T ? Partial<T> : never = {},
) => makeJob({ id, title: `Job ${id}`, updatedAt: at(minutes), ...extra });

describe("which jobs the recent card shows", () => {
  it("lists what needs you, then what runs, then what finished unread, each by recency, then the quiet tail", () => {
    const jobs = [job("a", 5), job("b", 4), job("c", 3), job("d", 2), job("e", 1)];
    const rows = selectRecent(jobs, {
      ...none,
      needsYou: new Set(["d"]),
      busy: new Set(["b"]),
      unread: new Set(["c"]),
    });
    expect(rows.map((r) => [r.job.id, r.state])).toEqual([
      ["d", "needs-you"],
      ["b", "running"],
      ["c", "unread"],
      ["e", null],
      ["a", null],
    ]);
  });

  it("shows every live job however many, and caps only the quiet tail", () => {
    const jobs = Array.from({ length: 6 }, (_, i) => job(`j${i}`, i));
    const rows = selectRecent(jobs, { ...none, busy: new Set(jobs.slice(0, 4).map((j) => j.id)) }, 3);
    expect(rows).toHaveLength(4);
    expect(selectRecent(jobs, none, 3)).toHaveLength(3);
  });

  it("leaves out archived jobs and jobs an automation started, and they do not use up the cap", () => {
    const jobs = [
      job("auto", 1, { createdBy: { type: "automation", id: "aut_1" } }),
      job("old", 2, { archivedAt: at(1) }),
      job("x", 3),
      job("y", 4),
    ];
    expect(selectRecent(jobs, none, 2).map((r) => r.job.id)).toEqual(["x", "y"]);
  });

  it("puts pinned rows first in pin order, whatever their state, and outside the cap", () => {
    const jobs = [job("a", 1), job("b", 2), job("c", 3), job("d", 4)];
    const rows = selectRecent(jobs, { ...none, busy: new Set(["a"]) }, 1, ["d", "c"]);
    expect(rows.map((r) => [r.job.id, r.pinned])).toEqual([
      ["d", true],
      ["c", true],
      ["a", false],
    ]);
  });

  it("derives the signals: waiting needs you, running and starting are busy, a settled job is unread only after the last look", () => {
    const jobs = [
      job("w", 1, { status: "waiting" }),
      job("r", 1, { status: "running" }),
      job("s", 1, { status: "starting" }),
      job("done", 1, { status: "idle" }),
      job("read", 1, { status: "idle" }),
      job("bad", 1, { status: "failed" }),
    ];
    const signals = signalsFor(jobs, (id) => (id === "read" ? at(0) : at(60)));
    expect([...signals.needsYou]).toEqual(["w"]);
    expect([...signals.busy]).toEqual(["r", "s"]);
    expect([...signals.unread].sort()).toEqual(["bad", "done"]);
  });

  it("keeps a job that waits on someone else live, but never as needing you", () => {
    const jobs = [job("mine", 1, { status: "waiting" }), job("theirs", 2, { status: "waiting" })];
    const signals = signalsFor(
      jobs,
      () => at(0),
      undefined,
      (j) => j.id === "theirs",
    );
    expect([...signals.needsYou]).toEqual(["mine"]);
    expect([...signals.busy]).toEqual(["theirs"]);
  });
});

describe("opening a job never moves it", () => {
  it("keeps a read job where it stood while unread, without the Done mark, on both faces", () => {
    const jobs = [job("a", 1), job("b", 2), job("c", 3)];
    const rows = selectRecent(jobs, { ...none, unread: new Set(["c"]) });
    expect(rows.map((r) => r.job.id)).toEqual(["c", "a", "b"]);
    const held = holdSeen(new Set(), new Set(["c"]), new Set());
    const after = selectRecent(jobs, { ...none, seen: held });
    expect(after.map((r) => [r.job.id, r.state, r.seen])).toEqual([
      ["c", null, true],
      ["a", null, undefined],
      ["b", null, undefined],
    ]);
    expect(rowsFor(after, "live").map((r) => r.job.id)).toEqual(["c"]);
  });

  it("returns the same set when nothing left the unread set, and lets go when a job finishes a turn", () => {
    const held = new Set<string>();
    expect(holdSeen(held, new Set(["a"]), new Set(["a"]))).toBe(held);
    const before = statusStamps([job("a", 1, { status: "running" }), job("b", 1, { status: "idle" })]);
    expect(
      completionHappened(before, [job("a", 0, { status: "idle" }), job("b", 1, { status: "idle" })]),
    ).toBe(true);
    expect(
      completionHappened(before, [job("a", 0, { status: "running" }), job("b", 1, { status: "idle" })]),
    ).toBe(false);
    // A job first seen already settled, or an automation's, is not a completion.
    expect(completionHappened(before, [job("new", 0, { status: "idle" })])).toBe(false);
  });
});

describe("space filter, shadow row and stepping", () => {
  const jobs = [
    job("a", 1, { spaceId: "s1" }),
    job("b", 2, { spaceId: "s2" }),
    job("c", 3, { spaceId: "s1" }),
  ];

  it("keeps the union of chosen spaces, drops a space that no longer exists, and an empty choice is no filter", () => {
    expect(filterBySpace(jobs, new Set(["s1"])).map((j) => j.id)).toEqual(["a", "c"]);
    expect(filterBySpace(jobs, new Set())).toBe(jobs);
    expect([...activeSpaces(["s1", "gone"], new Set(["s1", "s2"]))]).toEqual(["s1"]);
  });

  it("keeps only the jobs the person owns while assigned-to-me is on, and every job while it is off", () => {
    const owned = [
      job("mine", 1, { ownerId: "per_me" }),
      job("theirs", 2, { ownerId: "per_other" }),
      job("nobody", 3, { ownerId: "" }),
    ];
    expect(filterAssignedTo(owned, "per_me", true).map((j) => j.id)).toEqual(["mine"]);
    expect(filterAssignedTo(owned, "per_me", false)).toBe(owned);
    expect(filterAssignedTo(owned, undefined, true)).toBe(owned);
  });

  it("draws the open job as a shadow row only while it is not among the rows shown", () => {
    const rows = selectRecent(jobs, none, 1);
    expect(shadowJob(rows, jobs[0])).toBeNull();
    expect(shadowJob(rows, jobs[1])?.id).toBe("b");
    expect(shadowJob(rows, undefined)).toBeNull();
    expect(shadowJob(rows, job("z", 1, { archivedAt: at(0) }))).toBeNull();
  });
});

describe("pins and names", () => {
  it("coerces the stored pins, keeping each once at its first position", () => {
    expect(normalizePins(["a", " b ", "a", "", 7, null, "c"])).toEqual(["a", "b", "c"]);
    expect(normalizePins("nope")).toEqual([]);
    expect(normalizePins(Array.from({ length: 60 }, (_, i) => `p${i}`))).toHaveLength(50);
    expect(normalizePins(Array.from({ length: 60 }, (_, i) => `p${i}`))[0]).toBe("p10");
  });

  it("appends a new pin without reordering the others, and re-pinning keeps its place", () => {
    expect(setPinned(["a", "b"], "c", true)).toEqual(["a", "b", "c"]);
    expect(setPinned(["a", "b"], "a", true)).toEqual(["a", "b"]);
    expect(setPinned(["a", "b"], "a", false)).toEqual(["b"]);
  });

  it("names a row by its title, then the pin and the state, so neither is colour only", () => {
    expect(rowName({ title: "Plan", state: null, pinned: false })).toBe("Plan");
    expect(rowName({ title: "Plan", state: "needs-you", pinned: true })).toBe("Plan, Pinned, Needs you");
    expect(rowName({ title: "Plan", state: "unread", pinned: false, word: "Failed" })).toBe("Plan, Failed");
  });
});

describe("hiding app jobs", () => {
  const app = { kind: "app", appId: "app_board" } as const;
  const sub = { kind: "harness_subagent", callId: "call_1" } as const;
  const jobs = [
    job("ticket", 1, { origin: app }),
    job("ticket-agent", 2, { origin: sub, parentJobId: "ticket" }),
    job("ticket-agent-agent", 3, { origin: sub, parentJobId: "ticket-agent" }),
    // The server marks a descendant whose app job is not in the list.
    job("orphan", 4, { origin: sub, parentJobId: "gone", ancestorAppId: "app_board" }),
    job("mine", 5),
    job("mine-agent", 6, { origin: sub, parentJobId: "mine" }),
    job("mine-sub-job", 7, { parentJobId: "mine" }),
    job("scheduled", 8, { createdBy: { type: "automation", id: "aut_1" } }),
  ];
  const byId = new Map(jobs.map((j) => [j.id, j]));

  it("counts an app's job and every job under it as app work, from the origin and never the title", () => {
    expect(jobs.filter((j) => isAppWork(j, byId)).map((j) => j.id)).toEqual([
      "ticket",
      "ticket-agent",
      "ticket-agent-agent",
      "orphan",
    ]);
    expect(isAppWork(job("x", 1, { title: "Development ticket #64" }), byId)).toBe(false);
  });

  it("leaves the person's own jobs, their sub-agents and automation jobs alone", () => {
    expect(filterOutApps(jobs, true).map((j) => j.id)).toEqual([
      "mine",
      "mine-agent",
      "mine-sub-job",
      "scheduled",
    ]);
  });

  it("keeps every job when the toggle is off", () => {
    expect(filterOutApps(jobs, false)).toBe(jobs);
  });

  it("stops at a parent loop instead of walking forever", () => {
    const loop = [job("p", 1, { parentJobId: "q" }), job("q", 2, { parentJobId: "p" })];
    expect(filterOutApps(loop, true)).toHaveLength(2);
  });

  it("counts the app rows the list would have shown, and lets own jobs fill the room they leave", () => {
    const all = selectRecent(jobs, none, 3);
    expect(countAppRows(all, jobs)).toBe(3);
    const mineOnly = selectRecent(filterOutApps(jobs, true), none, 3);
    expect(mineOnly.map((r) => r.job.id)).toEqual(["mine", "mine-agent", "mine-sub-job"]);
  });
});
