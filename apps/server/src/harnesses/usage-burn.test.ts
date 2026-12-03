import { describe, expect, it } from "vitest";
import { UsageBurn } from "./usage-burn.js";

const start = Date.parse("2026-11-04T10:00:00Z");
const resetsAt = "2026-11-04T15:00:00Z";
const window = (usedPercent: number | null, reset = resetsAt) => ({
  id: "session",
  label: "Session",
  usedPercent,
  resetsAt: reset,
});

describe("recent account burn", () => {
  it("projects remaining allowance from recent readings in the same account and window", () => {
    const burn = new UsageBurn();
    expect(burn.read("account-a", [window(50)], start, start)[0]?.minutesToLimit).toBeNull();
    expect(
      burn.read("account-a", [window(50)], start + 60_000, start + 60_000)[0]?.minutesToLimit,
    ).toBeNull();
    expect(
      burn.read("account-a", [window(60)], start + 120_000, start + 120_000)[0]?.minutesToLimit,
    ).toBeNull();
    // Start a fresh, consistent three-reading history.
    const consistent = new UsageBurn();
    consistent.read("account-a", [window(40)], start, start);
    consistent.read("account-a", [window(50)], start + 60_000, start + 60_000);
    expect(consistent.read("account-a", [window(60)], start + 120_000, start + 120_000)[0]).toMatchObject({
      remainingPercent: 40,
      burnPercentPerMinute: 10,
      minutesToLimit: 4,
    });
    // Re-reading a cached sample doesn't change its rate.
    expect(
      consistent.read("account-a", [window(60)], start + 120_000, start + 150_000)[0]?.burnPercentPerMinute,
    ).toBe(10);
    expect(
      burn.read("account-b", [window(60)], start + 60_000, start + 60_000)[0]?.minutesToLimit,
    ).toBeNull();
    expect(
      burn.read("account-a", [window(60, "2026-11-05T15:00:00Z")], start + 60_000, start + 60_000)[0]
        ?.minutesToLimit,
    ).toBeNull();
  });

  it("doesn't project stale, missing, falling, out-of-order, expired or resetting-first windows", () => {
    for (const key of ["stale", "falling", "out-of-order", "reset-first", "expired"]) {
      const burn = new UsageBurn();
      const reset = key === "reset-first" ? new Date(start + 90_000).toISOString() : resetsAt;
      burn.read(key, [window(50, reset)], start, start);
      const at = key === "out-of-order" ? start - 1000 : start + 60_000;
      const now =
        key === "expired" ? Date.parse(resetsAt) + 1 : key === "stale" ? start + 300_000 : start + 60_000;
      const used = key === "falling" ? 10 : 60;
      expect(burn.read(key, [window(used, reset)], at, now)[0]?.minutesToLimit).toBeNull();
    }
    expect(new UsageBurn().read("missing", [window(null)], start, start)[0]?.remainingPercent).toBeNull();
  });
});

it("requires enough time, distinct samples and a fit with at least 90% confidence", () => {
  for (const readings of [
    [10, 10, 60],
    [10, 59, 60],
  ]) {
    const burn = new UsageBurn();
    readings.forEach((used, i) => {
      expect(
        burn.read("spike", [window(used)], start + i * 60_000, start + i * 60_000)[0]?.minutesToLimit,
      ).toBeNull();
    });
  }
  const burn = new UsageBurn();
  for (let i = 0; i < 10; i++)
    expect(burn.read("cached", [window(90)], start, start + i * 20_000)[0]?.minutesToLimit).toBeNull();
});
