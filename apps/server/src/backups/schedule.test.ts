import { describe, expect, it } from "vitest";
import { intervalMs, isDue, lastDue, nextDue, zoneOffsetMs } from "./schedule.js";

const at = (iso: string) => new Date(iso);

describe("schedules", () => {
  it("runs daily at a wall-clock time in the schedule's zone", () => {
    const s = { kind: "daily" as const, at: "02:30", timeZone: "Europe/Amsterdam" };
    // 12 November: Amsterdam is UTC+1.
    expect(nextDue(s, at("2026-11-12T00:00:00Z")).toISOString()).toBe("2026-11-12T01:30:00.000Z");
    expect(nextDue(s, at("2026-11-12T01:30:00Z")).toISOString()).toBe("2026-11-13T01:30:00.000Z");
    expect(lastDue(s, at("2026-11-12T09:00:00Z")).toISOString()).toBe("2026-11-12T01:30:00.000Z");
    expect(lastDue(s, at("2026-11-12T01:00:00Z")).toISOString()).toBe("2026-11-11T01:30:00.000Z");
    // In July it is UTC+2.
    expect(nextDue(s, at("2026-07-01T00:00:00Z")).toISOString()).toBe("2026-07-01T00:30:00.000Z");
    expect(zoneOffsetMs("Asia/Kolkata", at("2026-11-12T00:00:00Z"))).toBe(5.5 * 3_600_000);
  });

  it("moves a time a daylight saving change skips to just after it", () => {
    // 29 March 2026, 02:30 doesn't exist in Amsterdam (02:00 becomes 03:00).
    const s = { kind: "daily" as const, at: "02:30", timeZone: "Europe/Amsterdam" };
    const t = nextDue(s, at("2026-03-28T12:00:00Z"));
    expect(t.toISOString()).toBe("2026-03-29T01:30:00.000Z");
  });

  it("runs every few hours on the hour, in step whatever the restarts", () => {
    const s = { kind: "hourly" as const, every: 6 };
    expect(nextDue(s, at("2026-11-12T05:59:00Z")).toISOString()).toBe("2026-11-12T06:00:00.000Z");
    expect(lastDue(s, at("2026-11-12T13:10:00Z")).toISOString()).toBe("2026-11-12T12:00:00.000Z");
    expect(intervalMs(s)).toBe(6 * 3_600_000);
  });

  it("is due once after a missed time, as a catch-up when it is late", () => {
    const s = { kind: "daily" as const, at: "02:30", timeZone: "UTC" };
    const since = at("2026-11-01T00:00:00Z");
    // Ran yesterday; the machine was off at 02:30 and starts at 09:00.
    expect(
      isDue(s, { now: at("2026-11-12T09:00:00Z"), lastRunAt: at("2026-11-11T02:30:05Z"), since }),
    ).toEqual({ due: true, catchUp: true });
    // On time.
    expect(
      isDue(s, { now: at("2026-11-12T02:30:30Z"), lastRunAt: at("2026-11-11T02:30:05Z"), since }),
    ).toEqual({ due: true, catchUp: false });
    // Already ran today: not again.
    expect(
      isDue(s, { now: at("2026-11-12T09:01:00Z"), lastRunAt: at("2026-11-12T09:00:00Z"), since }).due,
    ).toBe(false);
    // A target made after today's time waits for tomorrow.
    expect(
      isDue(s, { now: at("2026-11-12T10:00:00Z"), lastRunAt: null, since: at("2026-11-12T09:00:00Z") }).due,
    ).toBe(false);
  });
});
