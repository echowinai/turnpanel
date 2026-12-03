import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeAddon, startFakeAddon } from "../addon/testing/fake-addon.js";
import { fakeUpstream, mapFetch } from "./testing/fakes.js";
import { type Harness, harness, JOB } from "./testing/harness.js";

let h: Harness;
let upstream: Awaited<ReturnType<typeof fakeUpstream>>;
let addon: FakeAddon;

async function setup(o: Parameters<typeof harness>[0] = {}) {
  upstream = await fakeUpstream();
  addon = await startFakeAddon();
  h = await harness({
    fetch: mapFetch({ "https://llm.example.org": upstream.url }),
    fakeAddon: addon,
    ...o,
  });
}
afterEach(async () => {
  await h?.close();
  await upstream?.close();
  await addon?.close();
});

const chat = (body: Record<string, unknown>, headers: Record<string, string> = JOB) =>
  h.app.request("/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(body) });
const userSays = (text: string) => [{ role: "user", content: text }];

describe("the cluster model endpoint: access", () => {
  beforeEach(() => setup());

  it("asks for the job or run token, in the shape OpenAI clients read", async () => {
    const res = await h.app.request("/v1/models");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      error: { code: "unauthenticated", message: expect.stringContaining("TURNPANEL_TOKEN") },
    });
  });

  it("is not for people's sessions", async () => {
    const res = await h.app.request("/v1/models", { headers: { authorization: "Bearer session" } });
    expect(res.status).toBe(403);
  });

  it("needs a model, and valid JSON", async () => {
    expect((await chat({ messages: [] })).status).toBe(400);
    const bad = await h.app.request("/v1/chat/completions", { method: "POST", headers: JOB, body: "{" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { type: "invalid_input" } });
  });

  it("says plainly when a model doesn't exist", async () => {
    const res = await chat({ model: "local/ghost", messages: [] });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "no local model called ghost",
    );
  });
});

describe("providers through the endpoint", () => {
  beforeEach(() => setup());

  async function addProvider(name = "acme", spaceId?: string) {
    await h.models.providers.set(
      {
        name,
        kind: "openai_compatible",
        baseUrl: "https://llm.example.org/v1",
        apiKey: "sk-example-secret-123",
        models: ["big-1"],
        spaceId,
      },
      "usr_sam",
    );
  }

  it("forwards with the key attached and the provider's own model name", async () => {
    await addProvider();
    const res = await chat({ model: "acme/big-1", messages: userSays("hi"), temperature: 0.1 });
    expect(res.status).toBe(200);
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]).toMatchObject({
      path: "/v1/chat/completions",
      authorization: "Bearer sk-example-secret-123",
      body: { model: "big-1", temperature: 0.1 },
    });
    // The caller never sees the key, in the body or the headers.
    expect(JSON.stringify([...res.headers])).not.toContain("sk-example");
    expect(await res.text()).not.toContain("sk-example");
  });

  it("passes streams through", async () => {
    await addProvider();
    const res = await chat({ model: "acme/big-1", stream: true, messages: userSays("hi") });
    expect(await res.text()).toContain("data: [DONE]");
  });

  it("offers an organization provider to every space, and a space's own to that space only", async () => {
    await addProvider("shared");
    await addProvider("private", "spc_alpha");
    const alpha = (await (await h.app.request("/v1/models", { headers: JOB })).json()) as {
      data: { id: string }[];
    };
    expect(alpha.data.map((m) => m.id).sort()).toEqual(["private/big-1", "shared/big-1"]);
    const beta = (await (
      await h.app.request("/v1/models", { headers: { authorization: "Bearer job:spc_beta" } })
    ).json()) as { data: { id: string }[] };
    expect(beta.data.map((m) => m.id)).toEqual(["shared/big-1"]);
    const denied = await chat(
      { model: "private/big-1", messages: [] },
      { authorization: "Bearer job:spc_beta", "content-type": "application/json" },
    );
    expect(denied.status).toBe(404);
  });

  it("explains a provider whose key has gone missing", async () => {
    await addProvider();
    h.secrets.values.clear();
    const res = await chat({ model: "acme/big-1", messages: [] });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "key for acme is missing",
    );
  });

  it("explains a provider that can't be reached", async () => {
    await h.models.providers.set(
      {
        name: "down",
        kind: "openai_compatible",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "sk-example-1",
        models: ["m"],
      },
      "usr_sam",
    );
    const res = await chat({ model: "down/m", messages: [] });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "Couldn't reach the model provider",
    );
  });
});

describe("TurnPanel-hosted models through the endpoint", () => {
  beforeEach(() => setup());

  const connect = () => {
    h.account.hosted = { available: true };
    h.account.token = "acct-token-example-1";
  };

  it("refuses when the account doesn't offer them, saying why", async () => {
    h.account.hosted = { available: false, reason: "pro_required" };
    const res = await chat({ model: "hosted/tp-large", messages: [] });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "they need a Pro plan",
    );
    expect(addon.calls("/v1/hosted/chat/completions")).toHaveLength(0);
  });

  it("refuses a space the admins haven't allowed", async () => {
    connect();
    const res = await chat(
      { model: "hosted/tp-large", messages: [] },
      { authorization: "Bearer job:spc_beta", "content-type": "application/json" },
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "hasn't let this space use",
    );
  });

  it("forwards through the add-on with the organization's token and records the usage it reports", async () => {
    connect();
    const res = await chat({ model: "hosted/tp-large", messages: userSays("hi") });
    expect(res.status).toBe(200);
    await res.text();
    expect(addon.calls("/v1/hosted/chat/completions")[0]).toMatchObject({
      account: "acct-token-example-1",
      authorized: true,
      body: { model: "tp-large" },
    });
    const used = h.audit.events.find((e) => e.action === "hosted_model.used");
    expect(used).toMatchObject({
      actor: { type: "job", id: "job_one" },
      target: { name: "hosted/tp-large" },
      context: { space: "spc_alpha", job: "job_one" },
      details: { promptTokens: 11, completionTokens: 7 },
    });
  });

  it("asks for usage on streamed answers and records it once the stream ends", async () => {
    connect();
    const res = await chat({ model: "hosted/tp-large", stream: true, messages: userSays("hi") });
    expect(h.audit.events.some((e) => e.action === "hosted_model.used")).toBe(false);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("hello ");
    expect(text).toContain("[DONE]");
    expect(addon.calls("/v1/hosted/chat/completions")[0]?.body.stream_options).toEqual({
      include_usage: true,
    });
    expect(h.audit.events.find((e) => e.action === "hosted_model.used")?.details).toEqual({
      promptTokens: 11,
      completionTokens: 7,
    });
  });

  it("is unavailable in air-gapped mode", async () => {
    await h.close();
    await setup({ config: { TURNPANEL_AIR_GAP: "on" } });
    connect();
    const res = await chat({ model: "hosted/tp-large", messages: [] });
    expect(await res.json()).toMatchObject({ error: { message: expect.stringContaining("air-gapped") } });
    expect(res.status).toBe(403);
    expect(addon.calls("/v1/hosted/chat/completions")).toHaveLength(0);
    const list = (await (await h.app.request("/v1/models", { headers: JOB })).json()) as {
      data: { id: string }[];
    };
    expect(list.data.filter((m) => m.id.startsWith("hosted/"))).toEqual([]);
  });

  it("says it needs the add-on when there is none", async () => {
    await h.close();
    await addon.close();
    h = await harness({ fetch: mapFetch({}) });
    connect();
    const res = await chat({ model: "hosted/tp-large", messages: [] });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "This needs the TurnPanel add-on",
    );
    expect((await h.models.service.list({ spaceId: "spc_alpha" })).hostedModels).toEqual({
      available: false,
      reason: "addon_missing",
    });
    addon = await startFakeAddon();
  });

  it("lists hosted models in the picker's /v1/models once allowed", async () => {
    connect();
    const list = (await (await h.app.request("/v1/models", { headers: JOB })).json()) as {
      data: { id: string; turnpanel: { context_length: number } }[];
    };
    expect(list.data.find((m) => m.id === "hosted/tp-large")?.turnpanel.context_length).toBe(65536);
  });
});
