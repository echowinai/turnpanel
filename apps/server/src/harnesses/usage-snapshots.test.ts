import type { harnessTools } from "@turnpanel/api";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { seedPeople } from "../testing/fakes.js";
import { UsageSnapshots } from "./usage-snapshots.js";

let cluster: Database;
beforeEach(() => {
  cluster = Database.openMemory("cluster");
  seedPeople(cluster, ["usr_priya"]);
});
afterEach(() => cluster.close());

const reading = (checkedAt: string, used: number, more: Partial<harnessTools.HarnessUsage> = {}) =>
  ({
    harness: "codex",
    label: "Codex",
    status: "reported",
    windows: [
      {
        id: "codex:primary",
        label: "5 hours",
        usedPercent: used,
        resetsAt: "2026-10-25T17:00:00.000Z",
        remainingPercent: 100 - used,
        burnPercentPerMinute: 1,
        minutesToLimit: 10,
      },
    ],
    checkedAt,
    stale: false,
    note: null,
    account: "priya@example.org",
    ...more,
  }) satisfies harnessTools.HarnessUsage;

const key = { personId: "usr_priya", harness: "codex", scope: "", account: "account_a" };

it("keeps the newest reading with numbers, without burn projections or whose account it is", () => {
  const store = new UsageSnapshots(cluster);
  store.put(key, reading("2026-10-25T12:00:00.000Z", 15));
  expect(store.get(key)).toEqual({
    harness: "codex",
    label: "Codex",
    status: "reported",
    windows: [
      { id: "codex:primary", label: "5 hours", usedPercent: 15, resetsAt: "2026-10-25T17:00:00.000Z" },
    ],
    checkedAt: "2026-10-25T12:00:00.000Z",
    stale: false,
    note: null,
  });
  // An older reading, a failed refresh's and one without numbers never replace it.
  store.put(key, reading("2026-10-25T11:00:00.000Z", 5));
  store.put(key, reading("2026-10-25T13:00:00.000Z", 50, { stale: true }));
  store.put(key, reading("2026-10-25T13:00:00.000Z", 50, { windows: [] }));
  expect(store.get(key)?.windows[0]?.usedPercent).toBe(15);
  // A newer one does, and a restart (a new store) finds it.
  store.put(key, reading("2026-10-25T12:05:00.000Z", 20));
  expect(new UsageSnapshots(cluster).get(key)?.windows[0]?.usedPercent).toBe(20);
  // Others' accounts are their own.
  expect(store.get({ ...key, account: "account_b" })).toBeUndefined();
});

it("forgets accounts no longer kept, and earlier sign-ins of a harness whose accounts aren't listed", () => {
  const store = new UsageSnapshots(cluster);
  store.put(key, reading("2026-10-25T12:00:00.000Z", 15));
  store.put({ ...key, account: "account_b" }, reading("2026-10-25T12:00:00.000Z", 30));
  store.prune("usr_priya", "codex", ["account_b"]);
  expect(store.get(key)).toBeUndefined();
  expect(store.get({ ...key, account: "account_b" })).toBeDefined();
  const first = { ...key, harness: "grok", account: "signin:2026-10-25T10:00:00.000Z" };
  store.put(first, reading("2026-10-25T12:00:00.000Z", 15));
  store.put({ ...first, account: "signin:2026-10-25T11:00:00.000Z" }, reading("2026-10-25T12:01:00.000Z", 1));
  expect(store.get(first)).toBeUndefined();
});
