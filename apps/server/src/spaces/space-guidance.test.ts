import { describe, expect, it } from "vitest";
import { spaceGuidance } from "./space-contexts.js";

describe("the space's instruction files at a job's start", () => {
  it("gives them under their paths in /space, the memory index included", () => {
    const [block] = spaceGuidance([
      { file: "AGENTS.md", text: "Reply in British English." },
      { file: "memory/MEMORY.md", text: "- Garden shop prices (memory/garden-prices.md)" },
    ]);
    expect(block).toMatch(/^This space's instruction files \(in \/space\)/);
    expect(block).toContain("/space/AGENTS.md:\n\nReply in British English.");
    expect(block).toContain("/space/memory/MEMORY.md:\n\n- Garden shop prices");
  });

  it("adds nothing when the space has none", () => {
    expect(spaceGuidance([])).toEqual([]);
  });
});
