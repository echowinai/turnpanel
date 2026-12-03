import { findTool } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { uiTools } from "./tools";

describe("uiTools", () => {
  it("indexes each tool by its own registry name", () => {
    for (const [key, tool] of Object.entries(uiTools)) {
      expect(tool.name).toBe(key);
      expect(findTool(key)).toBe(tool);
    }
  });
});
