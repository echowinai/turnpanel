import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AnyTool, Principal } from "@turnpanel/api";
import { ApiError, agentTools, integrationTools as tools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAgentTools } from "../agent/tools.js";
import { Broker } from "../broker/broker.js";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { type AppEnv, createApp } from "../http/app.js";
import { mountMcp } from "../mcp/mcp.js";
import { type EverythingMcp, startEverythingMcp } from "../mcp/testing/everything-server.js";
import { ToolRegistry } from "../registry/registry.js";
import { SpaceSecrets } from "../secrets/store.js";
import { Database } from "../storage/database.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { IntegrationService } from "./service.js";
import { ConnectionStore, TemplateStore } from "./store.js";
import { type FakeMcp, startFakeMcp } from "./testing/fake-servers.js";
import { registerIntegrationTools } from "./tools.js";

const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .person("usr_lee", "member")
  .space("spc_alpha")
  .space("spc_beta")
  .member("usr_sam", "spc_beta", "admin")
  .member("usr_priya", "spc_beta", "member")
  .member("usr_sam", "spc_alpha", "admin")
  .member("usr_priya", "spc_alpha", "member")
  .member("usr_lee", "spc_alpha", "member");

const STDIO_SERVER = join(import.meta.dirname, "testing", "stdio-server.mjs");

let fake: FakeMcp | undefined;
let everything: EverythingMcp | undefined;
/** What the person in the job was asked, and what they answer (integrations.md section 4). */
let asked: { jobId: string; request: Record<string, unknown>; tool: string | undefined }[] = [];
let answer: (request: Record<string, unknown>) => {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
};
let progressed: { jobId: string; tool: string; progress: Record<string, unknown> }[] = [];
let audit: MemoryAudit;
let registry: ToolRegistry;
let service: IntegrationService;
let spaceDb: Database;
let betaDb: Database;
let cluster: Database;
let secrets: SpaceSecrets;
let notices: { problem: string; connectionId: string; personId: string | undefined }[];
/** Whether the space's VM is up: when it isn't, the launcher refuses as the real one does. */
let vmUp = true;
/** TurnPanel's public address in these tests; plain http to test a server that can't fetch from it. */
let linkedFetch: typeof fetch = async () => {
  throw new Error("the server is still starting");
};
let publicBase = "https://turnpanel.example.org";

async function setup(env: Record<string, string> = {}) {
  facts.airGap = Boolean(env.TURNPANEL_AIR_GAP);
  audit = new MemoryAudit();
  notices = [];
  spaceDb = Database.openMemory("space");
  betaDb = Database.openMemory("space");
  cluster = Database.openMemory("cluster");
  const dbOf = (id: string) => (id === "spc_beta" ? betaDb : spaceDb);
  secrets = new SpaceSecrets(dbOf, Buffer.alloc(32, 7));
  const config = loadServerConfig({ platform: "linux", home: "/home/sam", env, readFile: () => "" });
  service = new IntegrationService({
    selfFetch: (input, init) => linkedFetch(input, init),
    spaceDb: dbOf,
    secrets,
    templates: new TemplateStore(cluster),
    config: () => config,
    launcher: () => {
      if (!vmUp)
        throw new ApiError(
          "space_offline",
          "The space's VM is stopped. It starts on its own; try again shortly.",
        );
      return new HostLauncher({ PATH: dirname(process.execPath) });
    },
    linuxUser: (p) => `m-${p.slice(4)}`,
    audit,
    redirectUrl: (id) => `${publicBase}/oauth/callback/${id}`,
    clientMetadataUrl: (id) => `${publicBase}/oauth/client/${id}`,
    // The fake servers are on loopback; the real default refuses it (tested below).
    allowPrivateHost: (_space, host) => host === "127.0.0.1",
    notify: (e) => notices.push(e),
    ask: async (_space, jobId, request, _signal, tool) => {
      asked.push({ jobId, request: request as unknown as Record<string, unknown>, tool });
      return answer(request as unknown as Record<string, unknown>);
    },
    progress: (_space, jobId, tool, progress) => progressed.push({ jobId, tool, progress }),
    workdir: () => process.cwd(),
    safeFetch: {
      resolve: async (h) => (h === "intranet.example.org" ? ["10.0.0.9"] : ["127.0.0.1"]),
    },
  });
  registry = new ToolRegistry(
    new Broker(facts),
    audit,
    (
      [
        ...Object.values(tools),
        agentTools.toolsSearch,
        agentTools.toolsDescribe,
        agentTools.toolsCall,
      ] as unknown[]
    ).filter((t): t is AnyTool => typeof t === "object" && t !== null && "exposure" in t),
  );
  registerAgentTools(registry, {
    spaceName: (id) => id,
    personName: (id) => id,
    jobHarness: () => undefined,
    instructions: () => [],
    pinnedMemories: () => [],
  });
  registerIntegrationTools(registry, {
    service,
    templates: new TemplateStore(cluster),
    copyTargets: {
      isSpaceAdmin: (p, id) => p === "usr_sam" || (p === "usr_priya" && id === "spc_alpha" && false),
      space: (id) => (["spc_alpha", "spc_beta"].includes(id) ? { id, name: id, kind: "regular" } : undefined),
    },
  });
}

beforeEach(() => {
  asked = [];
  progressed = [];
  answer = () => ({ action: "decline" });
  return setup();
});
afterEach(async () => {
  await everything?.close();
  everything = undefined;
  facts.airGap = false;
  vmUp = true;
  publicBase = "https://turnpanel.example.org";
  await service.closeAll();
  vi.useRealTimers();
  await fake?.close();
  fake = undefined;
});

const sam = session("usr_sam");
const priya = session("usr_priya");
const priyaJob = jobToken("usr_priya", "spc_alpha");
const leeJob = jobToken("usr_lee", "spc_alpha", "job_lee");
const spaceJob: Principal = { caller: "job", spaces: ["spc_alpha"], jobId: "job_auto", origin: "internal" };
const call = (who: Principal, tool: string, input: unknown = {}) =>
  registry.call({ principal: who, tool, input, space: "spc_alpha" });
const visible = (who: Principal) => registry.visibleTo(who, "spc_alpha").map((t) => t.name);
type Info = tools.IntegrationInfo;

async function connectMcpAsJob() {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("principal", priyaJob);
    c.set("requestId", "req_test");
    await next();
  });
  mountMcp(app, { registry, serverVersion: "0.0.0", instructions: () => "" });
  const client = new Client({ name: "test", version: "1" });
  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://mcp.example.org/mcp/spaces/spc_alpha"), {
      fetch: async (input, init) => app.request(input, init),
    }),
  );
  return client;
}

async function connectNotes(o: { owner?: "space" | "person"; name?: string; credential?: string } = {}) {
  fake = fake ?? (await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } }));
  return (await call(o.owner === "person" ? priya : sam, "integrations.connect", {
    target: "custom",
    route: "remote",
    owner: o.owner ?? "space",
    settings: { url: fake.url, name: o.name ?? "notes" },
    credential: o.credential ?? "key-123",
  })) as Info;
}

describe("linked-space recovery", () => {
  const link = () =>
    service.linkSpace(
      "spc_alpha",
      { personId: "usr_sam" },
      {
        target: { id: "spc_beta", name: "Notes" },
        owner: "space",
        key: { id: "key_link", value: "key-123" },
      },
      () => {},
    );

  beforeEach(() => {
    linkedFetch = async () => {
      throw new Error("the server is still starting");
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it("accepts a grant request without a personal credential", () => {
    expect(tools.integrationsLinkSpace.input.parse({ spaceId: "spc_beta" })).toEqual({ spaceId: "spc_beta" });
    expect(
      tools.integrationsLinkSpace.input.safeParse({ spaceId: "spc_beta", owner: "person" }).success,
    ).toBe(false);
    expect(tools.integrationsLinkSpace.access).toBe("space_admin");
  });

  it("keeps a failed link and its key, retries beyond the startup window, and restores job tools", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "Authorization", value: "Bearer key-123" } });
    const info = await link();
    expect(info).toMatchObject({
      state: "failing",
      lastError: expect.stringContaining("the server is still starting"),
    });
    const stored = secrets.secrets("spc_alpha").list();
    // Exhaust the initial backoff: a long outage must still recover without a tool call or relinking.
    for (const delay of [1_000, 3_000, 10_000, 30_000, 60_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      expect(service.connections("spc_alpha", "usr_sam")).toHaveLength(1);
      expect(secrets.secrets("spc_alpha").list()).toEqual(stored);
    }
    linkedFetch = (_input, init) => fetch(fake?.url as string, init);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(service.connections("spc_alpha", "usr_sam")[0]?.state).toBe("connected"));
    expect(service.connections("spc_alpha", "usr_sam")[0]?.lastError).toBeNull();
    expect(visible(priyaJob)).toContain("int.notes.echo");
    const out = await call(priyaJob, "int.notes.echo", { text: "recovered" });
    expect(JSON.stringify(out)).toContain("echo: recovered");
    expect(fake.calls[0]?.authorization).toBe("Bearer key-123");
  });

  it("refreshes the target's tools on existing links without exporting tools back to their source", async () => {
    const app = new Hono<AppEnv>();
    app.use("/mcp/spaces/:spaceId", async (c, next) => {
      if (c.req.header("authorization") !== "Bearer key-123") return c.text("Unauthorized", 401);
      c.set("principal", apiKey("usr_sam", "act", [c.req.param("spaceId")]));
      c.set("requestId", "req_test");
      await next();
    });
    mountMcp(app, { registry, serverVersion: "0.0.0", instructions: () => "" });
    linkedFetch = async (input, init) => app.request(input instanceof Request ? input : String(input), init);

    const original = await link();
    const stored = secrets.secrets("spc_alpha").list();
    await service.linkSpace(
      "spc_beta",
      { personId: "usr_sam" },
      {
        target: { id: "spc_alpha", name: "Library" },
        owner: "space",
        key: { id: "key_return", value: "key-123" },
      },
      () => {},
    );

    const dispatch = () =>
      call(priyaJob, "tools.call", { name: "int.notes.int_catalogue_echo", input: { text: "from alpha" } });
    expect(visible(priyaJob)).not.toContain("int.notes.int_catalogue_echo");
    expect(visible(priyaJob)).not.toContain("int.notes.tools_call");

    fake = await startFakeMcp();
    const added = (await registry.call({
      principal: sam,
      tool: "integrations.connect",
      space: "spc_beta",
      input: {
        target: "custom",
        route: "remote",
        owner: "space",
        settings: { url: fake.url, name: "catalogue" },
      },
    })) as Info;
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(visible(priyaJob)).toContain("int.notes.int_catalogue_echo"));
    expect(JSON.stringify(await dispatch())).toContain("echo: from alpha");

    await vi.advanceTimersByTimeAsync(10_000);
    const beta = registry.visibleTo(jobToken("usr_priya", "spc_beta"), "spc_beta").map((t) => t.name);
    expect(beta).not.toContain("int.library.int_notes_int_catalogue_echo");

    await service.disconnect("spc_beta", { personId: "usr_sam" }, added.id, "space", () => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(visible(priyaJob)).not.toContain("int.notes.int_catalogue_echo"));
    await expect(dispatch()).rejects.toMatchObject({ code: "not_found" });
    expect(service.connections("spc_alpha", "usr_sam")).toMatchObject([
      { id: original.id, state: "connected" },
    ]);
    expect(secrets.secrets("spc_alpha").list()).toEqual(stored);
  });

  it("clears a linked catalogue when a refresh finds that its key was revoked", async () => {
    fake = await startFakeMcp();
    linkedFetch = (_input, init) => fetch(fake?.url as string, init);
    const info = await link();
    expect(visible(priyaJob)).toContain("int.notes.echo");
    linkedFetch = async () => new Response("Unauthorized", { status: 401 });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(service.connections("spc_alpha", "usr_sam")).toMatchObject([
      { id: info.id, state: "needs_authorization" },
    ]);
    expect(visible(priyaJob)).not.toContain("int.notes.echo");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a persisted link on warmup and stops retrying after explicit unlink", async () => {
    const info = await link();
    await service.closeSpace("spc_alpha");
    await service.warm("spc_alpha");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await service.disconnect("spc_alpha", { personId: "usr_sam" }, info.id, "space", () => {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(service.connections("spc_alpha", "usr_sam")).toEqual([]);
    expect(secrets.secrets("spc_alpha").list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not leave retry timers running after the service shuts down", async () => {
    await link();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await service.closeAll();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(service.connections("spc_alpha", "usr_sam")).toHaveLength(1);
  });

  it("does not schedule another retry when a startup request fails during shutdown", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    linkedFetch = async () => {
      await gate;
      throw new Error("server unavailable");
    };
    const opening = link();
    const closing = service.closeAll();
    release();
    await opening;
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a refused link visible as needing authorization without retrying forever", async () => {
    linkedFetch = async () => new Response("Forbidden", { status: 403 });
    const info = await link();
    expect(info).toMatchObject({
      state: "needs_authorization",
      lastError: expect.stringContaining("revoked or expired"),
    });
    expect(service.connections("spc_alpha", "usr_sam")).toHaveLength(1);
    expect(secrets.secrets("spc_alpha").list()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a remote MCP server with an API key", () => {
  it("connects, and its tools appear in the registry named int.<connection>.<tool>", async () => {
    const info = await connectNotes();
    expect(info).toMatchObject({ state: "connected", kind: "remote_mcp", owner: "space", name: "notes" });
    expect(info.tools).toEqual(["int.notes.echo", "int.notes.create_note", "int.notes.fail"]);
    expect(visible(priyaJob)).toEqual(expect.arrayContaining(["int.notes.echo", "int.notes.create_note"]));
    expect(audit.actions()).toContain("integration.connected");
  });

  it("runs calls through the broker and audits them with the connection named, not the arguments", async () => {
    await connectNotes();
    const out = (await call(priyaJob, "int.notes.echo", { text: "my private text" })) as Record<
      string,
      unknown
    >;
    expect(out).toMatchObject({ source: "int.notes.echo", outsideContent: true, isError: false });
    expect(JSON.stringify(out.content)).toContain("echo: my private text");
    expect(fake?.calls[0]).toMatchObject({ name: "echo", authorization: "Bearer key-123" });

    const called = audit.events.filter(
      (e) => e.action === "tool.called" && e.target?.name === "int.notes.echo",
    );
    expect(called).toHaveLength(1);
    expect(called[0]).toMatchObject({
      outcome: "success",
      details: { connection: "notes", target: "custom", remoteTool: "echo" },
    });
    expect(JSON.stringify(audit.events)).not.toContain("my private text");
    expect(JSON.stringify(audit.events)).not.toContain("key-123");
  });

  it("hands a server's own error result to the caller as a result", async () => {
    await connectNotes();
    const out = (await call(priyaJob, "int.notes.fail")) as { isError: boolean };
    expect(out.isError).toBe(true);
  });

  it("keeps the same access checks as every tool: a write needs more than read", async () => {
    await connectNotes();
    const reader = apiKey("usr_priya", "read", ["spc_alpha"]);
    await expect(call(reader, "int.notes.echo", { text: "x" })).resolves.toBeDefined();
    await expect(call(reader, "int.notes.create_note", { title: "t" })).rejects.toMatchObject({
      code: "forbidden",
    });
    // Sessions use the app's own pages, not harness tools.
    await expect(call(sam, "int.notes.echo", { text: "x" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("shows up on the MCP endpoint with underscores and the server's own schema", async () => {
    await connectNotes();
    const client = await connectMcpAsJob();
    const listed = (await client.listTools()).tools;
    const create = listed.find((t) => t.name === "int_notes_create_note");
    expect(create?.inputSchema.required).toEqual(["title"]);
    expect(create?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(listed.find((t) => t.name === "int_notes_echo")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const called = await client.callTool({ name: "int_notes_echo", arguments: { text: "hi" } });
    const content = called.content as { text: string }[];
    // The server's own blocks, after a note for the model that they come from outside (api.md section 6).
    expect(content[0]?.text).toContain("content from outside");
    expect(content[1]).toEqual({ type: "text", text: "echo: hi" });
  });

  it("discovers connected integrations through stable tools while preserving a linked key's scope", async () => {
    const key = apiKey("usr_priya", "read", ["spc_alpha"]);
    const search = () => call(key, "tools.search", { query: "int.notes" });
    const dispatch = (name: string, input: unknown) => call(key, "tools.call", { name, input });
    expect(visible(key)).toEqual(expect.arrayContaining(["tools.search", "tools.describe", "tools.call"]));
    expect(await search()).toEqual({ items: [] });

    const info = await connectNotes();
    expect(await search()).toEqual({
      items: expect.arrayContaining([expect.objectContaining({ name: "int.notes.echo" })]),
    });
    expect(await dispatch("int.notes.echo", { text: "from a linked harness" })).toMatchObject({
      content: [{ type: "text", text: "echo: from a linked harness" }],
    });
    await expect(dispatch("int.notes.create_note", { title: "Private note" })).rejects.toMatchObject({
      code: "forbidden",
    });

    await call(sam, "integrations.disconnect", { connectionId: info.id });
    expect(await search()).toEqual({ items: [] });
    await expect(dispatch("int.notes.echo", { text: "gone" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists and runs its tools over the HTTP API a job's programs use, in the space the token implies", async () => {
    await connectNotes();
    await connectNotes({ owner: "person", name: "priya" });
    // What the turnpanel command calls inside a space: the job's token, no space in the path.
    const env = { listener: "internal" as const, remoteAddress: "127.0.0.1" };
    const asWho = (who: Principal) => {
      const app = createApp({ registry, auth: { authenticate: async () => who }, trustedProxies: () => [] });
      return { request: (path: string, init: RequestInit = {}) => app.request(path, init, env) };
    };
    const listed = async (who: Principal, path = "/api/v1/tools") =>
      ((await (await asWho(who).request(path)).json()) as { items: { name: string; inputSchema: unknown }[] })
        .items;
    const mine = await listed(priyaJob);
    expect(mine.map((t) => t.name)).toEqual(expect.arrayContaining(["int.notes.echo", "int.priya.echo"]));
    expect(mine.find((t) => t.name === "int.notes.create_note")?.inputSchema).toMatchObject({
      required: ["title"],
    });
    // Another member's job sees the space's connection, never Priya's own.
    const lees = (await listed(leeJob)).map((t) => t.name);
    expect(lees).toContain("int.notes.echo");
    expect(lees).not.toContain("int.priya.echo");
    const res = await asWho(priyaJob).request("/api/v1/tools/int.notes.echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "from a script" }),
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("echo: from a script");
    // A key that doesn't cover the space is shown none of its integrations, even when it names the space.
    const otherKey: Principal = {
      caller: "key",
      personId: "usr_priya",
      spaces: ["spc_beta"],
      scope: "act",
      origin: "outside",
    };
    expect((await listed(otherKey, "/api/v1/spaces/spc_alpha/tools")).map((t) => t.name)).not.toContain(
      "int.notes.echo",
    );
  });

  it("never returns or audits the credential, and stores it as a broker-only integration secret", async () => {
    const info = await connectNotes();
    const listed = await call(sam, "integrations.list");
    expect(JSON.stringify(listed)).not.toContain("key-123");
    const stored = secrets
      .secrets("spc_alpha")
      .list()
      .filter((s) => s.name.startsWith(`integration.${info.id}.`));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ scope: "space", binding: { mode: "broker" } });
  });

  it("disconnects: tools vanish and secrets are deleted", async () => {
    const info = await connectNotes();
    await call(sam, "integrations.disconnect", { connectionId: info.id });
    expect(visible(priyaJob).filter((n) => n.startsWith("int."))).toEqual([]);
    expect(secrets.secrets("spc_alpha").list()).toEqual([]);
    expect(audit.actions()).toContain("integration.disconnected");
    await expect(call(priyaJob, "int.notes.echo", { text: "x" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("reports a wrong key as failing, with the reason", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } });
    const info = await connectNotes({ credential: "wrong" });
    expect(info.state).toBe("needs_authorization");
    expect(info.keyRefused).toBe(true);
    expect(info.tools).toEqual([]);
    expect(audit.actions()).toContain("integration.failed");
    // Kept with the state, not only in memory, so a restart still offers a new key.
    expect(new ConnectionStore(spaceDb).get(info.id)?.keyRefused).toBe(true);
  });

  it("forgets that the key was refused once a new key works", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } });
    const info = await connectNotes({ credential: "wrong" });
    const fixed = (await call(sam, "integrations.update", {
      connectionId: info.id,
      settings: {},
      credential: "key-123",
    })) as Info;
    expect(fixed.state).toBe("connected");
    expect(fixed.keyRefused).toBeUndefined();
  });
});

describe("who owns a connection", () => {
  it("lets members connect their own, and only admins connect for the space", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } });
    await expect(
      call(priya, "integrations.connect", { target: "custom", route: "remote", settings: { url: fake.url } }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const mine = await connectNotes({ owner: "person", name: "priya" });
    expect(mine).toMatchObject({ owner: "person", personId: "usr_priya", state: "connected" });
  });

  it("offers a space connection to every job, including ones that run as the space", async () => {
    await connectNotes();
    for (const who of [priyaJob, leeJob, spaceJob]) expect(visible(who)).toContain("int.notes.echo");
    await expect(call(spaceJob, "int.notes.echo", { text: "x" })).resolves.toBeDefined();
  });

  it("won't let a member disconnect the space's connection or another member's", async () => {
    const space = await connectNotes();
    const mine = await connectNotes({ owner: "person", name: "priya" });
    await expect(call(priya, "integrations.disconnect", { connectionId: space.id })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call(priya, "integrations.disconnect", { connectionId: space.id, owner: "person" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      call(session("usr_lee"), "integrations.disconnect", { connectionId: mine.id, owner: "person" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      call(priya, "integrations.disconnect", { connectionId: mine.id, owner: "person" }),
    ).resolves.toEqual({ ok: true });
  });

  it("gives colliding names a number", async () => {
    await connectNotes();
    const second = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake?.url },
      credential: "key-123",
    })) as Info;
    const third = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake?.url },
      credential: "key-123",
    })) as Info;
    expect([second.name, third.name]).toEqual(["custom", "custom2"]);
    await expect(connectNotes()).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("naming and renaming", () => {
  it("names a server added by hand after its host, with a number when that is taken", async () => {
    // Nothing answers there; the connection is recorded all the same, failing.
    const add = async () =>
      (await call(sam, "integrations.connect", {
        target: "custom",
        route: "remote",
        settings: { url: "https://mcp.notes.example.org/mcp" },
        credential: "key-123",
      })) as Info;
    const first = await add();
    const second = await add();
    expect([first.name, second.name]).toEqual(["notes", "notes2"]);
  });

  it("renames a connection, and its tools still answer to their old names, unlisted", async () => {
    const info = await connectNotes();
    const renamed = (await call(sam, "integrations.update", {
      connectionId: info.id,
      settings: { name: "papers" },
    })) as Info;
    expect(renamed).toMatchObject({ name: "papers", state: "connected" });
    expect(renamed.settings.formerNames).toEqual(["notes"]);
    expect(renamed.tools).toEqual(["int.papers.echo", "int.papers.create_note", "int.papers.fail"]);
    expect(visible(priyaJob)).toContain("int.papers.echo");
    expect(visible(priyaJob)).not.toContain("int.notes.echo");

    // A script, app or running job that still uses the old name reaches the same tool.
    await expect(call(priyaJob, "int.notes.echo", { text: "old" })).resolves.toBeDefined();
    await expect(call(priyaJob, "int.papers.echo", { text: "new" })).resolves.toBeDefined();
    expect(fake?.calls.map((c) => c.name)).toEqual(["echo", "echo"]);
    expect(fake?.calls.map((c) => c.args)).toEqual([{ text: "old" }, { text: "new" }]);
    expect(
      audit.events
        .filter((e) => e.action === "tool.called" && e.outcome === "success")
        .map((e) => e.target?.name)
        .filter((n) => n?.startsWith("int.")),
    ).toEqual(["int.papers.echo", "int.papers.echo"]);
    await expect(call(priyaJob, "tools.describe", { name: "int.notes.echo" })).resolves.toMatchObject({
      name: "int.papers.echo",
    });
    await expect(
      call(priyaJob, "tools.call", { name: "int.notes.echo", input: { text: "proxied" } }),
    ).resolves.toBeDefined();

    // Renaming it again keeps both old names; renaming it back drops the one it takes.
    await call(sam, "integrations.update", { connectionId: info.id, settings: { name: "docs" } });
    await expect(call(priyaJob, "int.notes.echo", { text: "x" })).resolves.toBeDefined();
    await expect(call(priyaJob, "int.papers.echo", { text: "x" })).resolves.toBeDefined();
    const back = (await call(sam, "integrations.update", {
      connectionId: info.id,
      settings: { name: "notes" },
    })) as Info;
    expect(back.settings.formerNames).toEqual(["docs", "papers"]);
  });

  it("refuses a duplicate or empty name, and a renamed connection's old name can be taken by another", async () => {
    const notes = await connectNotes();
    const other = await connectNotes({ name: "other" });
    await expect(
      call(sam, "integrations.update", { connectionId: other.id, settings: { name: "notes" } }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("already has a connection called notes"),
    });
    await expect(
      call(sam, "integrations.update", { connectionId: other.id, settings: { name: "" } }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("Give the connection a name"),
    });
    await expect(
      call(sam, "integrations.update", { connectionId: other.id, settings: { name: "42 !" } }),
    ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("no letters") });

    await call(sam, "integrations.update", { connectionId: notes.id, settings: { name: "papers" } });
    const taken = (await call(sam, "integrations.update", {
      connectionId: other.id,
      settings: { name: "notes" },
    })) as Info;
    expect(taken.tools).toContain("int.notes.echo");
    const list = (await call(sam, "integrations.list")) as { items: Info[] };
    expect(list.items.find((i) => i.id === notes.id)?.settings.formerNames).toBeUndefined();
    // int.notes.* is now the other connection's: listed once, and run there.
    expect(visible(priyaJob).filter((n) => n === "int.notes.echo")).toHaveLength(1);
  });

  it("answers to old names on the MCP endpoint too", async () => {
    const info = await connectNotes();
    await call(sam, "integrations.update", { connectionId: info.id, settings: { name: "papers" } });
    const client = await connectMcpAsJob();
    const listed = (await client.listTools()).tools.map((t) => t.name);
    expect(listed).toContain("int_papers_echo");
    expect(listed).not.toContain("int_notes_echo");
    const called = await client.callTool({ name: "int_notes_echo", arguments: { text: "hi" } });
    expect(called.isError).toBeFalsy();
    expect(called.content).toContainEqual({ type: "text", text: "echo: hi" });
  });

  it("doesn't carry former names into a copy", async () => {
    const info = await connectNotes();
    await call(sam, "integrations.update", { connectionId: info.id, settings: { name: "papers" } });
    await call(sam, "integrations.copy", { connectionIds: [info.id], toSpaces: ["spc_beta"] });
    const beta = (await registry.call({
      principal: sam,
      tool: "integrations.list",
      input: {},
      space: "spc_beta",
    })) as { items: Info[] };
    expect(beta.items[0]).toMatchObject({ name: "papers" });
    expect(beta.items[0]?.settings.formerNames).toBeUndefined();
  });
});

describe("headers, editing and turning off", () => {
  it("sends plain and secret headers with every request, and never shows a secret one", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "x-api-key", value: "s3cret-key" } });
    const info = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "tenant", headers: { "X-Tenant": "acme" } },
      secretHeaders: { "X-Api-Key": "s3cret-key" },
    })) as Info;
    expect(info.state).toBe("connected");
    expect(info.settings).toMatchObject({
      headers: { "X-Tenant": "acme" },
      secretHeaderNames: ["X-Api-Key"],
    });
    expect(JSON.stringify(info)).not.toContain("s3cret-key");
    expect(JSON.stringify(audit.events)).not.toContain("s3cret-key");
    expect(
      secrets
        .secrets("spc_alpha")
        .list()
        .map((r) => r.name),
    ).toContain(`integration.${info.id}.headers`);
  });

  it("refuses secret headers from a job, as it refuses a key", async () => {
    fake = await startFakeMcp();
    await expect(
      call(priyaJob, "integrations.connect", {
        target: "custom",
        route: "remote",
        owner: "person",
        settings: { url: fake.url },
        secretHeaders: { "X-Api-Key": "nope" },
      }),
    ).rejects.toThrow("can't pass a key");
  });

  it("hands a job's secret to the person: nothing saved, and the form filled in with everything else", async () => {
    fake = await startFakeMcp();
    const err = await call(priyaJob, "integrations.connect", {
      target: "custom",
      route: "remote",
      owner: "person",
      settings: { url: fake.url, transport: "http", name: "founder-outreach" },
      secretHeaders: { Authorization: "Bearer nope" },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "invalid_input",
      details: {
        reason: "person_enters_secret",
        action: {
          id: "integrations.connect",
          params: {
            service: "custom",
            owner: "person",
            url: fake.url,
            transport: "http",
            name: "founder-outreach",
            header: "Authorization",
          },
        },
      },
    });
    const link = (err as { details: { link: string } }).details.link;
    const q = new URL(link, "http://turnpanel.test").searchParams;
    expect(link.startsWith("/spaces/spc_alpha/settings/integrations?")).toBe(true);
    expect(Object.fromEntries(q)).toMatchObject({ view: "custom", url: fake.url, header: "Authorization" });
    expect(JSON.stringify(err)).not.toContain("nope");
    expect(service.connections("spc_alpha", "usr_priya")).toHaveLength(0);
  });

  it("names Authorization as the header for a key passed as credential, and hands an update to the connection's page", async () => {
    const err = await call(priyaJob, "integrations.connect", {
      target: "custom",
      route: "remote",
      owner: "person",
      settings: { url: "https://mcp.outreach.example.org/mcp" },
      credential: "k",
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      details: { action: { params: { service: "custom", header: "Authorization" } } },
    });
    const update = await call(priyaJob, "integrations.update", {
      connectionId: "int_missing",
      owner: "person",
      credential: "k",
    }).catch((e: unknown) => e);
    expect(update).toMatchObject({
      code: "invalid_input",
      details: {
        reason: "person_enters_secret",
        action: { id: "integrations.open", params: { connectionId: "int_missing" } },
        link: "/spaces/spc_alpha/settings/integrations?connection=int_missing",
      },
    });
  });

  it("makes a name other MCP configs use into a connection name, and refuses one with no letters", async () => {
    fake = await startFakeMcp();
    const info = (await call(priyaJob, "integrations.connect", {
      target: "custom",
      route: "remote",
      owner: "person",
      settings: { url: fake.url, name: "TurnPanel-Founder_Outreach" },
    })) as Info;
    expect(info.name).toBe("turnpanelfounderoutreach");
    expect(info.state).toBe("connected");
    const renamed = (await call(priya, "integrations.update", {
      connectionId: info.id,
      owner: "person",
      settings: { name: "outreach-v2" },
    })) as Info;
    expect(renamed.name).toBe("outreachv2");
    await expect(
      call(priyaJob, "integrations.connect", {
        target: "custom",
        route: "remote",
        owner: "person",
        settings: { url: fake.url, name: "--42--" },
      }),
    ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("no letters") });
  });

  it("says a server asks for a sign-in or a key, not that it refused one, when no key was given", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } });
    const info = (await call(priyaJob, "integrations.connect", {
      target: "custom",
      route: "remote",
      owner: "person",
      settings: { url: fake.url, name: "outreach" },
    })) as Info;
    expect(info.state).toBe("needs_authorization");
    expect(info.keyRefused).toBeUndefined();
    expect(info.lastError).toContain("asks for a sign-in or a key");
    const fixed = (await call(priya, "integrations.update", {
      connectionId: info.id,
      owner: "person",
      credential: "key-123",
    })) as Info;
    expect(fixed.state).toBe("connected");
  });

  it("changes a connection in place: a new key reconnects it, off hides its tools, on brings them back", async () => {
    const info = await connectNotes({ credential: "wrong" });
    expect(info.state).not.toBe("connected");
    const fixed = (await call(sam, "integrations.update", {
      connectionId: info.id,
      credential: "key-123",
    })) as Info;
    expect(fixed.state).toBe("connected");
    expect(visible(priyaJob)).toContain("int.notes.echo");

    const off = (await call(sam, "integrations.update", { connectionId: info.id, enabled: false })) as Info;
    expect(off.state).toBe("disabled");
    expect(visible(priyaJob)).not.toContain("int.notes.echo");
    const on = (await call(sam, "integrations.update", { connectionId: info.id, enabled: true })) as Info;
    expect(on.state).toBe("connected");
    expect(audit.actions()).toContain("integration.updated");
    await expect(
      call(priya, "integrations.update", { connectionId: info.id, enabled: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("copying connections to other spaces", () => {
  it("copies a space connection with its key and secret headers, connected there", async () => {
    const info = await connectNotes();
    const out = (await call(sam, "integrations.copy", {
      connectionIds: [info.id],
      toSpaces: ["spc_beta"],
    })) as {
      results: { status: string; name: string; spaceId: string }[];
    };
    expect(out.results).toEqual([
      expect.objectContaining({ spaceId: "spc_beta", name: "notes", status: "copied" }),
    ]);
    const listed = (await registry.call({
      principal: sam,
      tool: "integrations.list",
      input: {},
      space: "spc_beta",
    })) as {
      items: Info[];
    };
    expect(listed.items).toEqual([expect.objectContaining({ name: "notes", state: "connected" })]);
    expect(audit.events.some((e) => (e.details as { copiedFrom?: unknown } | undefined)?.copiedFrom)).toBe(
      true,
    );
  });

  it("is only for admins of every space it copies into", async () => {
    const info = await connectNotes();
    await expect(
      call(priya, "integrations.copy", { connectionIds: [info.id], toSpaces: ["spc_beta"] }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(sam, "integrations.copy", { connectionIds: [info.id], toSpaces: ["spc_nowhere"] }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("OAuth (MCP authorization)", () => {
  async function connectOAuth() {
    fake = await startFakeMcp({ oauth: true });
    return (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "linear" },
    })) as Info;
  }
  const authorize = (id: string, callback?: { code: string; state: string }) =>
    call(sam, "integrations.authorize", { connectionId: id, ...(callback ? { callback } : {}) }) as Promise<
      { status: "redirect"; url: string } | { status: "authorized"; connection: Info }
    >;

  it("discovers the server, registers, sends a PKCE challenge, then exchanges the code", async () => {
    const info = await connectOAuth();
    expect(info.state).toBe("needs_authorization");
    expect(info.keyRefused).toBeUndefined();
    expect(visible(priyaJob).filter((n) => n.startsWith("int."))).toEqual([]);

    const started = await authorize(info.id);
    expect(started.status).toBe("redirect");
    const url = new URL((started as { url: string }).url);
    expect(url.origin).toBe(fake?.origin);
    expect(url.pathname).toBe("/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get("redirect_uri")).toBe(
      `https://turnpanel.example.org/oauth/callback/${info.id}`,
    );
    expect(fake?.oauth.registrations[0]).toMatchObject({ token_endpoint_auth_method: "none" });

    const back = fake?.oauth.approve(url.toString()) as { code: string; state: string };
    const done = await authorize(info.id, back);
    expect(done.status).toBe("authorized");
    expect((done as { connection: Info }).connection).toMatchObject({ state: "connected" });
    expect(fake?.oauth.tokenRequests[0]?.get("code_verifier")).toMatch(/^[\w.~-]{43,}$/);
    expect(visible(priyaJob)).toContain("int.linear.echo");

    await call(priyaJob, "int.linear.echo", { text: "hi" });
    expect(fake?.calls.at(-1)?.authorization).toBe("Bearer at-1");
    expect(audit.actions()).toContain("integration.connected");
  });

  it("registers again and finishes sign-in after switching from a domain to the tunnel", async () => {
    const info = await connectOAuth();
    const first = (await authorize(info.id)) as { url: string };
    const oldCallback = new URL(first.url).searchParams.get("redirect_uri");
    const oldGrant = fake?.oauth.approve(first.url) as { code: string; state: string };

    publicBase = "https://sam-studio.tunnel.example.org";
    const callback = `${publicBase}/oauth/callback/${info.id}`;
    await expect(authorize(info.id, oldGrant)).rejects.toMatchObject({ code: "invalid_input" });

    const next = (await authorize(info.id)) as { status: string; url: string };
    expect(next.status).toBe("redirect");
    expect(new URL(next.url).searchParams.get("redirect_uri")).toBe(callback);
    expect(fake?.oauth.registrations.map((registration) => registration.redirect_uris)).toEqual([
      [oldCallback],
      [callback],
    ]);
    const done = await authorize(info.id, fake?.oauth.approve(next.url) as { code: string; state: string });
    expect(done).toMatchObject({ status: "authorized", connection: { state: "connected" } });
    expect(fake?.oauth.tokenRequests.at(-1)?.get("redirect_uri")).toBe(callback);
  });

  it("lets a sign-in replace a refused key, which would otherwise still be sent", async () => {
    fake = await startFakeMcp({ oauth: true });
    const info = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "linear" },
      credential: "stale",
    })) as Info;
    expect(info).toMatchObject({ state: "needs_authorization", keyRefused: true });
    const started = (await authorize(info.id)) as { url: string };
    const back = fake.oauth.approve(started.url) as { code: string; state: string };
    const done = (await authorize(info.id, back)) as { connection: Info };
    expect(done.connection.state).toBe("connected");
    expect(done.connection.keyRefused).toBeUndefined();
    expect(
      secrets
        .secrets("spc_alpha")
        .list()
        .map((s) => s.name),
    ).not.toContain(`integration.${info.id}.key`);
  });

  it("uses a client registered beforehand, with its scopes, instead of registering one", async () => {
    fake = await startFakeMcp({ oauth: true });
    const info = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "google", oauth: { clientId: "pre-1", scope: "read write" } },
      oauthClientSecret: "pre-secret",
    })) as Info;
    expect(info.state).toBe("needs_authorization");
    expect(JSON.stringify(info)).not.toContain("pre-secret");
    const started = (await authorize(info.id)) as { url: string };
    const url = new URL(started.url);
    expect(url.searchParams.get("client_id")).toBe("pre-1");
    expect(url.searchParams.get("scope")).toBe("read write");
    expect(fake.oauth.registrations).toEqual([]);
  });

  describe("a server that doesn't register clients (ElevenLabs')", () => {
    const connectTo = async (oauth: { metadataDocument?: boolean }) => {
      fake = await startFakeMcp({ oauth: { registration: false, ...oauth } });
      return (await call(sam, "integrations.connect", {
        target: "custom",
        route: "remote",
        settings: { url: fake.url, name: "voices" },
      })) as Info;
    };

    it("signs in with TurnPanel's client metadata document when the server takes one", async () => {
      const info = await connectTo({ metadataDocument: true });
      const clientId = `https://turnpanel.example.org/oauth/client/${info.id}`;
      const started = (await authorize(info.id)) as { status: string; url: string };
      expect(started.status).toBe("redirect");
      expect(new URL(started.url).searchParams.get("client_id")).toBe(clientId);
      expect(fake?.oauth.registrations).toEqual([]);
      // What the server fetches from that address: the client ID is the address, with this connection's return.
      expect(service.clientMetadataDocument("spc_alpha", info.id)).toMatchObject({
        client_id: clientId,
        client_name: "TurnPanel",
        redirect_uris: [`https://turnpanel.example.org/oauth/callback/${info.id}`],
        token_endpoint_auth_method: "none",
      });

      const done = await authorize(
        info.id,
        fake?.oauth.approve(started.url) as { code: string; state: string },
      );
      expect((done as { connection: Info }).connection).toMatchObject({ state: "connected" });
      expect(fake?.oauth.tokenRequests[0]?.get("client_id")).toBe(clientId);
      expect(fake?.oauth.tokenRequests[0]?.has("client_secret")).toBe(false);
      await call(priyaJob, "int.voices.echo", { text: "hi" });
      expect(fake?.calls.at(-1)?.authorization).toBe("Bearer at-1");
    });

    it("still registers with servers that can, without offering the document", async () => {
      fake = await startFakeMcp({ oauth: { metadataDocument: true } });
      const info = (await call(sam, "integrations.connect", {
        target: "custom",
        route: "remote",
        settings: { url: fake.url, name: "both" },
      })) as Info;
      const started = (await authorize(info.id)) as { url: string };
      expect(new URL(started.url).searchParams.get("client_id")).toBe("client-1");
      expect(fake.oauth.registrations).toHaveLength(1);
    });

    it("says what to do when it takes neither, then signs in with a client registered beforehand", async () => {
      const info = await connectTo({});
      const failure = await authorize(info.id).catch((e: Error) => e);
      expect(failure).toMatchObject({ code: "unavailable" });
      const message = (failure as Error).message;
      expect(message).not.toContain("Incompatible auth server");
      expect(message).toContain("doesn't let TurnPanel register itself");
      expect(message).toContain(`https://turnpanel.example.org/oauth/callback/${info.id}`);
      expect(message).toContain("client ID");
      expect(message).toContain("API keys");

      await call(sam, "integrations.update", {
        connectionId: info.id,
        settings: { oauth: { clientId: "pre-1" } },
      });
      const started = (await authorize(info.id)) as { url: string };
      expect(new URL(started.url).searchParams.get("client_id")).toBe("pre-1");
    });

    it("asks for a public HTTPS address when TurnPanel has none to offer the document from", async () => {
      publicBase = "http://192.0.2.10:7700";
      const info = await connectTo({ metadataDocument: true });
      await expect(authorize(info.id)).rejects.toMatchObject({
        message: expect.stringContaining("public HTTPS address"),
      });
      expect(service.clientMetadataDocument("spc_alpha", info.id)).toBeUndefined();
    });
  });

  it("keeps tokens as one broker-only integration secret, out of every response and the audit log", async () => {
    const info = await connectOAuth();
    const started = (await authorize(info.id)) as { url: string };
    await authorize(info.id, fake?.oauth.approve(started.url) as { code: string; state: string });
    const stored = secrets.secrets("spc_alpha").list();
    expect(stored.map((s) => [s.name, s.binding.mode])).toEqual([[`integration.${info.id}.oauth`, "broker"]]);
    const everything = JSON.stringify([await call(sam, "integrations.list"), audit.events]);
    expect(everything).not.toMatch(/at-1|rt-1/);
  });

  it("refuses a callback whose state doesn't match", async () => {
    const info = await connectOAuth();
    const started = (await authorize(info.id)) as { url: string };
    const back = fake?.oauth.approve(started.url) as { code: string; state: string };
    await expect(authorize(info.id, { ...back, state: "forged" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(authorize(info.id, { code: back.code, state: "" as string })).rejects.toBeDefined();
  });

  it("refreshes an expired token by itself", async () => {
    const info = await connectOAuth();
    const started = (await authorize(info.id)) as { url: string };
    await authorize(info.id, fake?.oauth.approve(started.url) as { code: string; state: string });
    fake?.oauth.expireAccessToken();
    await call(priyaJob, "int.linear.echo", { text: "later" });
    expect(fake?.oauth.tokenRequests.at(-1)?.get("grant_type")).toBe("refresh_token");
    expect(fake?.calls.at(-1)?.authorization).toBe("Bearer at-2");
  });

  it("asks for authorization again, and tells the admins, when refreshing fails", async () => {
    const info = await connectOAuth();
    const started = (await authorize(info.id)) as { url: string };
    await authorize(info.id, fake?.oauth.approve(started.url) as { code: string; state: string });
    fake?.oauth.revokeRefreshToken();
    await expect(call(priyaJob, "int.linear.echo", { text: "x" })).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("authorized again"),
    });
    const [now] = ((await call(sam, "integrations.list")) as { items: Info[] }).items;
    expect(now).toMatchObject({ state: "needs_authorization", tools: [] });
    expect(notices).toEqual([
      {
        spaceId: "spc_alpha",
        connectionId: info.id,
        personId: undefined,
        problem: "needs_authorization",
        message: expect.any(String),
      },
    ]);
    expect(
      audit.events.some((e) => e.action === "integration.failed" && e.reason === "needs_authorization"),
    ).toBe(true);
    expect(visible(priyaJob).filter((n) => n.startsWith("int."))).toEqual([]);
  });
});

describe("a local (stdio) MCP server", () => {
  it("runs through the launcher with plain settings only", async () => {
    const info = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "stdio",
      settings: {
        name: "local",
        command: process.execPath,
        args: [STDIO_SERVER],
        env: { GREETING: "hello" },
      },
    })) as Info;
    expect(info).toMatchObject({
      state: "connected",
      kind: "stdio_mcp",
      tools: ["int.local.whoami", "int.local.add"],
    });
    const sum = (await call(priyaJob, "int.local.add", { a: 2, b: 3 })) as { content: { text: string }[] };
    expect(sum.content[0]?.text).toBe("5");
    // Only the launcher's base environment and the connection's own variables reach the server.
    const who = (await call(priyaJob, "int.local.whoami")) as { content: { text: string }[] };
    expect(who.content[0]?.text).toBe("greeting=hello secret=absent");
  });

  const connectLocal = async () =>
    (await call(sam, "integrations.connect", {
      target: "custom",
      route: "stdio",
      settings: { name: "local", command: process.execPath, args: [STDIO_SERVER] },
    })) as Info;
  const stateOf = async (id: string) =>
    ((await call(sam, "integrations.list")) as { items: Info[] }).items.find((c) => c.id === id);

  it("starts again by itself as soon as the space's VM is running again", async () => {
    const info = await connectLocal();
    expect(info.state).toBe("connected");

    vmUp = false;
    await service.vmStatus("spc_alpha", "restarting");
    expect(await stateOf(info.id)).toMatchObject({ state: "failing", tools: [] });
    expect(visible(priyaJob)).not.toContain("int.local.add");

    vmUp = true;
    await service.vmStatus("spc_alpha", "running");
    expect(await stateOf(info.id)).toMatchObject({
      state: "connected",
      lastError: null,
      tools: ["int.local.whoami", "int.local.add"],
    });
    const sum = (await call(priyaJob, "int.local.add", { a: 2, b: 3 })) as { content: { text: string }[] };
    expect(sum.content[0]?.text).toBe("5");
    expect(
      audit.events.some(
        (e) => e.action === "integration.connected" && (e.details as { reconnected?: boolean })?.reconnected,
      ),
    ).toBe(true);
  });

  it("answers a call while it is down with 503 and Retry-After, not that the tool doesn't exist", async () => {
    const info = await connectLocal();
    vmUp = false;
    await service.vmStatus("spc_alpha", "stopped");

    const err = await call(priyaJob, "int.local.add", { a: 1, b: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(503);
    expect((err as ApiError).message).toContain("local (custom) is down and TurnPanel is reconnecting it");
    expect((err as ApiError).details).toMatchObject({
      integration: info.id,
      state: "failing",
      retryAfter: 5,
    });

    const env = { listener: "internal" as const, remoteAddress: "127.0.0.1" };
    const app = createApp({
      registry,
      auth: { authenticate: async () => priyaJob },
      trustedProxies: () => [],
    });
    const res = await app.request(
      "/api/v1/tools/int.local.add",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ a: 1, b: 1 }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(((await res.json()) as { code: string }).code).not.toBe("not_found");

    // A name no connection has is still unknown.
    await expect(call(priyaJob, "int.nothing.add")).rejects.toMatchObject({ code: "not_found" });
  });

  it("starts a dropped server again on the first call to one of its tools", async () => {
    const info = await connectLocal();
    // The VM came back while nobody was told, so the server is down although the VM is up.
    await service.vmStatus("spc_alpha", "stopped");
    expect((await stateOf(info.id))?.state).toBe("failing");

    const sum = (await call(priyaJob, "int.local.add", { a: 4, b: 5 })) as { content: { text: string }[] };
    expect(sum.content[0]?.text).toBe("9");
    expect((await stateOf(info.id))?.state).toBe("connected");
    // A tool the server doesn't have is still unknown once it is back.
    await expect(call(priyaJob, "int.local.missing")).rejects.toMatchObject({ code: "not_found" });
  });

  it("leaves a connection that was turned off alone", async () => {
    const info = await connectLocal();
    await call(sam, "integrations.update", { connectionId: info.id, enabled: false });
    await service.vmStatus("spc_alpha", "running");
    expect((await stateOf(info.id))?.state).toBe("disabled");
    await expect(call(priyaJob, "int.local.add", { a: 1, b: 1 })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("reports a command that isn't an MCP server", async () => {
    const info = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "stdio",
      settings: {
        name: "broken",
        command: process.execPath,
        args: ["-e", "console.error('boom'); process.exit(3)"],
      },
    })) as Info;
    expect(info.state).toBe("failing");
    expect(info.lastError).toContain("boom");
  });
});

describe("what a connection may reach", () => {
  it("won't connect to a server over plain http, or to a private address, unless the space's policy allows it", async () => {
    await service.closeAll();
    const strict = new IntegrationService({
      ...(service as unknown as { d: ConstructorParameters<typeof IntegrationService>[0] }).d,
      allowPrivateHost: () => false,
    });
    await expect(
      strict.connect(
        "spc_alpha",
        { personId: "usr_sam" },
        { target: "custom", route: "remote", owner: "space", settings: { url: "http://127.0.0.1:9/mcp" } },
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const info = await strict.connect(
      "spc_alpha",
      { personId: "usr_sam" },
      {
        target: "custom",
        route: "remote",
        owner: "space",
        settings: { url: "https://intranet.example.org/mcp", name: "intranet" },
      },
      () => undefined,
    );
    expect(info.state).toBe("failing");
    expect(info.lastError).toMatch(/private or special/);
  });

  it("refuses remote servers in air-gapped mode, and hides their tools from the broker", async () => {
    await service.closeAll();
    await setup({ TURNPANEL_AIR_GAP: "on" });
    await expect(
      call(sam, "integrations.connect", {
        target: "custom",
        route: "remote",
        settings: { url: "https://mcp.example.org/mcp" },
      }),
    ).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    // A local server is still fine: it never leaves the space.
    const local = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "stdio",
      settings: { name: "local", command: process.execPath, args: [STDIO_SERVER] },
    })) as Info;
    expect(local.state).toBe("connected");
  });

  it("rejects routes it doesn't know, and a server with no address", async () => {
    await expect(
      call(sam, "integrations.connect", { target: "nowhere", route: "remote" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      call(sam, "integrations.connect", { target: "custom", route: "remote" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("organization templates", () => {
  it("fill in a space's connection but hold no credentials", async () => {
    fake = await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } });
    const set = (await call(sam, "integrations.templates.set", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "company" },
    })) as { id: string };
    expect(((await call(priya, "integrations.templates.list")) as { items: unknown[] }).items).toHaveLength(
      1,
    );
    await expect(
      call(priya, "integrations.templates.set", { target: "custom", route: "remote" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const info = (await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      templateId: set.id,
      credential: "key-123",
    })) as Info;
    expect(info).toMatchObject({ state: "connected", name: "company" });
    await call(sam, "integrations.templates.set", { id: set.id, delete: true });
    expect(((await call(sam, "integrations.templates.list")) as { items: unknown[] }).items).toEqual([]);
  });
});

describe("trying a connection's tools from the page", () => {
  it("lists a connection's tools with the server's descriptions and schemas", async () => {
    const info = await connectNotes();
    const out = (await call(sam, "integrations.tools", { connectionId: info.id })) as {
      items: tools.IntegrationToolInfo[];
    };
    const create = out.items.find((t) => t.name === "int.notes.create_note");
    expect(create).toMatchObject({ remoteTool: "create_note", readOnly: false });
    expect(create?.inputSchema).toMatchObject({ required: ["title"] });
    expect(out.items.find((t) => t.name === "int.notes.echo")?.readOnly).toBe(true);
  });

  it("runs one tool, audits the run with its name but not its arguments, and marks the result as outside content", async () => {
    const info = await connectNotes();
    const out = (await call(sam, "integrations.run", {
      connectionId: info.id,
      tool: "int.notes.echo",
      input: { text: "page secret" },
    })) as Record<string, unknown>;
    expect(out).toMatchObject({ outsideContent: true, isError: false });
    expect(JSON.stringify(out.content)).toContain("echo: page secret");
    const run = audit.events.find((e) => e.action === "tool.called" && e.target?.name === "integrations.run");
    expect(run).toMatchObject({ outcome: "success", details: { tool: "int.notes.echo" } });
    expect(JSON.stringify(audit.events)).not.toContain("page secret");
  });

  it("only reaches the connection's own tools", async () => {
    const info = await connectNotes();
    await expect(
      call(sam, "integrations.run", { connectionId: info.id, tool: "jobs.list" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("an agent connecting a server (integrations.md section 5)", () => {
  const samJob = jobToken("usr_sam", "spc_alpha", "job_sam");

  it("connects one with the job owner's rights, and never takes a key", async () => {
    fake = await startFakeMcp({});
    expect(visible(priyaJob)).toEqual(
      expect.arrayContaining(["integrations.catalogue", "integrations.list", "integrations.connect"]),
    );
    const info = (await call(samJob, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "notes" },
    })) as Info;
    expect(info).toMatchObject({ state: "connected", owner: "space", createdBy: "usr_sam" });
    expect(visible(priyaJob)).toContain("int.notes.echo");

    // A member's job connects only for its owner, as the member could.
    await expect(
      call(priyaJob, "integrations.connect", {
        target: "custom",
        route: "remote",
        settings: { url: fake.url },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(priyaJob, "integrations.connect", {
        target: "custom",
        route: "remote",
        owner: "person",
        settings: { url: fake.url, name: "mine" },
        credential: "key-123",
      }),
    ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("can't pass a key") });
  });

  it("only starts an OAuth sign-in, which the person's browser finishes", async () => {
    fake = await startFakeMcp({ oauth: true });
    const info = (await call(samJob, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: fake.url, name: "linear" },
    })) as Info;
    expect(info.state).toBe("needs_authorization");
    const started = (await call(samJob, "integrations.authorize", { connectionId: info.id })) as {
      url: string;
    };
    const back = fake.oauth.approve(started.url) as { code: string; state: string };
    await expect(
      call(samJob, "integrations.authorize", { connectionId: info.id, callback: back }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const done = (await call(sam, "integrations.authorize", { connectionId: info.id, callback: back })) as {
      status: string;
    };
    expect(done.status).toBe("authorized");
  });

  it("leaves disconnecting and linking spaces to people", () => {
    expect(visible(samJob)).not.toContain("integrations.disconnect");
    expect(visible(samJob)).not.toContain("integrations.linkSpace");
    expect(visible(samJob)).not.toContain("integrations.run");
  });
});

describe("what a server asks of a person, and everything else it sends (integrations.md section 4)", () => {
  const samJob = jobToken("usr_sam", "spc_alpha", "job_sam");

  async function connectEverything() {
    everything = await startEverythingMcp();
    await call(sam, "integrations.connect", {
      target: "custom",
      route: "remote",
      settings: { url: everything.url, name: "bookings" },
    });
  }

  it("asks the person in the calling job for a form, and gives the server their answer", async () => {
    await connectEverything();
    answer = () => ({ action: "accept", content: { name: "Sam Rivera", people: 3, room: "maple" } });
    const result = (await call(samJob, "int.bookings.book_room")) as Record<string, unknown>;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      jobId: "job_sam",
      tool: "int.bookings.book_room",
      request: { server: "bookings", mode: "form", message: "A few details for the booking." },
    });
    const schema = asked[0]?.request.requestedSchema as { properties: object } | undefined;
    expect(Object.keys(schema?.properties ?? {})).toEqual([
      "name",
      "email",
      "people",
      "budget",
      "window",
      "room",
      "size",
      "extras",
    ]);
    expect(result).toMatchObject({
      isError: false,
      structuredContent: { room: "maple", people: 3, reference: "BK-1042" },
    });
  });

  it("passes a decline or a cancel on as it is", async () => {
    await connectEverything();
    answer = () => ({ action: "cancel" });
    const result = (await call(samJob, "int.bookings.book_room")) as { content: { text: string }[] };
    expect(result.content[0]?.text).toBe("The person chose to cancel.");
  });

  it("asks to open a page (URL mode) and says what the person did", async () => {
    await connectEverything();
    answer = () => ({ action: "accept" });
    const result = (await call(samJob, "int.bookings.pay_deposit")) as { content: { text: string }[] };
    expect(asked[0]?.request).toEqual({
      server: "bookings",
      mode: "url",
      message: "Pay the 20.00 deposit to hold the room.",
      url: "https://pay.example.com/checkout/BK-1042",
    });
    expect(result.content[0]?.text).toBe("Payment page: accept.");
  });

  it("answers an input_required result (MCP 2026-07-28) and sends the call again with the answers and state", async () => {
    await connectEverything();
    answer = () => ({ action: "accept", content: { sure: true } });
    const result = (await call(samJob, "int.bookings.confirm_booking")) as { content: { text: string }[] };
    expect(asked[0]?.request).toMatchObject({ mode: "form", message: "Confirm the booking?" });
    expect(result.content[0]?.text).toBe('Confirmation: accept {"sure":true} (state state-BK-1042).');
  });

  it("asks for the pages an older server says a call needs (-32042), then tries once more", async () => {
    await connectEverything();
    answer = () => ({ action: "accept" });
    const result = (await call(samJob, "int.bookings.open_door")) as { content: { text: string }[] };
    expect(asked[0]?.request).toMatchObject({ mode: "url", url: "https://id.example.com/sign-in?door=2" });
    expect(result.content[0]?.text).toBe("The door is open.");
  });

  it("declines when it can't tell whose call it is: none from a job", async () => {
    await connectEverything();
    answer = () => ({ action: "accept", content: { name: "Sam Rivera", people: 2 } });
    const direct = (await call(apiKey("usr_sam", "act", ["spc_alpha"]), "int.bookings.book_room").catch(
      (e) => e,
    )) as {
      content?: { text: string }[];
    };
    expect(asked).toHaveLength(0);
    expect(direct.content?.[0]?.text).toBe("The person chose to decline.");
  });

  it("keeps every content block, the error flag, progress and the server's log", async () => {
    await connectEverything();
    const media = (await call(samJob, "int.bookings.show_media")) as { content: { type: string }[] };
    expect(media.content.map((c) => c.type)).toEqual([
      "text",
      "image",
      "audio",
      "resource",
      "resource_link",
      "text",
      "hologram",
    ]);
    const failed = (await call(samJob, "int.bookings.fail")) as { isError: boolean };
    expect(failed.isError).toBe(true);
    await call(samJob, "int.bookings.check_calendar", { steps: 3 });
    expect(progressed.map((p) => p.progress)).toEqual([
      { message: "Day 1 of 3", progress: 1, total: 3 },
      { message: "Day 2 of 3", progress: 2, total: 3 },
      { message: "Day 3 of 3", progress: 3, total: 3 },
    ]);
    expect(progressed.every((p) => p.jobId === "job_sam" && p.tool === "int.bookings.check_calendar")).toBe(
      true,
    );
    const list = (await call(sam, "integrations.list")) as { items: Info[] };
    const log = list.items.find((i) => i.name === "bookings")?.log ?? [];
    expect(log.map((l) => l.text)).toEqual(
      expect.arrayContaining(["Checked day 1 of 3.", "The booking desk is closed."]),
    );
  });

  it("reads a tool's interactive view (MCP Apps) for the person, and says when a tool has none", async () => {
    await connectEverything();
    expect(
      await call(sam, "integrations.appView", { tool: "mcp__turnpanel__int_bookings_room_view" }),
    ).toEqual({
      available: true,
      uri: "ui://bookings/room-view",
      server: "bookings",
    });
    const view = (await call(sam, "integrations.appView", {
      tool: "turnpanel.int_bookings_room_view",
      read: true,
    })) as {
      html: string;
      csp: unknown;
    };
    expect(view.html).toContain("ui/initialize");
    expect(view.csp).toEqual({ connectDomains: [], resourceDomains: [] });
    expect(await call(sam, "integrations.appView", { tool: "int.bookings.fail" })).toEqual({
      available: false,
    });
  });

  it("lists and reads a server's resources and templates, and fills in its prompts", async () => {
    await connectEverything();
    const listed = (await call(samJob, "integrations.resources")) as { items: Record<string, unknown>[] };
    expect(listed.items).toEqual([
      {
        connection: "bookings",
        uri: "bookings://rooms",
        name: "rooms",
        title: "All rooms",
        mimeType: "application/json",
      },
      {
        connection: "bookings",
        uri: "ui://bookings/room-view",
        name: "room-view",
        title: "Room view",
        mimeType: "text/html;profile=mcp-app",
      },
      {
        connection: "bookings",
        uri: "bookings://rooms/{name}",
        name: "room",
        template: true,
        title: "One room",
        mimeType: "application/json",
      },
    ]);
    const read = (await call(samJob, "integrations.readResource", {
      connection: "bookings",
      uri: "bookings://rooms/maple",
    })) as { outsideContent: boolean; contents: { text: string }[] };
    expect(read.outsideContent).toBe(true);
    expect(JSON.parse(read.contents[0]?.text ?? "{}")).toMatchObject({ name: "maple", seats: 12 });
    await expect(
      call(samJob, "integrations.readResource", { connection: "bookings", uri: "bookings://rooms/attic" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    const prompts = (await call(samJob, "integrations.prompts")) as { items: unknown[] };
    expect(prompts.items).toEqual([
      {
        connection: "bookings",
        name: "plan_meeting",
        title: "Plan a meeting",
        description: "A prompt to plan a meeting in a room.",
        arguments: [
          { name: "topic", description: "What the meeting is about", required: true },
          { name: "room", description: "Which room", required: false },
        ],
      },
    ]);
    const prompt = (await call(samJob, "integrations.getPrompt", {
      connection: "bookings",
      name: "plan_meeting",
      arguments: { topic: "the roadmap" },
    })) as { messages: { content: { text: string } }[] };
    expect(prompt.messages[0]?.content.text).toBe("Plan a meeting about the roadmap in juniper.");
  });

  it("offers no sampling or roots, which MCP 2026-07-28 deprecates, so the server degrades", async () => {
    await connectEverything();
    const sampled = (await call(samJob, "int.bookings.ask_model")) as { content: { text: string }[] };
    expect(sampled.content[0]?.text).toMatch(/^No sampling:/);
    const roots = (await call(samJob, "int.bookings.list_roots")) as { content: { text: string }[] };
    expect(roots.content[0]?.text).toMatch(/^No roots:/);
  });
});

it("uses catalogue display labels and humanised custom connection names in tool activity", async () => {
  fake = await startFakeMcp({ requireHeader: { name: "authorization", value: "Bearer key-123" } });
  await call(sam, "integrations.connect", {
    target: "linear",
    route: "remote",
    settings: { url: fake.url },
    credential: "key-123",
  });
  expect(
    registry.visibleTo(priyaJob, "spc_alpha").find((t) => t.name === "int.linear.echo")?.display?.name,
  ).toBe("Linear");
  await connectNotes();
  expect(
    registry.visibleTo(priyaJob, "spc_alpha").find((t) => t.name === "int.notes.echo")?.display?.name,
  ).toBe("Notes");
});
