import type { RailMarker } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Hub } from "./hub.js";
import { RailMarkers, type RailSources } from "./rail.js";

function setup() {
  const hub = new Hub();
  const state = {
    attention: { sam: 0, priya: 0 } as Record<string, number>,
    running: false,
    offline: undefined as { since?: string } | undefined,
  };
  const sources: RailSources = {
    spaces: () => ["spc_a"],
    people: () => ["sam", "priya"],
    attention: (_s, p) => state.attention[p] ?? 0,
    running: () => state.running,
    offline: () => state.offline,
  };
  const rail = new RailMarkers(hub, sources);
  rail.start();
  const seen: (RailMarker & { personId: string })[] = [];
  hub.subscribe("workspace:rail", (e) => seen.push(e as RailMarker & { personId: string }));
  return { hub, state, rail, seen };
}

describe("the rail markers", () => {
  it("publishes a space's markers per person when a job changes, and only what changed", () => {
    const { hub, state, seen } = setup();
    state.running = true;
    hub.publish("space:spc_a:jobs", { type: "job.updated" });
    expect(seen.map((m) => [m.personId, m.running])).toEqual([
      ["sam", true],
      ["priya", true],
    ]);
    hub.publish("space:spc_a:jobs", { type: "job.updated" });
    expect(seen).toHaveLength(2);
  });

  it("counts a request only for the people who may answer it", () => {
    const { hub, state, seen } = setup();
    state.attention.sam = 1;
    hub.publish("job:job_1", { kind: "approval.requested", spaceId: "spc_a", jobId: "job_1" });
    expect(seen).toEqual([expect.objectContaining({ personId: "sam", attention: 1 })]);
  });

  it("marks an offline space with when it went away, and clears it", () => {
    const { hub, state, seen } = setup();
    state.offline = { since: "2026-06-01T12:00:00Z" };
    hub.publish("space:spc_a:runtime", { status: "crashed" });
    expect(seen[0]).toMatchObject({ offline: true, offlineSince: "2026-06-01T12:00:00Z" });
    state.offline = undefined;
    hub.publish("space:spc_a:runtime", { status: "running" });
    expect(seen.at(-1)).toMatchObject({ offline: false });
  });

  it("clears a running snapshot when a job predates the first subscription", () => {
    const { state, rail, hub, seen } = setup();
    state.running = true;
    expect(rail.snapshot("sam")[0]?.running).toBe(true);
    state.running = false;
    hub.publish("space:spc_a:jobs", { type: "job.updated" });
    expect(seen).toEqual([expect.objectContaining({ personId: "sam", running: false })]);
  });

  it("tells a new subscriber only the spaces that aren't idle", () => {
    const { state, rail } = setup();
    expect(rail.snapshot("sam")).toEqual([]);
    state.attention.sam = 2;
    expect(rail.snapshot("sam")).toEqual([expect.objectContaining({ spaceId: "spc_a", attention: 2 })]);
    expect(rail.snapshot("nobody")).toEqual([]);
  });
});
