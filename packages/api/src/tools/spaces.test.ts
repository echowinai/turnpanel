import { describe, expect, it } from "vitest";
import { SPACE_ICON_MAX, spacesCreate, spacesUpdate } from "./spaces.js";

// England's flag (a tag sequence), a ZWJ family and the longest toned kiss.
const ENGLAND = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";
const KISS_TONED = "\u{1F469}\u{1F3FD}‍❤️‍\u{1F48B}‍\u{1F468}\u{1F3FF}";

describe("space icons", () => {
  it.each([ENGLAND, FAMILY, KISS_TONED, "1️⃣"])("accept a long emoji sequence on create and update", (icon) => {
    expect(spacesCreate.input.safeParse({ name: "Ops", icon }).success).toBe(true);
    expect(spacesUpdate.input.safeParse({ icon }).success).toBe(true);
  });

  it("keeps a sane cap and still clears with null", () => {
    expect(spacesUpdate.input.safeParse({ icon: "x".repeat(SPACE_ICON_MAX + 1) }).success).toBe(false);
    expect(spacesUpdate.input.safeParse({ icon: null }).success).toBe(true);
  });
});
