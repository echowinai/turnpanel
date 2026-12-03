import { describe, expect, it } from "vitest";
import { chooseJobModel, type UsableModel } from "./job-model.js";

const items: UsableModel[] = [
  { id: "local/tiny-chat", kind: "local" },
  { id: "custom-endpoint/tiny-chat", kind: "provider" },
  { id: "openrouter/openai/gpt-6-sol", kind: "provider" },
  { id: "model-cm_1/deepseek-v4-flash-0731", kind: "provider" },
  { id: "hosted/turnpanel-free", kind: "hosted" },
];

describe("the model a job continues on", () => {
  it("keeps a model the space has, and a job without one", () => {
    expect(chooseJobModel("openrouter/openai/gpt-6-sol", items)).toEqual({ kind: "keep" });
    expect(chooseJobModel(null, items)).toEqual({ kind: "keep" });
  });

  it("finds the model a v1 id named, preferring a local copy", () => {
    expect(chooseJobModel("tiny-chat", items)).toEqual({
      kind: "match",
      from: "tiny-chat",
      to: "local/tiny-chat",
    });
    expect(chooseJobModel("openai/gpt-6-sol", items)).toMatchObject({ to: "openrouter/openai/gpt-6-sol" });
    expect(chooseJobModel("deepseek-v4-flash-0731", items)).toMatchObject({
      to: "model-cm_1/deepseek-v4-flash-0731",
    });
    expect(chooseJobModel("turnpanel-free", items)).toMatchObject({ to: "hosted/turnpanel-free" });
    expect(chooseJobModel("Tiny Chat.gguf", [{ id: "local/Tiny-Chat", kind: "local" }])).toMatchObject({
      to: "local/Tiny-Chat",
    });
  });

  it("falls back to the space's default model, and only to one the space has", () => {
    expect(chooseJobModel("gpt-6-astra", items, "local/tiny-chat")).toEqual({
      kind: "fallback",
      from: "gpt-6-astra",
      to: "local/tiny-chat",
    });
    expect(chooseJobModel("gpt-6-astra", items, "local/gone")).toEqual({
      kind: "missing",
      from: "gpt-6-astra",
    });
    expect(chooseJobModel("gpt-6-astra", items)).toEqual({ kind: "missing", from: "gpt-6-astra" });
  });
});
