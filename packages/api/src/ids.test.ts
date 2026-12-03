import { describe, expect, it } from "vitest";
import { isId, newId } from "./ids.js";

describe("ids", () => {
  it("are prefixed ULIDs that sort by creation", async () => {
    const a = newId("job");
    await new Promise((r) => setTimeout(r, 2));
    const b = newId("job");
    expect(isId("job", a)).toBe(true);
    expect(isId("space", a)).toBe(false);
    expect(a < b).toBe(true);
  });
});
