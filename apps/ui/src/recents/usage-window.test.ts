import { expect, it } from "vitest";
import { usageProjection, usageResetsIn, usageWindowKind } from "./usage-window";

const w = (id: string, label: string) => ({ id, label });

it("tells session, weekly and other windows apart for their icons", () => {
  expect(usageWindowKind(w("five_hour", "5 hours"))).toBe("session");
  expect(usageWindowKind(w("codex:primary", "5 hours"))).toBe("session");
  expect(usageWindowKind(w("session", "Session"))).toBe("session");
  expect(usageWindowKind(w("seven_day", "Weekly"))).toBe("week");
  expect(usageWindowKind(w("codex:secondary", "7 days"))).toBe("week");
  expect(usageWindowKind(w("seven_day_sonnet", "Sonnet weekly"))).toBe("week");
  // Codex's 30-day bucket is its "primary" one, but it is no short session.
  expect(usageWindowKind(w("codex:primary", "30 days"))).toBe("week");
  expect(usageWindowKind(w("daily", "Daily"))).toBe("week");
  expect(usageWindowKind(w("gemini-5h", "Gemini · 5 hours"))).toBe("session");
  expect(usageWindowKind(w("credits", "Credits"))).toBe("other");
});

it("projects a limit only from a fresh reading within ten minutes of it", () => {
  const now = Date.parse("2026-11-05T10:00:00Z");
  const fresh = { stale: false, checkedAt: "2026-11-05T09:59:30Z" };
  const window = { id: "s", label: "Session", usedPercent: 80, resetsAt: null, minutesToLimit: 7.2 };
  expect(usageProjection(fresh, window, now)).toBe(8);
  expect(usageProjection({ ...fresh, stale: true }, window, now)).toBeNull();
  expect(usageProjection({ ...fresh, checkedAt: "2026-11-05T09:50:00Z" }, window, now)).toBeNull();
  expect(usageProjection(fresh, { ...window, minutesToLimit: 30 }, now)).toBeNull();
  expect(usageProjection(fresh, { ...window, resetsAt: "2026-11-05T09:59:00Z" }, now)).toBeNull();
});

it("says how long until a window resets, briefly", () => {
  const now = Date.parse("2026-11-14T10:00:00Z");
  expect(usageResetsIn("2026-11-14T10:44:30Z", now)).toBe("45m");
  expect(usageResetsIn("2026-11-14T14:50:00Z", now)).toBe("4h 50m");
  expect(usageResetsIn("2026-11-14T13:00:00Z", now)).toBe("3h");
  expect(usageResetsIn("2026-11-17T09:00:00Z", now)).toBe("2d 23h");
  expect(usageResetsIn("2026-11-16T10:00:00Z", now)).toBe("2d");
  expect(usageResetsIn("2026-11-14T09:00:00Z", now)).toBeNull();
  expect(usageResetsIn(null, now)).toBeNull();
});
