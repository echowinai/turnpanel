import { railTools as t } from "@turnpanel/api";
import { beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { registerRailLayoutTools } from "./rail-layout.js";

let db: Database;
let registry: ToolRegistry;
let hidden: Set<string>;

beforeEach(() => {
  db = Database.openMemory("cluster");
  for (const [id, email] of [
    ["usr_sam", "sam@example.org"],
    ["usr_priya", "priya@example.org"],
  ] as const) {
    db.run(
      `insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, '2026-01-01', '2026-01-01')`,
      [id, id, email],
    );
  }
  hidden = new Set(["spc_secret"]);
  const facts = new FakeFacts().person("usr_sam", "member").person("usr_priya", "member");
  registry = new ToolRegistry(new Broker(facts), new MemoryAudit(), [t.railLayoutGet, t.railLayoutSet]);
  registerRailLayoutTools(registry, { cluster: db, canAccess: (_p, s) => !hidden.has(s) });
});

const call = (tool: string, input: unknown, principal = session("usr_sam")) =>
  registry.call({ principal, tool, input });

describe("rail layout", () => {
  it("starts empty", async () => {
    expect(await call("rail.layout.get", {})).toEqual({ order: [], more: [] });
  });

  it("saves the order and More per person", async () => {
    await call("rail.layout.set", { order: ["spc_b", "spc_a"], more: ["spc_c"] });
    expect(await call("rail.layout.get", {})).toEqual({ order: ["spc_b", "spc_a"], more: ["spc_c"] });
    expect(await call("rail.layout.get", {}, session("usr_priya"))).toEqual({ order: [], more: [] });
  });

  it("replaces the previous layout and drops duplicates", async () => {
    await call("rail.layout.set", { order: ["spc_a", "spc_a", "spc_b"], more: [] });
    const next = await call("rail.layout.set", { order: ["spc_b"], more: ["spc_a"] });
    expect(next).toEqual({ order: ["spc_b"], more: ["spc_a"] });
  });

  it("ignores spaces the person can't reach", async () => {
    const saved = await call("rail.layout.set", { order: ["spc_a", "spc_secret"], more: ["spc_secret"] });
    expect(saved).toEqual({ order: ["spc_a"], more: [] });
  });

  it("is not available to a job token", async () => {
    await expect(call("rail.layout.get", {}, jobToken("usr_sam", "spc_a"))).rejects.toThrow();
  });
});
