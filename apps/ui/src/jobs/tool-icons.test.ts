import { describe, expect, it } from "vitest";
import { CATEGORY_ICON, toolIcon } from "./tool-icons";
import type { ToolCategory } from "./transcript";

const icon = (name: string, category: ToolCategory) => toolIcon({ name, category });

describe("the icon of a tool call", () => {
  it("follows the tool's own name before its category", () => {
    expect(icon("Grep", "search")).not.toBe(CATEGORY_ICON.search);
    expect(icon("Write", "edit")).not.toBe(icon("Edit", "edit"));
    expect(icon("Task", "other")).not.toBe(CATEGORY_ICON.other);
    expect(icon("TodoWrite", "think")).not.toBe(CATEGORY_ICON.think);
    expect(icon("WebSearch", "fetch")).not.toBe(icon("WebFetch", "fetch"));
  });

  it("reads a TurnPanel tool by its family however the harness spelled it", () => {
    const files = icon("files.read", "turnpanel");
    expect(icon("mcp__turnpanel__files_read", "turnpanel")).toBe(files);
    expect(icon("turnpanel_files_read", "turnpanel")).toBe(files);
    expect(files).not.toBe(CATEGORY_ICON.turnpanel);
    expect(icon("mcp__turnpanel__memory_save", "turnpanel")).not.toBe(files);
  });

  it("falls back to the category, a cube for unknown connected tools, then a wrench", () => {
    expect(icon("something_new", "search")).toBe(CATEGORY_ICON.search);
    expect(icon("mcp__atlas__lookup", "other")).not.toBe(CATEGORY_ICON.other);
    expect(icon("mystery", "other")).toBe(CATEGORY_ICON.other);
    expect(icon("", "other")).toBe(CATEGORY_ICON.other);
  });

  it("never returns nothing, even for a kind the registry doesn't know", () => {
    expect(icon("whatever", "nope" as ToolCategory)).toBe(CATEGORY_ICON.other);
    expect(icon("int_acme_lookup", "other")).toBeTruthy();
  });
});
