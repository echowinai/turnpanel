import { describe, expect, it } from "vitest";
import { classifyFailure } from "../acp/claude-sdk.js";
import { parseResetTime } from "./reset-time.js";

const now = Date.parse("2026-11-04T20:34:00Z");
describe("usage reset wall clocks", () => {
  it.each([
    ["9pm (UTC)", "2026-11-04T21:00:00.000Z"],
    ["12am (UTC)", "2026-11-05T00:00:00.000Z"],
    ["12pm (UTC)", "2026-11-05T12:00:00.000Z"],
    ["21:15 (UTC)", "2026-11-04T21:15:00.000Z"],
    ["9pm (America/New_York)", "2026-11-05T02:00:00.000Z"],
    ["9pm (Asia/Kathmandu)", "2026-11-05T15:15:00.000Z"],
  ])("parses %s independently of the server zone", (clock, expected) => {
    expect(parseResetTime(`You've hit your session limit · resets ${clock}`, now)).toBe(expected);
  });
  it("rejects malformed times and unknown zones", () => {
    for (const time of ["25:00 (UTC)", "9:99pm (UTC)", "9pm (Mars/Olympus)", "0pm (UTC)", "9pm"])
      expect(parseResetTime(`resets ${time}`, now)).toBeUndefined();
  });
  it("keeps structured resets authoritative and does not classify unrelated failures as usage", () => {
    const result = { result: "You've hit your session limit · resets 9pm (UTC)" };
    expect(classifyFailure("rate_limit", result, undefined, now)).toMatchObject({
      code: "rate_limited",
      resetsAt: "2026-11-04T21:00:00.000Z",
    });
    expect(classifyFailure("rate_limit", result, "2026-11-05T00:00:00Z", now).resetsAt).toBe(
      "2026-11-05T00:00:00Z",
    );
    expect(classifyFailure("invalid_request", result, undefined, now).code).toBe("invalid_request");
  });
});
