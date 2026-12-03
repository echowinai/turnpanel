import { describe, expect, it } from "vitest";
import { CALLER_KINDS } from "./principal.js";
import { TOOLS } from "./registry.js";
import { ACCESS_CLASSES } from "./tool.js";

describe("the tool registry", () => {
  it("has unique tool names", () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives every tool an explicit exposure for every caller kind", () => {
    for (const tool of TOOLS) {
      for (const kind of CALLER_KINDS) {
        expect(typeof tool.exposure[kind], `${tool.name} exposure.${kind}`).toBe("boolean");
      }
    }
  });

  it("classifies every tool with a known access class", () => {
    for (const tool of TOOLS) expect(ACCESS_CLASSES).toContain(tool.access);
  });

  it("describes every tool", () => {
    for (const tool of TOOLS) expect(tool.description.length, tool.name).toBeGreaterThan(10);
  });

  it("only allow-lists audit fields that exist in the input", () => {
    for (const tool of TOOLS) {
      const shape = (tool.input as unknown as { shape?: Record<string, unknown> }).shape ?? {};
      for (const field of tool.auditInput ?? [])
        expect(Object.keys(shape), `${tool.name}.${field}`).toContain(field);
    }
  });
});
