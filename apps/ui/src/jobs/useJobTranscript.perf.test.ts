import { jobEvent } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { parseJobStreamEvent } from "./useJobTranscript";

describe("parseJobStreamEvent fast path", () => {
  const base = {
    id: "evt_1",
    jobId: "job_1",
    spaceId: "spc_1",
    seq: 42,
    at: "2026-11-19T00:00:00.000Z",
  };

  it("matches jobEvent.safeParse for valid message.delta and thinking.delta events", () => {
    const cases = [
      { ...base, kind: "message.delta", data: { messageId: "m1", text: "Hello" } },
      { ...base, turnId: "t1", kind: "message.delta", data: { messageId: "m1", text: "" } },
      { ...base, trimmed: true as const, kind: "thinking.delta", data: { messageId: "th1", text: "Hmm" } },
    ];
    for (const raw of cases) {
      const zod = jobEvent.safeParse(raw);
      expect(zod.success).toBe(true);
      expect(parseJobStreamEvent(raw)).toEqual(zod.success ? zod.data : null);
    }
  });

  it("rejects malformed delta events just like jobEvent.safeParse", () => {
    const invalid = [
      { ...base, kind: "message.delta", data: { text: "missing messageId" } },
      { ...base, kind: "thinking.delta", data: { messageId: "m1", text: 123 } },
      { ...base, seq: 0, kind: "message.delta", data: { messageId: "m1", text: "bad seq" } },
      { ...base, seq: 1.5, kind: "message.delta", data: { messageId: "m1", text: "float seq" } },
      { ...base, turnId: 99, kind: "message.delta", data: { messageId: "m1", text: "bad turnId" } },
      { ...base, trimmed: false, kind: "message.delta", data: { messageId: "m1", text: "bad trimmed" } },
      null,
      "not an object",
    ];
    for (const raw of invalid) {
      expect(jobEvent.safeParse(raw).success).toBe(false);
      expect(parseJobStreamEvent(raw)).toBeNull();
    }
  });

  it("falls back to jobEvent.safeParse for non-delta event kinds", () => {
    const raw = { ...base, kind: "turn.ended", data: { outcome: "done" } };
    const zod = jobEvent.safeParse(raw);
    expect(zod.success).toBe(true);
    expect(parseJobStreamEvent(raw)).toEqual(zod.success ? zod.data : null);
  });
});
