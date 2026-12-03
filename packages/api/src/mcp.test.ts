import { describe, expect, it } from "vitest";
import {
  capMcpResult,
  elicitationDefaults,
  elicitationFields,
  openableElicitationUrl,
  readMcpContent,
  richMcpResult,
  validateElicitation,
} from "./mcp.js";

describe("elicitation forms", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string", title: "Name", description: "As on the booking", maxLength: 20 },
      when: { type: "string", format: "date" },
      people: { type: "integer", minimum: 1, default: 2 },
      budget: { type: "number" },
      vip: { type: "boolean", default: false },
      size: { type: "string", enum: ["s", "m"], enumNames: ["Small", "Medium"] },
      room: { type: "string", oneOf: [{ const: "a", title: "Ash" }] },
      tags: { type: "array", items: { anyOf: [{ const: "x", title: "Extra" }] }, minItems: 1 },
      nested: { type: "object" },
    },
    required: ["name", "tags"],
  };

  it("reads every MCP field type, in the server's order, and keeps what it doesn't know as JSON", () => {
    const fields = elicitationFields(schema);
    expect(fields.map((f) => [f.name, f.type, f.required])).toEqual([
      ["name", "string", true],
      ["when", "string", false],
      ["people", "integer", false],
      ["budget", "number", false],
      ["vip", "boolean", false],
      ["size", "enum", false],
      ["room", "enum", false],
      ["tags", "multi_enum", true],
      ["nested", "json", false],
    ]);
    expect(fields[5]).toMatchObject({
      options: [
        { value: "s", label: "Small" },
        { value: "m", label: "Medium" },
      ],
    });
    expect(fields[6]).toMatchObject({ options: [{ value: "a", label: "Ash" }] });
    expect(elicitationDefaults(fields)).toEqual({ people: 2, vip: false });
    expect(elicitationFields(undefined)).toEqual([]);
  });

  it("validates as the server will, and leaves empty optional fields out", () => {
    const fields = elicitationFields(schema);
    expect(validateElicitation(fields, { name: "", tags: [] })).toEqual({
      ok: false,
      errors: { name: "Name is required.", tags: "tags is required." },
    });
    expect(
      validateElicitation(fields, { name: "Sam", when: "2026-13-45", people: "0", tags: ["x"], size: "xl" }),
    ).toMatchObject({
      ok: false,
      errors: {
        when: "when must be a date.",
        people: "people must be at least 1.",
        size: "Choose one of the options for size.",
      },
    });
    expect(
      validateElicitation(fields, {
        name: "Sam",
        people: "3",
        budget: "",
        vip: true,
        tags: ["x"],
        nested: '{"a":1}',
      }),
    ).toEqual({ ok: true, content: { name: "Sam", people: 3, vip: true, tags: ["x"], nested: { a: 1 } } });
  });

  it("opens only plain web addresses without credentials", () => {
    expect(openableElicitationUrl("https://pay.example.com/x")?.hostname).toBe("pay.example.com");
    expect(openableElicitationUrl("javascript:alert(1)")).toBeUndefined();
    expect(openableElicitationUrl("https://user:pw@pay.example.com/")).toBeUndefined();
    expect(openableElicitationUrl("not a url")).toBeUndefined();
  });
});

describe("tool results", () => {
  it("reads known blocks and keeps anything else as unknown", () => {
    expect(readMcpContent({ type: "text", text: "hi", annotations: { audience: ["user"] } })).toEqual({
      type: "text",
      text: "hi",
      annotations: { audience: ["user"] },
    });
    expect(readMcpContent({ type: "resource_link", uri: "file:///a.txt", name: "a" })).toMatchObject({
      type: "resource_link",
    });
    expect(readMcpContent({ type: "hologram", x: 1 })).toEqual({
      type: "unknown",
      raw: { type: "hologram", x: 1 },
    });
  });

  it("keeps a result only when it says more than text", () => {
    expect(richMcpResult({ content: [{ type: "text", text: "a" }] })).toBe(false);
    expect(richMcpResult({ content: [{ type: "text", text: "a" }], structuredContent: { a: 1 } })).toBe(true);
    expect(richMcpResult({ content: [{ type: "image", mimeType: "image/png", data: "" }] })).toBe(true);
  });

  it("cuts binary data past the limit to its size, keeping the rest", () => {
    const big = "A".repeat(4000);
    const capped = capMcpResult(
      {
        content: [
          { type: "text", text: "kept" },
          { type: "image", mimeType: "image/png", data: big },
          { type: "resource", resource: { uri: "file:///b", blob: big } },
        ],
        structuredContent: { ok: true },
      },
      1000,
    );
    expect(capped.content[0]).toEqual({ type: "text", text: "kept" });
    expect(capped.content[1]).toEqual({ type: "image", mimeType: "image/png", omittedBytes: 3000 });
    expect(capped.content[2]).toEqual({
      type: "resource",
      resource: { uri: "file:///b", omittedBytes: 3000 },
    });
    expect(capped.structuredContent).toEqual({ ok: true });
  });
});
