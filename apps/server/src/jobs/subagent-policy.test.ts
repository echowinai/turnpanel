import { describe, expect, it } from "vitest";
import { modelIdFor } from "./subagent-policy.js";

describe("modelIdFor", () => {
  const claude = [
    { id: "default", name: "Default (recommended)" },
    { id: "claude-fable-5-2", name: "Fable 5.2" },
    { id: "claude-fable-5", name: "Fable 5" },
    { id: "claude-opus-5-5", name: "Opus 5.5" },
  ];

  it("finds a model by its name, typed any way", () => {
    for (const typed of ["Fable 5.2", "fable 5.2", "fable-5.2", "FABLE5.2", "claude fable 5.2"])
      expect(modelIdFor(typed, claude)).toBe("claude-fable-5-2");
    expect(modelIdFor("fable 5", claude)).toBe("claude-fable-5");
  });

  it("finds a provider's model by the last part of its id", () => {
    const pi = [{ id: "openrouter/x-ai/grok-4.7", name: "Grok 4.7 (OpenRouter)" }];
    expect(modelIdFor("grok 4.7", pi)).toBe("openrouter/x-ai/grok-4.7");
  });

  it("leaves an exact id, an unknown name, or several matches as they are", () => {
    expect(modelIdFor("claude-fable-5-2", claude)).toBeUndefined();
    expect(modelIdFor("opus", claude)).toBeUndefined();
    expect(modelIdFor("--", claude)).toBeUndefined();
    const twice = [
      { id: "openrouter/x-ai/grok-4.7", name: "Grok" },
      { id: "xai/grok-4.7", name: "Grok" },
    ];
    expect(modelIdFor("grok 4.7", twice)).toBeUndefined();
  });
});
