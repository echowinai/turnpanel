import { describe, expect, it } from "vitest";
import { versionsCompatible } from "./links.js";
import { NodePresence } from "./presence.js";
import { FakeClock } from "./raft/testing.js";

describe("presence", () => {
  it("marks a node offline after 30 seconds without a link, and online when it returns", async () => {
    const clock = new FakeClock();
    const seen: string[] = [];
    const p = new NodePresence({
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (h) => clock.clearTimeout(h as { id: number }),
      onOffline: (id, since) => seen.push(`offline ${id} ${since}`),
      onOnline: (id) => seen.push(`online ${id}`),
    });
    p.down("node_b");
    await clock.advance(29_000);
    expect(p.isOffline("node_b")).toBe(false);
    await clock.advance(2000);
    expect(p.isOffline("node_b")).toBe(true);
    // "Since" is when the link went down, not when it was declared offline.
    expect(p.offline()).toEqual([{ nodeId: "node_b", since: "1970-01-01T00:00:00.000Z" }]);
    p.up("node_b");
    expect(p.isOffline("node_b")).toBe(false);
    expect(seen).toEqual(["offline node_b 1970-01-01T00:00:00.000Z", "online node_b"]);
  });

  it("does not report a node whose link came back within 30 seconds", async () => {
    const clock = new FakeClock();
    const p = new NodePresence({
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (h) => clock.clearTimeout(h as { id: number }),
    });
    p.down("node_b");
    await clock.advance(10_000);
    p.up("node_b");
    await clock.advance(60_000);
    expect(p.offline()).toEqual([]);
  });
});

describe("version skew", () => {
  it("allows one minor version apart and no more", () => {
    expect(versionsCompatible("1.4.0", "1.4.9")).toBe(true);
    expect(versionsCompatible("1.4.0", "1.5.2")).toBe(true);
    expect(versionsCompatible("1.4.0", "1.6.0")).toBe(false);
    expect(versionsCompatible("1.4.0", "2.4.0")).toBe(false);
    expect(versionsCompatible("1.4.0", "nonsense")).toBe(false);
  });
});
