import { describe, expect, it } from "vitest";
import { longContextWarning, sizeFromName } from "./long-context";

const local = (over: Record<string, unknown> = {}) => ({
  kind: "local" as const,
  name: "qwen3-8b",
  ...over,
});

describe("the long-context caution", () => {
  it("reads the size from a model's name", () => {
    expect(sizeFromName("gemma-2-2b-it")).toBe(2);
    expect(sizeFromName("qwen3-30b-a3b")).toBe(30);
    expect(sizeFromName("mistral")).toBeUndefined();
  });

  it("says nothing for a short thread or a model with no reason to worry", () => {
    expect(longContextWarning(local({ name: "gemma-2b" }), 3)).toBeNull();
    expect(longContextWarning(local({ name: "qwen3-32b", quantisation: "Q4_K_M" }), 40)).toBeNull();
  });

  it("warns for a small, a heavily compressed or a short-memory local model once the thread is long", () => {
    expect(longContextWarning(local({ name: "gemma-2b" }), 10)).toMatch(/small model/);
    expect(longContextWarning(local({ name: "qwen3-32b", quantisation: "Q2_K" }), 10)).toMatch(/compressed/);
    expect(longContextWarning(local({ name: "qwen3-32b", contextLength: 4096 }), 10)).toMatch(/4,096 tokens/);
  });

  it("does not judge online models or an unknown model", () => {
    expect(longContextWarning({ kind: "provider", name: "tiny-1b" }, 50)).toBeNull();
    expect(longContextWarning(undefined, 50)).toBeNull();
  });
});
