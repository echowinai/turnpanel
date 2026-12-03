import { describe, expect, it, vi } from "vitest";
import { titleModelFor } from "./titles.js";

describe("titleModelFor", () => {
  const run = async (o: Partial<Parameters<typeof titleModelFor>[0]>) => {
    const complete = vi.fn(async (model: string) => `used ${model}`);
    const model = titleModelFor({
      job: { harness: "claude-code", model: "default" },
      loadedModel: async () => undefined,
      complete,
      ...o,
    });
    return model.complete("name this");
  };

  it("prefers the space's background model, then its default model", async () => {
    expect(await run({ backgroundModel: "local/small", defaultModel: "local/big" })).toBe("used local/small");
    expect(await run({ defaultModel: "local/big" })).toBe("used local/big");
  });

  it("uses a pi job's own model, never another harness's", async () => {
    expect(await run({ job: { harness: "pi", model: "local/qwen" } })).toBe("used local/qwen");
    expect(await run({ loadedModel: async () => "local/loaded" })).toBe("used local/loaded");
  });

  it("fails, leaving the title as it is, when no model is ready", async () => {
    await expect(run({})).rejects.toThrow(/No model/);
  });
});
