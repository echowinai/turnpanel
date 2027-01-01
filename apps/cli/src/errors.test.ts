import { ERROR_CODES } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { EXIT, exitCodeFor } from "./errors.js";

describe("exit codes", () => {
  it("maps every API error code", () => {
    const expected: Record<string, number> = {
      unauthenticated: EXIT.notSignedIn,
      forbidden: EXIT.notSignedIn,
      space_offline: EXIT.unavailable,
      vm_restarting: EXIT.unavailable,
      unavailable: EXIT.unavailable,
      unavailable_in_air_gap: EXIT.unavailable,
      rate_limited: EXIT.rateLimited,
      not_found: EXIT.toolError,
      invalid_input: EXIT.toolError,
      conflict: EXIT.toolError,
      quota_exceeded: EXIT.toolError,
      confirmation_pending: EXIT.toolError,
      internal: EXIT.toolError,
    };
    for (const code of ERROR_CODES) expect(exitCodeFor(code), code).toBe(expected[code]);
    expect(EXIT).toMatchObject({
      ok: 0,
      toolError: 1,
      usage: 2,
      notSignedIn: 3,
      unavailable: 4,
      rateLimited: 5,
    });
  });
});
