import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AnyTool } from "@turnpanel/api";
import { webTools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { SpaceSecrets } from "../secrets/store.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { createWeb } from "./index.js";
import type { WebSearchReadout } from "./search.js";
import { registerWebTools } from "./tools.js";

const config = (env: Record<string, string> = {}) =>
  loadServerConfig({ platform: "linux", home: "/home/sam", env, readFile: () => "" });

const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .space("spc_alpha")
  .space("spc_beta")
  .member("usr_sam", "spc_alpha", "admin")
  .member("usr_priya", "spc_alpha", "member")
  .member("usr_priya", "spc_beta", "member");

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

let sent: Sent[];
let readout: WebSearchReadout;
let addon: FakeAddon | undefined;
let registry: ToolRegistry;
let audit: MemoryAudit;
let cluster: Database;
let page: http.Server;
let pagePort: number;

const GEMINI = {
  candidates: [
    {
      content: { parts: [{ text: "Frost usually arrives in October." }] },
      groundingMetadata: {
        groundingChunks: [{ web: { uri: "https://garden.example.org/frost", title: "Frost dates" } }],
        groundingSupports: [{ segment: { text: "First frost is mid October." }, groundingChunkIndices: [0] }],
      },
    },
  ],
};

/** Answers every provider call in its own shape, and records what was sent. */
const providerFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  sent.push({
    url,
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (url.includes("api.search.brave.com")) {
    return ok({
      web: {
        results: [
          {
            title: "Frost dates",
            url: "https://garden.example.org/frost",
            description: "<strong>First</strong> frost",
            page_age: "2026-10-01",
          },
        ],
      },
    });
  }
  if (url.includes("api.tavily.com")) {
    return ok({
      answer: "October.",
      results: [{ title: "Frost dates", url: "https://garden.example.org/frost", content: "First frost" }],
    });
  }
  if (url.includes("api.exa.ai")) {
    return ok({
      results: [
        {
          title: "Frost dates",
          url: "https://garden.example.org/frost",
          text: "First frost",
          publishedDate: "2026-09-30",
        },
      ],
    });
  }
  if (url.includes("generativelanguage.googleapis.com")) return ok(GEMINI);
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;

async function setup(env: Record<string, string> = {}, o: { noAddon?: boolean } = {}) {
  sent = [];
  readout = {
    available: true,
    allowance: { usedPct: 10, resetAtUtc: "2026-10-26T00:00:00Z", limited: false, tier: "free" },
  };
  await addon?.close();
  addon = o.noAddon ? undefined : await startFakeAddon({ state: { token: "dev_token_1" } });
  cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into workspace (id, name, created_at) values ('wks_one', 'Acme', '2026-10-01T00:00:00Z')",
  );
  const spaces = new Map<string, Database>();
  const spaceDb = (id: string) => {
    let db = spaces.get(id);
    if (!db) {
      db = Database.openMemory("space");
      spaces.set(id, db);
    }
    return db;
  };
  const cfg = config(env);
  facts.airGap = Boolean(env.TURNPANEL_AIR_GAP);
  audit = new MemoryAudit();
  const web = createWeb({
    config: () => cfg,
    account: { webSearch: () => readout, deviceToken: async () => "dev_token_1" },
    addon: fakeAddonClient(addon),
    settings: {
      cluster,
      spaceDb,
      spaceSecrets: new SpaceSecrets(spaceDb, Buffer.alloc(32, 1)),
      workspaceSecrets: new WorkspaceSecrets(cluster, Buffer.alloc(32, 2)),
    },
    fetch: providerFetch,
    safeFetch: {
      resolve: async (h) => (h === "pages.example.org" ? ["93.184.216.34"] : ["10.0.0.9"]),
      rewriteAddress: (a) => (a === "93.184.216.34" ? "127.0.0.1" : a),
    },
  });
  registry = new ToolRegistry(
    new Broker(facts),
    audit,
    (Object.values(webTools) as unknown[]).filter(
      (t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  registerWebTools(registry, web);
  return web;
}

beforeEach(async () => {
  page = http.createServer((req, res) => {
    if (req.url === "/big") {
      res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(5000));
    } else if (req.url === "/pdf") {
      res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF");
    } else if (req.url === "/to-local") {
      res.writeHead(302, { location: `http://127.0.0.1:${pagePort}/` }).end();
    } else {
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(
          "<html><head><title>Frost dates</title></head><body><h1>Frost dates</h1><p>First frost is mid October.</p></body></html>",
        );
    }
  });
  await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
  pagePort = (page.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((r) => page.close(() => r()));
  await addon?.close();
  addon = undefined;
});

const sam = session("usr_sam");
const priya = session("usr_priya");
const job = jobToken("usr_priya", "spc_alpha");
const call = (who: ReturnType<typeof session>, tool: string, input: unknown = {}, space = "spc_alpha") =>
  registry.call({ principal: who, tool, input, space });

describe("web.search provider selection", () => {
  it("uses TurnPanel's own search through the add-on by default, with the account token", async () => {
    await setup();
    const out = (await call(job, "web.search", { query: "first frost" })) as {
      provider: string;
      answer: string;
      results: { url: string; snippet: string }[];
    };
    expect(out.provider).toBe("turnpanel");
    expect(out.answer).toContain("October");
    expect(out.results[0]).toMatchObject({
      url: "https://garden.example.org/frost",
      snippet: "First frost is mid October.",
      publishedAt: "2026-10-01",
    });
    const searched = addon?.calls("/v1/web/search")[0];
    expect(searched?.account).toBe("dev_token_1");
    expect(searched?.body).toEqual({ query: "first frost", maxResults: 5 });
    expect(sent).toEqual([]);
  });

  it("answers quota_exceeded with the reset time when the allowance is used up", async () => {
    await setup();
    if (readout.available && readout.allowance) readout.allowance.limited = true;
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      code: "quota_exceeded",
      details: { resetAtUtc: "2026-10-26T00:00:00Z" },
    });
    expect(addon?.calls("/v1/web/search")).toEqual([]);
    // TurnPanel can also decline on its own, which the add-on answers as rate_limited.
    if (readout.available && readout.allowance) readout.allowance.limited = false;
    if (addon) addon.state.searchLimitedUntil = "2026-10-27T00:00:00Z";
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      code: "quota_exceeded",
      details: { resetAtUtc: "2026-10-27T00:00:00Z" },
    });
  });

  it("is not listed, and says why when called, with no account and no key", async () => {
    await setup();
    const names = () => registry.visibleTo(job, "spc_alpha").map((t) => t.name);
    expect(names()).toContain("web.search");
    readout = { available: false, reason: "not_configured" };
    expect(names()).not.toContain("web.search");
    expect(names()).toContain("web.fetch");
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("not configured"),
    });
  });

  it("explains native harness fallback without requesting a key when the account is disconnected", async () => {
    await setup();
    readout = { available: false, reason: "not_connected" };
    const settings = await call(sam, "web.settings.get", {});
    expect(settings).toMatchObject({
      effective: { provider: "none" },
      turnpanel: { available: false, reason: "not_connected" },
    });
    expect(registry.visibleTo(job, "spc_alpha").map((t) => t.name)).not.toContain("web.search");
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Use your harness's built-in web search"),
    });
    expect(sent).toEqual([]);
  });

  it("says it needs the add-on, and isn't listed, when there is none", async () => {
    await setup({}, { noAddon: true });
    expect(registry.visibleTo(job, "spc_alpha").map((t) => t.name)).not.toContain("web.search");
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("This needs the TurnPanel add-on"),
    });
  });

  it("uses the organization's bring-your-own key for every space, with the key in the right header", async () => {
    await setup();
    await call(
      sam,
      "web.defaults.set",
      { provider: "byok:brave", credential: "brv-key" },
      undefined as never,
    );
    const out = (await call(job, "web.search", {
      query: "first frost",
      recency: "week",
      site: "garden.example.org",
      max: 3,
    })) as {
      provider: string;
      results: { snippet: string; publishedAt: string }[];
    };
    expect(out.provider).toBe("brave");
    expect(out.results[0]).toMatchObject({ snippet: "First frost", publishedAt: "2026-10-01" });
    const url = new URL(sent[0]?.url as string);
    expect(url.origin + url.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(url.searchParams.get("q")).toBe("first frost site:garden.example.org");
    expect(url.searchParams.get("freshness")).toBe("pw");
    expect(url.searchParams.get("count")).toBe("3");
    expect(sent[0]?.headers.get("x-subscription-token")).toBe("brv-key");
  });

  it("lets a space pick its own provider over the organization's, and go back", async () => {
    await setup();
    await call(
      sam,
      "web.defaults.set",
      { provider: "byok:brave", credential: "brv-key" },
      undefined as never,
    );
    const set = (await call(sam, "web.settings.set", {
      provider: "byok:tavily",
      credential: "tvly-key",
    })) as {
      effective: { provider: string; source: string };
      space: { hasCredential: boolean };
    };
    expect(set.effective).toEqual({ provider: "tavily", source: "space" });
    expect(set.space.hasCredential).toBe(true);
    const out = (await call(job, "web.search", { query: "x" })) as { provider: string; answer: string };
    expect(out).toMatchObject({ provider: "tavily", answer: "October." });
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer tvly-key");
    // Another space still uses the workspace's.
    expect(
      (
        (await call(jobToken("usr_priya", "spc_beta"), "web.search", { query: "x" }, "spc_beta")) as {
          provider: string;
        }
      ).provider,
    ).toBe("brave");

    const back = (await call(sam, "web.settings.set", { provider: "default" })) as {
      effective: { provider: string };
    };
    expect(back.effective.provider).toBe("brave");
  });

  it("supports Exa and Gemini keys, and a SearXNG address needs no key", async () => {
    await setup();
    await call(sam, "web.settings.set", { provider: "byok:exa", credential: "exa-key" });
    expect(((await call(job, "web.search", { query: "x" })) as { provider: string }).provider).toBe("exa");
    expect(sent[0]?.headers.get("x-api-key")).toBe("exa-key");
    await call(sam, "web.settings.set", { provider: "byok:gemini", credential: "gem-key" });
    expect(((await call(job, "web.search", { query: "x" })) as { provider: string }).provider).toBe("gemini");
    await expect(
      call(sam, "web.settings.set", { provider: "byok:searxng", credential: "not a url" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a bring-your-own provider with no credential", async () => {
    await setup();
    await expect(call(sam, "web.settings.set", { provider: "byok:brave" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("honours the organization's list of allowed spaces and a space turning search off", async () => {
    await setup();
    await call(
      sam,
      "web.defaults.set",
      { provider: "turnpanel", allowedSpaces: ["spc_beta"] },
      undefined as never,
    );
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      message: expect.stringContaining("hasn't let this space"),
    });
    await call(sam, "web.settings.set", { provider: "none" });
    expect(registry.visibleTo(job, "spc_alpha").map((t) => t.name)).not.toContain("web.search");
  });

  it("never stores the credential where it can be read back", async () => {
    await setup();
    const out = await call(sam, "web.settings.set", {
      provider: "byok:brave",
      credential: "brv-secret-value",
    });
    expect(JSON.stringify(out)).not.toContain("brv-secret-value");
    expect(JSON.stringify(audit.events)).not.toContain("brv-secret-value");
  });

  it("keeps settings for space admins and organization admins", async () => {
    await setup();
    await expect(call(priya, "web.settings.get")).rejects.toMatchObject({ code: "forbidden" });
    await expect(call(sam, "web.settings.get")).resolves.toMatchObject({
      effective: { provider: "turnpanel" },
    });
    await expect(
      call(priya, "web.defaults.set", { provider: "none" }, undefined as never),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(apiKey("usr_sam", "read", ["spc_alpha"]), "web.search", { query: "x" }),
    ).resolves.toBeDefined();
  });
});

describe("air-gapped mode", () => {
  it("refuses both tools with unavailable_in_air_gap and lists no search", async () => {
    await setup({ TURNPANEL_AIR_GAP: "on" });
    await expect(call(job, "web.search", { query: "x" })).rejects.toMatchObject({
      code: "unavailable_in_air_gap",
    });
    await expect(call(job, "web.fetch", { url: "https://pages.example.org/" })).rejects.toMatchObject({
      code: "unavailable_in_air_gap",
    });
    expect(registry.visibleTo(job, "spc_alpha").map((t) => t.name)).not.toContain("web.search");
    expect(sent).toEqual([]);
  });
});

describe("web.fetch", () => {
  beforeEach(() => setup());

  it("returns the page as Markdown with its final address", async () => {
    const out = (await call(job, "web.fetch", { url: `http://pages.example.org:${pagePort}/` })) as Record<
      string,
      unknown
    >;
    expect(out).toMatchObject({
      title: "Frost dates",
      finalUrl: `http://pages.example.org:${pagePort}/`,
      contentType: "text/html",
      truncated: false,
    });
    expect(out.content).toContain("First frost is mid October.");
  });

  it("cuts a download at maxBytes and says so", async () => {
    const out = (await call(job, "web.fetch", {
      url: `http://pages.example.org:${pagePort}/big`,
      maxBytes: 2048,
    })) as { content: string; truncated: boolean };
    expect(out.content).toHaveLength(2048);
    expect(out.truncated).toBe(true);
  });

  it("refuses documents it can't read", async () => {
    await expect(
      call(job, "web.fetch", { url: `http://pages.example.org:${pagePort}/pdf` }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses private addresses, names that resolve to them and redirects to loopback", async () => {
    await expect(call(job, "web.fetch", { url: `http://127.0.0.1:${pagePort}/` })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call(job, "web.fetch", { url: "http://169.254.169.254/latest/meta-data/" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(job, "web.fetch", { url: `http://intranet.example.org:${pagePort}/` }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(job, "web.fetch", { url: `http://pages.example.org:${pagePort}/to-local` }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("is recorded as a tool call without the address or the query", async () => {
    await call(job, "web.fetch", { url: `http://pages.example.org:${pagePort}/` });
    await call(job, "web.search", { query: "my private question" });
    expect(audit.actions().filter((a) => a === "tool.called")).toHaveLength(2);
    expect(JSON.stringify(audit.events)).not.toContain("private question");
    expect(JSON.stringify(audit.events)).not.toContain("pages.example.org");
  });
});
