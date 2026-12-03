import { describe, expect, it } from "vitest";
import { parseCapability } from "./manifest.js";

describe("parseCapability", () => {
  it("asks for no capability to open links, and says so", () => {
    const parsed = parseCapability("links:https://docs.example.org");
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.message).toMatch(/without a capability/);
    expect(parseCapability("net:https://docs.example.org").ok).toBe(true);
  });
});
