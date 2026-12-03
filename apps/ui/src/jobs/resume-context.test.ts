import { describe, expect, it } from "vitest";
import { resumeContext } from "./resume-context";

const at = "2026-11-01T12:00:00.000Z";
const since = (minutes: number) => Date.parse(at) + minutes * 60_000;
const context = { context: { usedTokens: 120_000, windowTokens: 200_000, at }, lastInputUsage: null };

describe("resume context estimates", () => {
  it("shows Claude's estimated stages and warns for large context beyond the longer TTL", () => {
    expect(resumeContext("claude-code", context, since(2))).toMatchObject({
      cache: "Estimated expiry in 3–58 min",
      warning: null,
    });
    expect(resumeContext("claude-code", context, since(6))).toMatchObject({
      cache: "Cache may have expired · up to ~54 min left",
      warning: null,
    });
    expect(resumeContext("claude-code", context, since(60))).toMatchObject({
      cache: "Cache likely expired",
      warning: expect.stringContaining("120k tokens of context"),
    });
  });

  it("uses prior input for old jobs and gives Codex an idle warning with no expiry estimate", () => {
    const legacy = { context: null, lastInputUsage: { at, tokens: 50_000 } };
    expect(resumeContext("codex", legacy, since(60))).toMatchObject({
      cache: "Cache expiry unknown",
      warning: null,
    });
    expect(resumeContext("codex", legacy, since(24 * 60))).toMatchObject({
      cache: "Cache expiry unknown",
      size: "Last reported input 50k tokens",
      warning: expect.stringContaining("last reported input was 50k tokens"),
    });
    expect(resumeContext("codex", { ...legacy, lastInputUsage: null }, since(24 * 60))?.warning).toBeNull();
  });
});
