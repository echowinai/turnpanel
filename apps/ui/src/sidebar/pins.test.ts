import { describe, expect, it } from "vitest";
import { pinFirst, splitPinned } from "./pins";

const jobs = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

describe("pinFirst", () => {
  it("leads with the pins in the order pinned and keeps the rest in their order", () => {
    expect(pinFirst(jobs, ["c", "a"]).map((j) => j.id)).toEqual(["c", "a", "b", "d"]);
  });

  it("skips pins whose job isn't listed", () => {
    expect(pinFirst(jobs, ["gone", "d"]).map((j) => j.id)).toEqual(["d", "a", "b", "c"]);
  });

  it("leaves the list as it was without pins", () => {
    expect(pinFirst(jobs, []).map((j) => j.id)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("splitPinned", () => {
  const ids = (list: { id: string }[]) => list.map((j) => j.id);

  it("puts only pinned jobs in the pinned section, in the order pinned", () => {
    const { pinned, rest } = splitPinned(jobs, ["c", "a"]);
    expect(ids(pinned)).toEqual(["c", "a"]);
    expect(ids(rest)).toEqual(["b", "d"]);
  });

  it("leads the regular section with a new job, wherever the activity order put it", () => {
    // The new job sorts first by activity, ahead of the pins; it still lands at the top of the rest.
    const { pinned, rest } = splitPinned([{ id: "new" }, ...jobs], ["b", "d"]);
    expect(ids(pinned)).toEqual(["b", "d"]);
    expect(ids(rest)).toEqual(["new", "a", "c"]);
  });

  it("keeps a busy job in its own section as activity reorders the list", () => {
    // "d" ran and moved to the front, "b" (pinned) ran too: neither changes section.
    const { pinned, rest } = splitPinned([{ id: "d" }, { id: "b" }, { id: "a" }, { id: "c" }], ["a", "b"]);
    expect(ids(pinned)).toEqual(["a", "b"]);
    expect(ids(rest)).toEqual(["d", "c"]);
  });

  it("has an empty pinned section without pins, or when no pinned job is listed", () => {
    expect(splitPinned(jobs, []).pinned).toEqual([]);
    expect(ids(splitPinned(jobs, ["gone"]).rest)).toEqual(["a", "b", "c", "d"]);
  });

  it("lists a job once even if its pin came twice", () => {
    expect(ids(splitPinned(jobs, ["a", "a"]).pinned)).toEqual(["a"]);
  });
});
