import { describe, expect, it } from "vitest";
import type { ModelEntry } from "../models/availability";
import { activeFilterCount, NO_FILTERS, passesModelFilters, repoHasCapability, sizeClass } from "./filters";

const GB = 1024 ** 3;
const model = (over: Partial<ModelEntry>): ModelEntry => ({
  id: "local/x",
  name: "x",
  kind: "local",
  alsoOn: [],
  state: "on_disk",
  capabilities: { vision: false, tools: false, reasoning: false },
  ...over,
});

describe("model filters", () => {
  it("sorts sizes into small, medium and large", () => {
    expect(sizeClass(2 * GB)).toBe("small");
    expect(sizeClass(8 * GB)).toBe("medium");
    expect(sizeClass(30 * GB)).toBe("large");
  });

  it("counts the filters that are on", () => {
    expect(activeFilterCount(NO_FILTERS)).toBe(0);
    expect(activeFilterCount({ capability: "vision", size: "any", fit: "fits" })).toBe(2);
  });

  it("keeps a model only if it has the capability, the size and fits", () => {
    const seer = model({ capabilities: { vision: true, tools: false, reasoning: false }, bytes: 3 * GB });
    expect(passesModelFilters({ ...NO_FILTERS, capability: "vision" }, seer)).toBe(true);
    expect(passesModelFilters({ ...NO_FILTERS, capability: "reasoning" }, seer)).toBe(false);
    expect(passesModelFilters({ ...NO_FILTERS, size: "large" }, seer)).toBe(false);
    const big = model({
      bytes: 40 * GB,
      fit: { verdict: "too_big", needBytes: 1, availableBytes: 0, message: "" },
    });
    expect(passesModelFilters({ ...NO_FILTERS, fit: "fits" }, big)).toBe(false);
    expect(passesModelFilters(NO_FILTERS, big)).toBe(true);
  });

  it("reads a repository's vision hint from its tags and does not guess the rest", () => {
    expect(repoHasCapability(["gguf", "image-text-to-text"], "vision")).toBe(true);
    expect(repoHasCapability(["gguf"], "vision")).toBe(false);
    expect(repoHasCapability(["gguf"], "any")).toBe(true);
  });
});
