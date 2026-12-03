import { preferencesTools as t } from "@turnpanel/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { registerPreferencesTools } from "./preferences.js";

let db: Database;
let registry: ToolRegistry;
let audit: MemoryAudit;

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
  const facts = new FakeFacts().person("usr_sam", "member").person("usr_priya", "member");
  audit = new MemoryAudit();
  registry = new ToolRegistry(new Broker(facts), audit, [
    t.preferencesGet,
    t.preferencesSet,
    t.searchHistoryGet,
    t.searchHistoryRecord,
    t.searchHistoryClear,
  ]);
  registerPreferencesTools(registry, { cluster: db });
});

const call = (tool: string, input: unknown, principal = session("usr_sam")) =>
  registry.call({ principal, tool, input });

describe("person preferences", () => {
  it("starts with edits collapsed and suggested replies filled in", async () => {
    expect(await call("preferences.get", {})).toEqual({
      expandEdits: false,
      walkthroughVersion: 0,
      prefillSuggestions: true,
    });
  });

  it("saves a preference per person, so every device of theirs reads it", async () => {
    expect(await call("preferences.set", { expandEdits: true })).toEqual({
      expandEdits: true,
      walkthroughVersion: 0,
      prefillSuggestions: true,
    });
    expect(await call("preferences.get", {})).toEqual({
      expandEdits: true,
      walkthroughVersion: 0,
      prefillSuggestions: true,
    });
    expect(await call("preferences.get", {}, session("usr_priya"))).toEqual({
      expandEdits: false,
      walkthroughVersion: 0,
      prefillSuggestions: true,
    });
    await call("preferences.set", { expandEdits: false, prefillSuggestions: false });
    expect(await call("preferences.get", {})).toEqual({
      expandEdits: false,
      prefillSuggestions: false,
      walkthroughVersion: 0,
    });
  });

  it("leaves what isn't given as it was", async () => {
    await call("preferences.set", { expandEdits: true });
    expect(await call("preferences.set", {})).toEqual({
      expandEdits: true,
      walkthroughVersion: 0,
      prefillSuggestions: true,
    });
  });

  it("reads a stored value that no longer fits, or one it doesn't know, as the default", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    db.run("insert into person_preferences (person_id, key, value, updated_at) values (?, ?, ?, ?)", [
      "usr_sam",
      "expandEdits",
      '"yes"',
      at,
    ]);
    db.run("insert into person_preferences (person_id, key, value, updated_at) values (?, ?, ?, ?)", [
      "usr_sam",
      "retired",
      "true",
      at,
    ]);
    expect(await call("preferences.get", {})).toEqual({
      expandEdits: false,
      walkthroughVersion: 0,
      prefillSuggestions: true,
    });
  });

  it("remembers tour dismissal across sessions for only that person", async () => {
    await call("preferences.set", { walkthroughVersion: 1 });
    expect(await call("preferences.get", {}, session("usr_sam"))).toMatchObject({ walkthroughVersion: 1 });
    expect(await call("preferences.get", {}, session("usr_priya"))).toMatchObject({ walkthroughVersion: 0 });
    await expect(call("preferences.set", { walkthroughVersion: -1 })).rejects.toThrow();
  });

  it("is not available to a job token", async () => {
    await expect(call("preferences.get", {}, jobToken("usr_sam", "spc_a"))).rejects.toThrow();
  });
});

describe("private search history", () => {
  const item = { type: "job", id: "job_draft", spaceId: "spc_a" };

  it("keeps opens private and clears only the signed-in person's history", async () => {
    await call("search.history.record", { items: [item] });
    expect(audit.events).toEqual([]);
    expect(await call("search.history.get", {}, session("usr_sam"))).toEqual({
      items: [expect.objectContaining(item)],
    });
    expect(await call("search.history.get", {}, session("usr_priya"))).toEqual({ items: [] });
    await expect(call("search.history.get", {}, jobToken("usr_sam", "spc_a"))).rejects.toThrow();
    await call("search.history.record", { items: [item] }, session("usr_priya"));
    await call("search.history.clear", {});
    expect(await call("search.history.get", {})).toEqual({ items: [] });
    expect(await call("search.history.get", {}, session("usr_priya"))).toEqual({
      items: [expect.objectContaining(item)],
    });
  });

  it("caps history, keeps concurrent opens and ages out old events", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(t.searchHistoryMaxAge);
    try {
      const total = t.searchHistoryLimit + 2;
      await Promise.all(
        Array.from({ length: total }, (_, i) =>
          call("search.history.record", { items: [{ ...item, id: `job_${i}` }] }),
        ),
      );
      const history = t.searchHistory.parse(await call("search.history.get", {}));
      expect(history.items).toHaveLength(t.searchHistoryLimit);
      expect(history.items[0]?.id).toBe("job_2");
      expect(history.items.at(-1)?.id).toBe(`job_${total - 1}`);
      now.mockReturnValue(t.searchHistoryMaxAge * 2);
      expect(await call("search.history.get", {})).toEqual({ items: [] });
    } finally {
      now.mockRestore();
    }
  });
});
