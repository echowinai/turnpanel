import type { AnyTool } from "@turnpanel/api";
import { modelTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, session } from "../testing/fakes.js";
import { parseModelList } from "./providers.js";
import { fakeUpstream, mapFetch } from "./testing/fakes.js";
import { type Harness, harness, JOB } from "./testing/harness.js";
import { registerModelTools } from "./tools.js";

const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .space("spc_alpha")
  .space("spc_beta")
  .member("usr_sam", "spc_alpha", "admin")
  .member("usr_priya", "spc_alpha", "member");

let h: Harness;
let upstream: Awaited<ReturnType<typeof fakeUpstream>>;
let registry: ToolRegistry;

beforeEach(async () => {
  upstream = await fakeUpstream();
  h = await harness({ fetch: mapFetch({ "https://llm.example.org": upstream.url }) });
  registry = new ToolRegistry(
    new Broker(facts),
    h.audit,
    (Object.values(modelTools) as unknown[]).filter(
      (t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  registerModelTools(
    registry,
    h.models.toolDeps({
      spaceUsage: () => [],
      mayAccessSpace: (person, space) => facts.membershipRole(person, space) !== undefined,
      isWorkspaceAdmin: (person) => facts.workspaceRole(person) === "admin",
    }),
  );
});
afterEach(async () => {
  await h?.close();
  await upstream?.close();
});

const admin = session("usr_sam");
const member = session("usr_priya");
const call = (who: ReturnType<typeof session>, tool: string, input: unknown = {}) =>
  registry.call({ principal: who, tool, input });
const chat = (body: Record<string, unknown>, headers: Record<string, string> = JOB) =>
  h.app.request("/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(body) });
const BASE = "https://llm.example.org/v1";

describe("discovering a provider's models", () => {
  it("reads OpenAI's, OpenRouter's, vLLM's, llama.cpp's and Together's lists", () => {
    expect(parseModelList({ object: "list", data: [{ id: "gpt-x", object: "model" }] })).toEqual([
      expect.objectContaining({ id: "gpt-x", tools: true, vision: false, reasoning: false }),
    ]);
    const [router] =
      parseModelList({
        data: [
          {
            id: "example/vision-r1",
            name: "Example: Vision R1",
            context_length: 200000,
            top_provider: { max_completion_tokens: 32000 },
            architecture: { input_modalities: ["text", "image"] },
            supported_parameters: ["tools", "reasoning", "max_tokens"],
            pricing: { prompt: "0.000003", completion: "0.000015" },
          },
        ],
      }) ?? [];
    expect(router).toMatchObject({
      id: "example/vision-r1",
      name: "Example: Vision R1",
      contextLength: 200000,
      maxOutputTokens: 32000,
      tools: true,
      vision: true,
      reasoning: true,
      reasoningFormat: "reasoning",
      price: { inputPerMillion: 3, outputPerMillion: 15 },
    });
    expect(parseModelList({ data: [{ id: "q", max_model_len: 32768 }] })?.[0]?.contextLength).toBe(32768);
    expect(
      parseModelList({ data: [{ id: "g.gguf", meta: { n_ctx_train: 4096 } }] })?.[0]?.contextLength,
    ).toBe(4096);
    expect(
      parseModelList([{ id: "t", context_length: 8192, pricing: { input: 0.88, output: 0.88 } }])?.[0]?.price,
    ).toEqual({ inputPerMillion: 0.88, outputPerMillion: 0.88 });
    expect(parseModelList({ hello: "world" })).toBeUndefined();
  });

  it("asks GET /models with the draft's key, before anything is saved", async () => {
    const found = (await call(admin, "providers.discover", {
      baseUrl: BASE,
      apiKey: "sk-example-draft-1",
    })) as {
      models: { id: string; name?: string; contextLength?: number }[];
    };
    expect(found.models).toEqual([
      expect.objectContaining({ id: "tp-large", name: "TurnPanel Large", contextLength: 65536 }),
    ]);
    expect(upstream.requests[0]).toMatchObject({
      path: "/v1/models",
      authorization: "Bearer sk-example-draft-1",
    });
    expect(JSON.stringify(h.audit.events)).not.toContain("sk-example-draft");
  });

  it("uses the saved key when an admin edits a provider without typing it again", async () => {
    await call(admin, "providers.set", {
      name: "acme",
      kind: "openai_compatible",
      baseUrl: BASE,
      apiKey: "sk-example-saved-2",
    });
    await call(admin, "providers.discover", { name: "acme", baseUrl: BASE });
    expect(upstream.requests.at(-1)?.authorization).toBe("Bearer sk-example-saved-2");
  });

  it("explains an address that answers with something else, and hides the key in errors", async () => {
    await expect(call(admin, "providers.discover", { baseUrl: BASE, apiKey: "sk-wrong" })).rejects.toThrow(
      /refused the key \(401\)/,
    );
    await expect(
      call(admin, "providers.discover", { baseUrl: BASE, apiKey: "sk-wrong" }),
    ).rejects.not.toThrow(/sk-wrong/);
    await expect(call(admin, "providers.discover", { baseUrl: "http://127.0.0.1:1/v1" })).rejects.toThrow(
      /Couldn't reach/,
    );
  });

  it("is for organization admins", async () => {
    await expect(call(member, "providers.discover", { baseUrl: BASE })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(member, "providers.test", { baseUrl: BASE, model: "m" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("testing the connection", () => {
  it("runs a tiny chat and a tool call, with how long each took", async () => {
    const r = (await call(admin, "providers.test", { baseUrl: BASE, model: "big-1", tools: true })) as {
      ok: boolean;
      chat: { ok: boolean; latencyMs: number };
      tools: { ok: boolean };
    };
    expect(r.ok).toBe(true);
    expect(r.chat).toMatchObject({ ok: true, latencyMs: expect.any(Number) });
    expect(r.tools.ok).toBe(true);
    expect(upstream.requests.map((q) => q.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
    expect(upstream.requests[1]?.body.tools).toBeDefined();
  });

  it("says plainly what went wrong: a refused key, an unknown model, a wrong address", async () => {
    const key = (await call(admin, "providers.test", { baseUrl: BASE, apiKey: "sk-wrong", model: "m" })) as {
      ok: boolean;
      chat: { error: string };
    };
    expect(key.ok).toBe(false);
    expect(key.chat.error).toMatch(/refused the key/);
    expect(key.chat.error).not.toContain("sk-wrong");
    const ghost = (await call(admin, "providers.test", { baseUrl: BASE, model: "ghost" })) as {
      chat: { error: string };
    };
    expect(ghost.chat.error).toMatch(/doesn't serve the model ghost/);
    const down = (await call(admin, "providers.test", { baseUrl: "http://127.0.0.1:1/v1", model: "m" })) as {
      chat: { ok: boolean; error: string };
    };
    expect(down.chat).toMatchObject({ ok: false, error: expect.stringMatching(/Couldn't reach/) });
  });
});

describe("keys, secret headers and who may use a provider", () => {
  it("needs no key for a local server, and sends none", async () => {
    const info = (await call(admin, "providers.set", {
      name: "local-vllm",
      kind: "openai_compatible",
      baseUrl: BASE,
      models: ["qwen3"],
    })) as { hasKey: boolean };
    expect(info.hasKey).toBe(false);
    expect(
      (await chat({ model: "local-vllm/qwen3", messages: [{ role: "user", content: "hi" }] })).status,
    ).toBe(200);
    expect(upstream.requests[0]?.authorization).toBeUndefined();
  });

  it("keeps secret headers with the secrets, never in the list, the audit or the answer, and sends them", async () => {
    await call(admin, "providers.set", {
      name: "gateway",
      kind: "openai_compatible",
      baseUrl: BASE,
      apiKey: "sk-example-key-3",
      models: ["m"],
      headers: [
        { name: "HTTP-Referer", value: "https://office.example.org" },
        { name: "X-Project-Token", value: "proj-secret-777", secret: true },
      ],
    });
    expect(h.secrets.values.get("workspace:models.provider.gateway.header.x-project-token")).toBe(
      "proj-secret-777",
    );
    const list = (await call(admin, "providers.list")) as { items: { headers: unknown[] }[] };
    expect(list.items[0]?.headers).toEqual([
      { name: "HTTP-Referer", secret: false, value: "https://office.example.org", hasValue: true },
      { name: "X-Project-Token", secret: true, hasValue: true },
    ]);
    const shown = JSON.stringify([list, h.audit.events]);
    expect(shown).not.toContain("proj-secret");
    expect(shown).not.toContain("sk-example-key");

    const res = await chat({ model: "gateway/m", messages: [{ role: "user", content: "hi" }] });
    const text = await res.text();
    expect(text).not.toContain("proj-secret");
    expect(upstream.requests.at(-1)?.headers["x-project-token"]).toBe("proj-secret-777");
    expect(upstream.requests.at(-1)?.headers["http-referer"]).toBe("https://office.example.org");

    // Saving again without the value keeps it; removing the provider deletes every secret it had.
    await call(admin, "providers.set", {
      name: "gateway",
      kind: "openai_compatible",
      baseUrl: BASE,
      models: ["m"],
      headers: [{ name: "X-Project-Token", secret: true }],
    });
    expect(h.secrets.values.get("workspace:models.provider.gateway.header.x-project-token")).toBe(
      "proj-secret-777",
    );
    await call(admin, "providers.remove", { name: "gateway" });
    expect(h.secrets.values.size).toBe(0);
  });

  it("refuses headers TurnPanel sets itself", async () => {
    await expect(
      call(admin, "providers.set", {
        name: "x",
        kind: "openai_compatible",
        baseUrl: BASE,
        models: [],
        headers: [{ name: "Authorization", value: "Bearer nope" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("hides a provider's error text that echoes the key", async () => {
    await call(admin, "providers.set", {
      name: "wrong",
      kind: "openai_compatible",
      baseUrl: BASE,
      apiKey: "sk-wrong",
      models: ["m"],
    });
    const res = await chat({ model: "wrong/m", messages: [] });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("sk-wrong");
  });

  it("offers an organization provider only to the spaces it is for", async () => {
    await call(admin, "providers.set", {
      name: "team",
      kind: "openai_compatible",
      baseUrl: BASE,
      models: ["m"],
      allowedSpaces: ["spc_beta"],
    });
    const alpha = (await h.models.service.list({ spaceId: "spc_alpha" })).items.map((m) => m.id);
    const beta = (await h.models.service.list({ spaceId: "spc_beta" })).items.map((m) => m.id);
    expect(alpha).toEqual([]);
    expect(beta).toEqual(["team/m"]);
    expect((await chat({ model: "team/m", messages: [] })).status).toBe(404);
  });

  it("tells a job plainly when its model's provider was removed", async () => {
    await call(admin, "providers.set", {
      name: "gone",
      kind: "openai_compatible",
      baseUrl: BASE,
      models: ["m"],
    });
    await call(admin, "providers.remove", { name: "gone" });
    expect((await h.models.service.list({ spaceId: "spc_alpha" })).items).toEqual([]);
    const res = await chat({ model: "gone/m", messages: [] });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /provider may have been removed/,
    );
  });
});

describe("custom models in the picker and through the endpoint", () => {
  const office = {
    name: "office",
    label: "Office vLLM",
    kind: "openai_compatible",
    baseUrl: BASE,
    models: [
      {
        id: "qwen3",
        name: "Qwen3",
        contextLength: 32768,
        maxOutputTokens: 4096,
        tools: true,
        vision: true,
        reasoning: true,
        reasoningFormat: "reasoning_effort",
        price: { inputPerMillion: 1, outputPerMillion: 2 },
      },
      { id: "plain", tools: false, streaming: false, systemRole: false },
    ],
  };

  it("shows each model with its provider's label, capabilities, limits and price", async () => {
    await call(admin, "providers.set", office);
    const { items } = await h.models.service.list({ spaceId: "spc_alpha" });
    expect(items).toEqual([
      expect.objectContaining({
        id: "office/qwen3",
        name: "Qwen3",
        kind: "provider",
        provider: "office",
        providerLabel: "Office vLLM",
        contextLength: 32768,
        maxOutputTokens: 4096,
        capabilities: { tools: true, vision: true, reasoning: true },
        price: { inputPerMillion: 1, outputPerMillion: 2 },
      }),
      expect.objectContaining({
        id: "office/plain",
        capabilities: { tools: false, vision: false, reasoning: false },
      }),
    ]);
    expect(
      (await h.models.service.list({ spaceId: "spc_alpha", capabilities: ["vision"] })).items,
    ).toHaveLength(1);
  });

  it("fits requests to the model: output limit, reasoning, no system role, no tools", async () => {
    await call(admin, "providers.set", office);
    await chat({ model: "office/qwen3", max_tokens: 50_000, reasoning_effort: "low", messages: [] });
    expect(upstream.requests.at(-1)?.body).toMatchObject({
      model: "qwen3",
      max_tokens: 4096,
      reasoning_effort: "low",
    });
    await chat({
      model: "office/plain",
      tools: [{ type: "function", function: { name: "f" } }],
      messages: [
        { role: "system", content: "Rules." },
        { role: "user", content: "Hi" },
      ],
    });
    const sent = upstream.requests.at(-1)?.body as Record<string, unknown>;
    expect(sent.tools).toBeUndefined();
    expect(sent.messages).toEqual([{ role: "user", content: "Rules.\n\nHi" }]);
  });

  it("streams for a server that can't, from its whole answer", async () => {
    await call(admin, "providers.set", office);
    const res = await chat({
      model: "office/plain",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.headers.get("content-type")).toContain("event-stream");
    expect(upstream.requests.at(-1)?.body.stream).toBe(false);
    const text = await res.text();
    expect(text).toContain('"content":"hello"');
    expect(text).toContain("data: [DONE]");
  });

  it("asks streams for usage and records it, with the cost from the price", async () => {
    await call(admin, "providers.set", office);
    const res = await chat({
      model: "office/qwen3",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    await res.text();
    expect(upstream.requests.at(-1)?.body.stream_options).toEqual({ include_usage: true });
    await (await chat({ model: "office/qwen3", messages: [{ role: "user", content: "hi" }] })).text();
    const usage = (await call(member, "providers.usage", { spaceId: "spc_alpha" })) as {
      items: Record<string, unknown>[];
    };
    expect(usage.items).toEqual([
      {
        spaceId: "spc_alpha",
        model: "office/qwen3",
        provider: "office",
        requests: 2,
        promptTokens: 22,
        completionTokens: 14,
        estimatedRequests: 0,
        costUsd: 0.00005,
      },
    ]);
    // Every space's use is for organization admins.
    await expect(call(member, "providers.usage", {})).rejects.toMatchObject({ code: "forbidden" });
    expect(((await call(admin, "providers.usage", {})) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("passes /v1/responses through for a provider that serves it, and only then", async () => {
    await call(admin, "providers.set", office);
    const respond = () =>
      h.app.request("/v1/responses", {
        method: "POST",
        headers: JOB,
        body: JSON.stringify({ model: "office/qwen3", input: "hi" }),
      });
    expect((await respond()).status).toBe(400);
    await call(admin, "providers.set", { ...office, responsesApi: true });
    const res = await respond();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "resp_1" });
    expect(upstream.requests.at(-1)?.path).toBe("/v1/responses");
  });
});

it("rejects a stale preset save before touching a space's existing credentials", async () => {
  const entry = {
    name: "demo",
    spaceId: "spc_alpha",
    kind: "openai_compatible",
    models: ["demo-a"],
    baseUrl: BASE,
  };
  await call(admin, "providers.set", { ...entry, apiKey: "example-existing" });
  await expect(
    call(admin, "providers.set", { ...entry, models: ["demo-b"], clearKey: true, createOnly: true }),
  ).rejects.toMatchObject({ code: "conflict" });
  const original = await h.models.providers.upstream("demo/demo-a", "spc_alpha");
  expect(original.headers.authorization).toBe("Bearer example-existing");
  expect(original.provider.models.map((m) => m.id)).toEqual(["demo-a"]);
});
