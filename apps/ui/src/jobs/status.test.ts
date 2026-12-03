import { describe, expect, it } from "vitest";
import { mayAnswer, statusLook, waitingFor } from "./status";

describe("usage pause presentation", () => {
  it("uses words and formats the reset in the viewer's time zone", () => {
    const resumesAt = "2026-11-04T21:00:00.000Z";
    const local = new Date(resumesAt).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    expect(statusLook({ status: "paused_usage_limit", resumesAt })).toMatchObject({
      word: `Paused: usage limit, resumes ${local}`,
      dot: "none",
    });
  });
  it("still explains pauses when no reset is known", () => {
    expect(statusLook({ status: "paused_usage_limit" }).word).toBe("Paused: usage limit");
    expect(statusLook({ status: "paused_usage_limit", resumesAt: "invalid" }).word).toBe(
      "Paused: usage limit",
    );
  });
});

describe("who a waiting job waits for", () => {
  const sam = { personId: "usr_sam", spaceAdmin: true };
  const priya = { personId: "usr_priya", spaceAdmin: false };
  const theirs = { status: "waiting" as const, ownerId: "usr_nishan" };
  const space = { status: "waiting" as const, ownerId: "space" };

  it("needs you only when you may answer: your own job, or a space job for an admin", () => {
    expect(mayAnswer({ ownerId: "usr_sam" }, sam)).toBe(true);
    expect(mayAnswer(theirs, sam)).toBe(false);
    expect(mayAnswer(space, sam)).toBe(true);
    expect(mayAnswer(space, priya)).toBe(false);
    expect(waitingFor({ status: "waiting", ownerId: "usr_sam" }, sam, "Sam Rivera")).toBeUndefined();
    expect(waitingFor({ ...theirs, status: "running" }, sam, "Nishan Kc")).toBeUndefined();
  });

  it("names the person, even for an admin, and says so quietly", () => {
    expect(waitingFor(theirs, sam, "Nishan Kc")).toBe("Nishan");
    expect(waitingFor(theirs, sam, undefined)).toBe("its owner");
    expect(waitingFor(space, priya, undefined)).toBe("a space admin");
    expect(statusLook({ status: "waiting" }, "Nishan")).toEqual({
      word: "Waiting for Nishan",
      rank: 1,
      dot: "none",
    });
    expect(statusLook({ status: "waiting" }).word).toBe("Needs you");
  });
});
