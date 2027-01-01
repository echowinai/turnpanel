import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeAddon, startFakeAddon } from "../addon/testing/fake-addon.js";
import type { JobLaunch } from "../harnesses/types.js";
import { GiB } from "./testing/fakes.js";
import { type Harness, harness, NODE } from "./testing/harness.js";

let h: Harness;
let addon: FakeAddon;

beforeEach(async () => {
  addon = await startFakeAddon();
  h = await harness({ fakeAddon: addon });
});
afterEach(async () => {
  await h.close();
  await addon.close();
});

describe("the one picker (models.list)", () => {
  it("includes the providers the space may use, and filters by kind, capability and context", async () => {
    await h.models.providers.set(
      {
        name: "acme",
        kind: "openai_compatible",
        baseUrl: "https://llm.example.org/v1",
        apiKey: "sk-example-1",
        models: ["big-1", "big-2"],
      },
      "usr_sam",
    );
    await h.install("vision-8b", 5, { vision: true, context: 8192 });
    await h.install("text-8b", 5, { context: 65536 });
    const all = await h.models.service.list({ spaceId: "spc_alpha" });
    expect(all.items.map((m) => m.id).sort()).toEqual(["acme/big-1", "acme/big-2"]);
    expect((await h.models.service.list({ kind: "provider" })).items).toHaveLength(2);
    expect((await h.models.service.list({ capabilities: ["vision"] })).items.map((m) => m.name)).toEqual([]);
    expect((await h.models.service.list({ minContext: 32768 })).items.map((m) => m.name)).toEqual([]);
  });

  it("offers hosted models only where the account and the admins allow", async () => {
    expect((await h.models.service.list({ spaceId: "spc_alpha" })).hostedModels).toEqual({
      available: false,
      reason: "not_connected",
    });
    h.account.hosted = { available: false, reason: "limit_reached" };
    expect((await h.models.service.list({ spaceId: "spc_alpha" })).hostedModels).toEqual({
      available: false,
      reason: "limit_reached",
    });

    h.account.hosted = { available: true };
    h.account.token = "acct-token-example-1";
    const allowed = await h.models.service.list({ spaceId: "spc_alpha" });
    expect(allowed.hostedModels.available).toBe(true);
    expect(allowed.items.find((m) => m.id === "hosted/tp-large")).toMatchObject({
      kind: "hosted",
      state: "available",
      contextLength: 65536,
      capabilities: { tools: true },
    });

    expect(addon.calls("/v1/hosted/models")[0]?.account).toBe("acct-token-example-1");

    const otherSpace = await h.models.service.list({ spaceId: "spc_beta" });
    expect(otherSpace.hostedModels).toEqual({ available: false, reason: "space_not_allowed" });
    expect(otherSpace.items.some((m) => m.kind === "hosted")).toBe(false);
  });

  it("hides online providers in air-gapped mode but keeps an internal OpenAI-compatible endpoint", async () => {
    await h.close();
    h = await harness({ config: { TURNPANEL_AIR_GAP: "on" } });
    await h.models.providers.set(
      {
        name: "inhouse",
        kind: "openai_compatible",
        baseUrl: "http://llm.internal.example.org/v1",
        apiKey: "sk-example-1",
        models: ["m"],
      },
      "usr_sam",
    );
    await expect(
      h.models.providers.set(
        { name: "claude", kind: "anthropic", apiKey: "sk-ant-example", models: ["x"] },
        "usr_sam",
      ),
    ).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    expect((await h.models.service.list()).items.map((m) => m.id)).toEqual(["inhouse/m"]);
  });
});

describe("PiModels (the entries for pi's models.json)", () => {
  const job = (model?: string) => ({ spaceId: "spc_alpha", jobId: "job_one", model }) as unknown as JobLaunch;

  it("points every model at the cluster endpoint with the job token's variable, never a key", async () => {
    await h.install("qwen-8b", 5);
    await h.models.providers.set(
      {
        name: "acme",
        kind: "openai_compatible",
        baseUrl: "https://llm.example.org/v1",
        apiKey: "sk-example-secret-999",
        models: ["big-1"],
      },
      "usr_sam",
    );
    const piModels = h.models.piModels({ baseUrl: "http://models.turnpanel.internal/v1" });
    const providers = await piModels(job("local/qwen-8b"));
    expect(providers).toEqual([
      {
        id: "turnpanel",
        baseUrl: "http://models.turnpanel.internal/v1",
        api: "openai-completions",
        apiKeyEnv: "TURNPANEL_TOKEN",
        models: [{ id: "acme/big-1", name: "acme: big-1" }],
      },
    ]);
    expect(JSON.stringify(providers)).not.toContain("sk-example");
  });

  it("registers a custom model with its reasoning, vision, context, output limit and price", async () => {
    await h.models.providers.set(
      {
        name: "office",
        label: "Office vLLM",
        kind: "openai_compatible",
        baseUrl: "http://gpu-box.example.internal:8000/v1",
        models: [
          {
            id: "qwen3-32b",
            name: "Qwen3 32B",
            contextLength: 131072,
            maxOutputTokens: 16384,
            vision: true,
            reasoning: true,
            reasoningFormat: "think_tags",
            price: { inputPerMillion: 0.2, outputPerMillion: 0.6 },
          },
        ],
      },
      "usr_sam",
    );
    const [provider] = await h.models.piModels({ baseUrl: "http://models.turnpanel.internal/v1" })(
      job("office/qwen3-32b"),
    );
    expect(provider?.models).toEqual([
      {
        id: "office/qwen3-32b",
        name: "Office vLLM: Qwen3 32B",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 131072,
        maxTokens: 16384,
        cost: { input: 0.2, output: 0.6, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
    // Removing the provider takes the model out of the next job's list.
    await h.models.providers.remove("office", undefined);
    const [after] = await h.models.piModels({ baseUrl: "http://models.turnpanel.internal/v1" })(job());
    expect(after?.models).toEqual([]);
  });

  it("lists only models that can be used, and keeps the job's own model", async () => {
    await h.install("ready", 1);
    h.models.store.insertModel({
      nodeId: NODE,
      name: "downloading",
      source: "hf:example-org/x",
      bytes: GiB,
      contextLength: 0,
      capabilities: { vision: false, tools: false, reasoning: false },
      state: "downloading",
      keepLoaded: false,
      addedBy: null,
      details: { files: [] },
    });
    const piModels = h.models.piModels({ baseUrl: (j) => `http://127.0.0.1:7337/v1?job=${j.jobId}` });
    const [provider] = await piModels(job());
    expect(provider?.models.map((m) => m.id)).toEqual([]);
    expect(provider?.baseUrl).toBe("http://127.0.0.1:7337/v1?job=job_one");
  });
});

describe("the background model and the embedder", () => {
  it("runs the space's background model through the same routing", async () => {
    await h.install("qwen-8b", 5);
    let setting: string | undefined = "local/qwen-8b";
    const bg = h.models.backgroundModel("spc_alpha", () => setting);
    await expect(bg.complete("summarise this session")).rejects.toMatchObject({
      code: "not_found",
    });
    setting = undefined;
    await expect(bg.complete("x")).rejects.toThrow(/no background model/);
  });

  it("makes 384-dimension unit vectors on the node's embedding model, in order", async () => {
    await expect(h.models.embedder.embed(["alpha"])).rejects.toThrow(/no memory embedding model/);
    await h.install("mini-embed", 1, { embedding: true });
    const e = h.models.embedder;
    expect(e.dimension).toBe(384);
    expect(e.id).toBe("llama.cpp:mini-embed");
    const texts = Array.from({ length: 70 }, (_, i) => `memory number ${i}`);
    const vectors = await e.embed(texts);
    expect(vectors).toHaveLength(70);
    for (const v of vectors) {
      expect(v).toBeInstanceOf(Float32Array);
      expect(v).toHaveLength(384);
      expect(Math.hypot(...v)).toBeCloseTo(1, 4);
    }
    // The same text gives the same vector; different text differs.
    const [a, b] = await e.embed(["same", "same"]);
    expect(Array.from(a as Float32Array)).toEqual(Array.from(b as Float32Array));
    expect(Array.from(vectors[0] as Float32Array)).not.toEqual(Array.from(vectors[1] as Float32Array));
  });

  it("keeps the embedding model loaded", async () => {
    const row = await h.install("mini-embed", 1, { embedding: true });
    await h.models.manager.maintain();
    expect(h.models.manager.state(row.id).state).toBe("loaded");
  });
});

describe("Pi quick start", () => {
  it("keeps keyless inference in the chosen space and uses the job gateway", async () => {
    const [preset] = h.models.providers.presets();
    if (!preset) throw new Error("Missing keyless preset");
    expect(preset.name).toBe("pollinations");
    const spaceId = "spc_alpha";
    const saved = await h.models.providers.set(
      { ...preset, spaceId, models: [preset.model], clearKey: true },
      "usr_sam",
    );
    expect(saved.hasKey).toBe(false);
    const id = "pollinations/openai-fast";
    const upstream = await h.models.providers.upstream(id, spaceId);
    expect(upstream.headers.authorization).toBeUndefined();
    expect(upstream.model).toBe("openai-fast");
    await expect(h.models.providers.upstream(id, "spc_beta")).rejects.toThrow();
    const pi = h.models.piModels({ baseUrl: "http://models.example.org/v1" });
    const [provider] = await pi({ spaceId, model: id } as JobLaunch);
    expect(provider?.models).toContainEqual(expect.objectContaining({ id, maxTokens: 1500 }));
    expect(provider?.apiKeyEnv).toBe("TURNPANEL_TOKEN");
  });
  it("excludes public presets in air-gap mode, including OpenAI-compatible URLs", async () => {
    const choices = h.models.providers.presets();
    expect(choices.map((p) => p.name)).toEqual(["pollinations", "openrouter-free", "nvidia", "groq-oss"]);
    await h.close();
    h = await harness({ config: { TURNPANEL_AIR_GAP: "on" } });
    expect(h.models.providers.presets()).toEqual([]);
    for (const p of choices) {
      await expect(h.models.providers.set({ ...p, models: [p.model] }, "usr_sam")).rejects.toMatchObject({
        code: "unavailable_in_air_gap",
      });
      await expect(h.models.providers.discover({ baseUrl: p.baseUrl })).rejects.toMatchObject({
        code: "unavailable_in_air_gap",
      });
    }
  });
});
