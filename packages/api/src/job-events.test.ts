import { describe, expect, it } from "vitest";
import { jobEvent, parseJobEventDraft } from "./job-events.js";

describe("job events", () => {
  it("accepts a well-formed event and checks its data against its kind", () => {
    const base = { id: "evt_1", jobId: "job_1", spaceId: "spc_1", seq: 1, at: "2026-10-25T00:00:00.000Z" };
    expect(
      jobEvent.safeParse({ ...base, kind: "message.delta", data: { messageId: "m", text: "hi" } }).success,
    ).toBe(true);
    expect(jobEvent.safeParse({ ...base, kind: "message.delta", data: { text: "hi" } }).success).toBe(false);
  });

  it("refuses unknown kinds from adapters", () => {
    expect(() => parseJobEventDraft({ kind: "made.up", data: {} })).toThrow(/Unknown job event kind/);
  });
});
