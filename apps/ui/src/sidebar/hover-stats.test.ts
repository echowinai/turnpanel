import { describe, expect, it } from "vitest";
import { formatLastActive, formatOpenDuration, harnessLabel } from "./hover-stats";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("the job row's hover readout", () => {
  it("says how long a job has been open in its two largest units", () => {
    expect(formatOpenDuration(ago(30_000), NOW)).toBe("just now");
    expect(formatOpenDuration(ago(12 * 60_000), NOW)).toBe("12m");
    expect(formatOpenDuration(ago((3 * 60 + 20) * 60_000), NOW)).toBe("3h 20m");
    expect(formatOpenDuration(ago(3 * 3_600_000), NOW)).toBe("3h");
    expect(formatOpenDuration(ago((5 * 24 + 12) * 3_600_000), NOW)).toBe("5d 12h");
    expect(formatOpenDuration(ago(2 * 86_400_000), NOW)).toBe("2d");
  });

  it("says when it was last active, compactly", () => {
    expect(formatLastActive(ago(5_000), NOW)).toBe("just now");
    expect(formatLastActive(ago(9 * 60_000), NOW)).toBe("9m ago");
    expect(formatLastActive(ago(5 * 3_600_000), NOW)).toBe("5h ago");
    expect(formatLastActive(ago(3 * 86_400_000), NOW)).toBe("3d ago");
  });

  it("shows a dash for a missing or unreadable time", () => {
    expect(formatOpenDuration(null, NOW)).toBe("-");
    expect(formatLastActive("nonsense", NOW)).toBe("-");
  });

  it("names harnesses as people read them and falls back to the id", () => {
    expect(harnessLabel("claude-code")).toBe("Claude Code");
    expect(harnessLabel("cursor")).toBe("Cursor");
    expect(harnessLabel("some-new-one")).toBe("some-new-one");
  });
});
