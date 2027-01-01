import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { type RunningServer, startServer } from "./server.js";
import { FakeHarness, settle } from "./testing/fake-harness.js";
import { ownProxyPort } from "./testing/proxy-env.js";

/**
 * Every finished feature working together in one server: secrets, memory over MCP, notifications, health,
 * the rail, account, the audit log (docs/specs, "Integration"). Each test builds on the one before.
 */

const harness = new FakeHarness("pi");
let server: RunningServer;
let cookie = "";
const owner = { name: "Sam Rivera", email: "sam@example.org", password: "lantern-orchard-91-kettle" };

async function api(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${server.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: server.url, cookie, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const tool = (name: string, input: unknown = {}, space?: string) =>
  api(space ? `/api/v1/spaces/${space}/tools/${name}` : `/api/v1/tools/${name}`, input);

const waitFor = async (check: () => Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
};

beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-int-e2e-"));
  server = await startServer({
    config: loadServerConfig({
      env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort },
      platform: "darwin",
      home: dataDir,
    }),
    secretKey: randomBytes(32),
    listen: "127.0.0.1:0",
    adapters: () => new Map([["pi", harness]]),
    log: () => {},
  });
}, 60_000);

afterAll(async () => {
  await server?.stop();
});

describe("the whole server, end to end", () => {
  let space: string;

  it("sets up the owner and signs them in", async () => {
    expect((await api("/api/v1/setup", owner)).status).toBe(200);
    const res = await api("/api/auth/sign-in/email", { email: owner.email, password: owner.password });
    expect(res.status).toBe(200);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    space = server.superSpaceId;
    expect((await tool("people.me")).body.person).toMatchObject({ role: "owner" });
  });

  it("serves a space file's bytes for previews and downloads, with ranges, only to someone signed in", async () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    const written = await tool(
      "files.write",
      { path: "/space/raw-check.bin", encoding: "base64", content: bytes.toString("base64") },
      space,
    );
    expect(written.body).toMatchObject({ path: "/space/raw-check.bin" });
    const url = `${server.url}/api/v1/spaces/${space}/files/raw?path=${encodeURIComponent("/space/raw-check.bin")}`;
    const whole = await fetch(`${url}&download=1`, { headers: { cookie } });
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);
    const part = await fetch(url, { headers: { cookie, range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(10, 20))).toBe(true);
    expect((await fetch(url)).status).toBe(401);
  });

  it("serves connections' client metadata documents without a session, and nothing for unknown ones", async () => {
    // The authorization server fetches it with no cookie, so it answers 404 here, not 401. Over plain http
    // (this test's address) no connection offers one: the document's address has to be HTTPS.
    const res = await fetch(`${server.url}/oauth/client/int_unknown`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("delivers a space secret to a job's environment and keeps it out of the job's events", async () => {
    const value = "sk-test-0123456789abcdef";
    const set = await tool(
      "secrets.set",
      { name: "DEPLOY_TOKEN", owner: "space", value, binding: { mode: "env", env: "DEPLOY_TOKEN" } },
      space,
    );
    expect(set.status).toBe(200);
    expect(JSON.stringify(set.body)).not.toContain(value);

    const started = await tool("jobs.start", { message: { text: "deploy it" } }, space);
    const jobId = started.body.id as string;
    await waitFor(async () => harness.sessions.length > 0);
    expect(harness.last.launch.env.DEPLOY_TOKEN).toBe(value);
    // On the host a job's HOME is the person's own home in the space, where their harness sign-ins are kept.
    expect(harness.last.launch.env.HOME).toBe(harness.last.launch.home);
    expect(harness.last.launch.home).toMatch(/[\\/]home[\\/]m-[a-z0-9]+$/);

    harness.last.reply(`Deployed with ${value}`);
    await settle();
    await waitFor(async () => (await tool("jobs.get", { jobId }, space)).body.job.status === "idle");
    const events = (await tool("jobs.get", { jobId }, space)).body.events as {
      kind: string;
      data: { text?: string };
    }[];
    const answer = events.find((e) => e.kind === "message.assistant");
    expect(answer?.data.text).toBe("Deployed with ‹secret:DEPLOY_TOKEN›");
    expect(JSON.stringify(events)).not.toContain(value);
    expect(events.some((e) => e.kind === "notice")).toBe(true);
  });

  it("saves a memory through MCP with a key, finds it again, and offers it as a resource", async () => {
    const created = await tool("keys.create", { name: "Memory test", scope: "manage", spaceIds: [space] });
    const key = created.body.value as string;
    const mcp = new Client({ name: "e2e", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp/spaces/${space}`), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
      }),
    );
    const saved = await mcp.callTool({
      name: "memory_save",
      arguments: {
        name: "colours",
        description: "Sam's favourite colour",
        kind: "preference",
        body: "Sam likes teal.",
        pinned: true,
      },
    });
    expect(saved.isError).toBeFalsy();
    const found = await mcp.callTool({ name: "memory_search", arguments: { query: "favourite colour" } });
    expect(JSON.stringify(found.structuredContent)).toContain("colours");

    const resources = await mcp.listResources();
    expect(resources.resources.map((r) => r.name)).toContain("memory/colours");
    const read = await mcp.readResource({
      uri: resources.resources.find((r) => r.name === "memory/colours")?.uri as string,
    });
    expect(JSON.stringify(read.contents)).toContain("teal");
    await mcp.close();

    // Secrets never get into memory.
    const refused = await tool(
      "memory.save",
      { name: "leak", description: "x", kind: "preference", body: "token sk-test-0123456789abcdef" },
      space,
    );
    expect(refused.status).toBe(400);
  });

  it("puts instructions and pinned memories into a job's context", async () => {
    const jobToken = harness.last.launch.env.TURNPANEL_TOKEN as string;
    const ctx = await fetch(`${server.url}/api/v1/spaces/${space}/tools/context.get`, {
      method: "POST",
      headers: { authorization: `Bearer ${jobToken}`, "content-type": "application/json" },
      body: "{}",
    });
    // The direct listener refuses job tokens; the internal one answers them.
    expect(ctx.status).toBe(401);
    const internal = harness.last.launch.env.TURNPANEL_URL as string;
    const res = await fetch(`${internal}/api/v1/spaces/${space}/tools/context.get`, {
      method: "POST",
      headers: { authorization: `Bearer ${jobToken}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pinnedMemories: { name: string }[] };
    expect(body.pinnedMemories.map((m) => m.name)).toContain("colours");
  });

  it("makes a notification when a job needs an approval, and a rail marker for it", async () => {
    const rail: { spaceId: string; attention: number; running: boolean }[] = [];
    const ws = new WebSocket(`${server.url.replace("http", "ws")}/api/v1/stream`, {
      headers: { cookie, origin: server.url },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ op: "sub", id: "r", topic: "workspace:rail" }));
        resolve();
      });
      ws.on("error", reject);
    });
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      if (f.op === "event") rail.push(f.event);
    });

    const started = await tool("jobs.start", { message: { text: "remove the build folder" } }, space);
    const jobId = started.body.id as string;
    await waitFor(async () => harness.sessions.length > 1);
    harness.last.emit({
      kind: "approval.requested",
      data: {
        approvalId: "apr_e2e",
        title: "Run rm -rf build",
        detail: "in /work",
        options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      },
    });
    const needsYou = async () =>
      (await tool("notifications.list", {})).body.items.filter(
        (n: { type: string }) => n.type === "needs_you",
      );
    await waitFor(async () => (await needsYou()).length > 0);
    const list = (await tool("notifications.list", {})).body;
    expect((await needsYou())[0]).toMatchObject({
      spaceId: space,
      link: { route: expect.stringContaining(jobId) },
    });
    expect(list.unread).toBeGreaterThan(0);
    await waitFor(async () => rail.some((m) => m.spaceId === space && m.attention === 1));

    await tool("jobs.respond", { jobId, requestId: "apr_e2e", optionId: "allow" }, space);
    await waitFor(async () => rail.some((m) => m.spaceId === space && m.attention === 0));
    ws.close();
    harness.last.reply("Removed.");
    await settle();
  });

  it("answers the health checks, over the tool and the plain endpoint", async () => {
    expect((await api("/api/v1/health")).body).toEqual({ ok: true });
    // Scheduled verification is asynchronous. A manual check joins the startup full scan.
    expect((await tool("audit.verify")).body.ok).toBe(true);
    const checks = await tool("health.checks");
    expect(checks.status).toBe(200);
    expect(checks.body.checks.length).toBeGreaterThan(3);
    expect(checks.body.checks.find((c: { id: string }) => c.id === "node.audit_chain")).toMatchObject({
      status: "pass",
    });
    const scoped = await tool("health.checks", { space });
    expect(scoped.status).toBe(200);
  });

  it("shows the account as not connected, with every feature off because this build has no add-on", async () => {
    const info = (await tool("account.get")).body;
    expect(info).toMatchObject({
      connected: false,
      addon: { available: false, reason: expect.stringContaining("This needs the TurnPanel add-on") },
      features: { hostedModels: { available: false, reason: "addon_missing" } },
    });
    const health = (await tool("health.checks")).body as { checks: { id: string; status: string }[] };
    expect(health.checks.find((c) => c.id === "node.addon")).toMatchObject({ status: "info" });
  });

  it("verifies the audit log, which recorded all of it", async () => {
    const verify = await tool("audit.verify");
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ ok: true, firstBreak: null });
    const actions = server.audit.query({}, { limit: 1000 }).events.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(["secret.delivered", "memory.saved", "approval.resolved", "key.created"]),
    );
    const activity = await tool("activity.list", {}, space);
    expect(activity.status).toBe(200);
  });

  it("rejects removed local speech modes", async () => {
    expect((await tool("voice.start", { mode: "dictation" }, space)).status).toBe(400);
    expect((await tool("voice.start", { mode: "local" }, space)).status).toBe(400);
  });
});
