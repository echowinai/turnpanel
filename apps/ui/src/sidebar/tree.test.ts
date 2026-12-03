import { describe, expect, it } from "vitest";
import { makeJob } from "../testing/fixtures";
import {
  groupByApp,
  hasActiveDescendant,
  isHarnessAgent,
  latchOnActivity,
  partitionJobs,
  pruneExpanded,
  resolveExpanded,
} from "./tree";

const parent = makeJob({ id: "p", title: "Parent" });
const child = makeJob({ id: "c", title: "Child", parentJobId: "p" });
const grandchild = makeJob({ id: "g", title: "Grandchild", parentJobId: "c", status: "running" });

describe("the sidebar's job tree", () => {
  it("hangs a child under its parent and keeps the rest at the top", () => {
    const { topLevel, childrenByParent } = partitionJobs([parent, child, grandchild]);
    expect(topLevel.map((j) => j.id)).toEqual(["p"]);
    expect(childrenByParent.get("p")?.map((j) => j.id)).toEqual(["c"]);
    expect(childrenByParent.get("c")?.map((j) => j.id)).toEqual(["g"]);
  });

  it("never hides a child whose parent isn't in view", () => {
    expect(partitionJobs([child]).topLevel.map((j) => j.id)).toEqual(["c"]);
  });

  it("moves an archived child out of a live parent's tree, so Restore does something visible", () => {
    const archived = { ...child, archivedAt: "2026-10-01T00:00:00.000Z" };
    expect(partitionJobs([parent, archived]).topLevel.map((j) => j.id)).toEqual(["p", "c"]);
  });

  it("hangs a harness's own agents under their parent with its other children, as helpers", () => {
    const subagent = makeJob({
      id: "s",
      title: "Sub-agent",
      parentJobId: "p",
      origin: { kind: "harness_subagent", callId: "call_1" },
    });
    const nested = makeJob({
      id: "s2",
      title: "Nested sub-agent",
      parentJobId: "s",
      origin: { kind: "harness_subagent" },
    });
    const started = makeJob({ id: "t", title: "Started with jobs.start", parentJobId: "s2" });
    const { topLevel, childrenByParent } = partitionJobs([parent, subagent, nested, started, child]);
    expect(topLevel.map((j) => j.id)).toEqual(["p"]);
    expect(childrenByParent.get("p")?.map((j) => j.id)).toEqual(["s", "c"]);
    expect(childrenByParent.get("s")?.map((j) => j.id)).toEqual(["s2"]);
    expect(childrenByParent.get("s2")?.map((j) => j.id)).toEqual(["t"]);
  });

  it("puts an agent whose parent isn't in view at the top, and an archived one out of a live parent", () => {
    const orphan = makeJob({
      id: "s",
      title: "Orphan",
      parentJobId: "gone",
      origin: { kind: "harness_subagent" },
    });
    const archived = makeJob({
      id: "a",
      title: "Archived agent",
      parentJobId: "p",
      origin: { kind: "harness_subagent" },
      archivedAt: "2026-10-01T00:00:00.000Z",
    });
    const { topLevel, childrenByParent } = partitionJobs([parent, orphan, archived]);
    expect(topLevel.map((j) => j.id)).toEqual(["p", "s", "a"]);
    expect(childrenByParent.size).toBe(0);
  });

  it("tells a harness's own agent from a job someone, an automation or an app started", () => {
    expect(isHarnessAgent({ origin: { kind: "harness_subagent" } })).toBe(true);
    expect(isHarnessAgent({ origin: { kind: "app", appId: "app_budget" } })).toBe(false);
    expect(isHarnessAgent(child)).toBe(false);
  });

  it("keeps a parent open while one of its agents runs, as for any child", () => {
    const agent = makeJob({
      id: "a",
      title: "a",
      parentJobId: "p",
      status: "running",
      origin: { kind: "harness_subagent" },
    });
    const { childrenByParent } = partitionJobs([parent, agent]);
    expect(hasActiveDescendant("p", childrenByParent)).toBe(true);
  });

  it("forces a group open while anything below it is live, at any depth", () => {
    const { childrenByParent } = partitionJobs([parent, child, grandchild]);
    expect(hasActiveDescendant("p", childrenByParent)).toBe(true);
    expect(hasActiveDescendant("g", childrenByParent)).toBe(false);
  });

  it("lets the person's own choice win, and defaults to closed", () => {
    expect(resolveExpanded({ forced: true, manual: false })).toBe(false);
    expect(resolveExpanded({ forced: false, manual: true })).toBe(true);
    expect(resolveExpanded({ forced: true, manual: undefined })).toBe(true);
    expect(resolveExpanded({ forced: false, manual: undefined })).toBe(false);
  });

  it("latches a group open when it newly becomes live, and leaves a steady one alone", () => {
    const map = { a: false };
    const opened = latchOnActivity(map, new Set(["a", "b"]), new Set(["a"]));
    expect(opened).toEqual({ a: false, b: true });
    const steady = { a: false };
    expect(latchOnActivity(steady, new Set(["a"]), new Set(["a"]))).toBe(steady);
  });

  it("forgets choices for parents that no longer have children, and keeps the same object when nothing changed", () => {
    const map = { a: true, b: false };
    expect(pruneExpanded(map, new Set(["a"]))).toEqual({ a: true });
    expect(pruneExpanded(map, new Set(["a", "b"]))).toBe(map);
  });
});

describe("jobs an app started", () => {
  const byBudget = makeJob({ id: "a1", title: "Budget run", origin: { kind: "app", appId: "app_budget" } });
  const byGone = makeJob({ id: "a2", title: "Orphan run", origin: { kind: "app", appId: "app_gone" } });
  const plain = makeJob({ id: "j1", title: "Plain" });
  const sub = makeJob({ id: "j2", title: "Sub-agent", origin: { kind: "harness_subagent" } });

  it("lists them under their installed app and leaves the rest where they were", () => {
    const { rest, byApp } = groupByApp([plain, byBudget, sub], new Set(["app_budget"]));
    expect(rest.map((j) => j.id)).toEqual(["j1", "j2"]);
    expect(byApp.get("app_budget")?.map((j) => j.id)).toEqual(["a1"]);
  });

  it("falls back to the regular list when the app is not installed", () => {
    const { rest, byApp } = groupByApp([byGone, byBudget], new Set(["app_budget"]));
    expect(rest.map((j) => j.id)).toEqual(["a2"]);
    expect([...byApp.keys()]).toEqual(["app_budget"]);
  });
});
