import { describe, expect, it } from "vitest";
import { DIRECTOR_QUIET_MARKER, withoutQuietMarker } from "./tools/director.js";

describe("Director's quiet marker", () => {
  it("leaves out a reply that is only the marker", () => {
    expect(withoutQuietMarker(DIRECTOR_QUIET_MARKER)).toBe("");
    expect(withoutQuietMarker("  [Quiet]\n")).toBe("");
  });

  it("keeps the words before it, and text that doesn't end with it", () => {
    expect(withoutQuietMarker("Done. [quiet]")).toBe("Done.");
    expect(withoutQuietMarker("Use [quiet] mode for this.")).toBe("Use [quiet] mode for this.");
  });

  it("holds back what could still become the marker while a reply streams, and nothing once complete", () => {
    expect(withoutQuietMarker("Done. [qu", false)).toBe("Done.");
    expect(withoutQuietMarker("Done. [qu", true)).toBe("Done. [qu");
    expect(withoutQuietMarker("Item [x", false)).toBe("Item [x");
  });
});
