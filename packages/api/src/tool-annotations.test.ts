import { describe, expect, it } from "vitest";
import { findTool, TOOLS } from "./registry.js";
import { toolAnnotations } from "./tool.js";

describe("MCP annotations from the single tool registry", () => {
  it.each(TOOLS.map((t) => [t.name, t] as const))("gives %s complete, consistent hints", (_name, tool) => {
    const hints = toolAnnotations(tool);
    expect(Object.values(hints)).toHaveLength(4);
    expect(Object.values(hints).every((value) => typeof value === "boolean")).toBe(true);
    if (tool.annotations?.readOnlyHint ?? tool.access === "read") {
      expect(hints).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    } else {
      expect(hints.readOnlyHint).toBe(false);
    }
  });

  it.each([
    ["jobs.list", true, false, true],
    ["jobs.setTitle", false, false, true],
    ["jobs.start", false, false, false],
    ["files.write", false, true, true],
    ["tools.call", false, true, false],
    ["people.me", true, false, true],
    ["settings.get", true, false, true],
  ] as const)(
    "describes the effects of %s independently of access",
    (name, readOnlyHint, destructiveHint, idempotentHint) => {
      const tool = findTool(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      expect(toolAnnotations(tool)).toMatchObject({ readOnlyHint, destructiveHint, idempotentHint });
    },
  );

  it("retains remote hints and uses conservative defaults for unannotated mutations", () => {
    const base = findTool("jobs.send");
    if (!base) throw new Error("Missing jobs.send");
    expect(toolAnnotations(base)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(
      toolAnnotations({
        ...base,
        annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }),
    ).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});
