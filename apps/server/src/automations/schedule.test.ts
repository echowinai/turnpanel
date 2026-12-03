import { describe, expect, it } from "vitest";
import { describeSchedule, nextCronRun, nextRun, parseCron, parseInterval } from "./schedule.js";

const next = (expr: string, zone: string, after: string) => {
  const at = nextCronRun(parseCron(expr), zone, Date.parse(after));
  return at === undefined ? undefined : new Date(at).toISOString();
};

describe("cron", () => {
  it("finds the next time in UTC", () => {
    expect(next("*/15 * * * *", "UTC", "2026-06-01T10:07:00Z")).toBe("2026-06-01T10:15:00.000Z");
    expect(next("0 8 * * MON", "UTC", "2026-06-01T10:00:00Z")).toBe("2026-06-08T08:00:00.000Z");
    expect(next("30 2 29 2 *", "UTC", "2026-01-01T00:00:00Z")).toBe("2028-02-29T02:30:00.000Z");
  });

  it("is strictly after the given time", () => {
    expect(next("0 8 * * *", "UTC", "2026-06-01T08:00:00Z")).toBe("2026-06-02T08:00:00.000Z");
  });

  it("keeps the wall-clock time across a daylight-saving change (Chicago, Monday 8:00)", () => {
    // CST (UTC-6) before 2026-03-08, CDT (UTC-5) after.
    expect(next("0 8 * * MON", "America/Chicago", "2026-03-01T00:00:00Z")).toBe("2026-03-02T14:00:00.000Z");
    expect(next("0 8 * * MON", "America/Chicago", "2026-03-02T14:00:00Z")).toBe("2026-03-09T13:00:00.000Z");
    // And back: CDT until 2026-11-01.
    expect(next("0 8 * * MON", "America/Chicago", "2026-10-26T13:00:00Z")).toBe("2026-11-02T14:00:00.000Z");
  });

  it("skips a time that doesn't exist that day", () => {
    // 02:30 on 2026-03-08 never happens in Chicago: the clocks jump from 02:00 to 03:00.
    expect(next("30 2 * * *", "America/Chicago", "2026-03-07T09:00:00Z")).toBe("2026-03-09T07:30:00.000Z");
    // The day before and after are normal.
    expect(next("30 2 * * *", "America/Chicago", "2026-03-06T09:00:00Z")).toBe("2026-03-07T08:30:00.000Z");
  });

  it("runs a repeated time once", () => {
    // 01:30 on 2026-11-01 happens twice in Chicago (05:30Z as CDT, then 07:30Z as CST).
    const first = next("30 1 * * *", "America/Chicago", "2026-10-31T12:00:00Z");
    expect(first).toBe("2026-11-01T06:30:00.000Z");
    // After the first one has run, the next is tomorrow's, not the second 01:30.
    expect(next("30 1 * * *", "America/Chicago", first as string)).toBe("2026-11-02T07:30:00.000Z");
    // Even when asked from between the two.
    expect(next("30 1 * * *", "America/Chicago", "2026-11-01T06:45:00Z")).toBe("2026-11-02T07:30:00.000Z");
  });

  it("uses either day field when both are restricted", () => {
    // The 13th or a Friday.
    expect(next("0 12 13 * FRI", "UTC", "2026-03-10T00:00:00Z")).toBe("2026-03-13T12:00:00.000Z");
    expect(next("0 12 13 * FRI", "UTC", "2026-03-14T00:00:00Z")).toBe("2026-03-20T12:00:00.000Z");
  });

  it("treats 7 as Sunday and accepts names and steps", () => {
    expect(next("0 0 * * 7", "UTC", "2026-06-01T00:00:00Z")).toBe("2026-06-07T00:00:00.000Z");
    expect(next("0 9-17/4 * JAN-MAR *", "UTC", "2026-06-01T00:00:00Z")).toBe("2027-01-01T09:00:00.000Z");
  });

  it("says what is wrong with a bad schedule", () => {
    expect(() => parseCron("* * * *")).toThrow(/five fields/);
    expect(() => parseCron("61 * * * *")).toThrow(/minute/);
    expect(() => parseCron("0 8 * * FUNDAY")).toThrow(/weekday/);
    expect(() => parseCron("5-1 * * * *")).toThrow(/backwards/);
  });
});

describe("intervals", () => {
  it("parses and steps", () => {
    expect(parseInterval("15m")).toBe(900_000);
    expect(parseInterval("6h")).toBe(21_600_000);
    expect(parseInterval("1d")).toBe(86_400_000);
    expect(nextRun({ kind: "every", ms: 900_000 }, 1000)).toBe(901_000);
  });

  it("refuses nonsense", () => {
    expect(() => parseInterval("15")).toThrow(/interval/);
    expect(() => parseInterval("0m")).toThrow(/at least/);
  });
});

describe("plain words", () => {
  it("describes the common shapes", () => {
    expect(describeSchedule({ kind: "cron", spec: parseCron("0 8 * * MON"), zone: "America/Chicago" })).toBe(
      "Every Monday at 8:00, America/Chicago",
    );
    expect(describeSchedule({ kind: "cron", spec: parseCron("5 7 * * *"), zone: "UTC" })).toBe(
      "Every day at 7:05, UTC",
    );
    expect(describeSchedule({ kind: "cron", spec: parseCron("* * * * *"), zone: "UTC" })).toBe(
      "Every minute, UTC",
    );
    expect(describeSchedule({ kind: "cron", spec: parseCron("*/15 * * * *"), zone: "UTC" })).toBe(
      "Every 15 minutes, UTC",
    );
    expect(describeSchedule({ kind: "cron", spec: parseCron("30 * * * *"), zone: "UTC" })).toBe(
      "Every hour at :30, UTC",
    );
    expect(describeSchedule({ kind: "cron", spec: parseCron("0,7 * * * *"), zone: "UTC" })).toBe(
      "Every day on a cron schedule, UTC",
    );
    expect(describeSchedule({ kind: "every", ms: 6 * 3_600_000 })).toBe("Every 6 hours");
    expect(describeSchedule({ kind: "every", ms: 60_000 })).toBe("Every minute");
  });
});
