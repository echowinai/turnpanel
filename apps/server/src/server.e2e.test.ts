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

beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-e2e-"));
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
});

afterAll(async () => {
  await server?.stop();
});

describe("a fresh organization, end to end", () => {
  it("asks for an owner, then refuses a second one", async () => {
    expect((await api("/api/v1/setup")).body).toEqual({
      needsOwner: true,
      ownerMadeElsewhere: false,
      variant: "server",
      web: true,
    });
    expect(server.setupLink()).toMatch(/\/setup\?token=/);
    const created = await api("/api/v1/setup", owner);
    expect(created.status).toBe(200);
    expect((await api("/api/v1/setup", { ...owner, email: "priya@example.org" })).status).toBe(409);
    expect(server.setupLink()).toBeNull();
  });

  it("does not issue a Personal session in Server Edition", async () => {
    const response = await fetch(`${server.url}/api/v1/personal/session`, {
      method: "POST",
      headers: { origin: server.url },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("signs the owner in and knows who they are", async () => {
    const res = await api("/api/auth/sign-in/email", { email: owner.email, password: owner.password });
    expect(res.status).toBe(200);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie).toContain("=");
    const me = await api("/api/v1/tools/people.me", {});
    expect(me.body.person).toMatchObject({ name: "Sam Rivera", role: "owner" });
  });

  it("shows the owner the Super Space and runs a job in it, streaming its events", async () => {
    const spaces = await api("/api/v1/tools/spaces.list", {});
    const superSpace = spaces.body.items.find((s: { kind: string }) => s.kind === "super");
    expect(superSpace).toMatchObject({ id: server.superSpaceId, status: "running", role: "admin" });

    const started = await api(`/api/v1/spaces/${server.superSpaceId}/tools/jobs.start`, {
      message: { text: "List what's in the folder" },
    });
    expect(started.status).toBe(200);
    const jobId = started.body.id as string;

    const ws = new WebSocket(`${server.url.replace("http", "ws")}/api/v1/stream`, {
      headers: { cookie, origin: server.url },
    });
    const seen: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => ws.send(JSON.stringify({ op: "sub", id: "s1", topic: `job:${jobId}` })));
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        if (frame.op === "error") reject(new Error(frame.message));
        seen.push(frame.event.kind);
        if (frame.event.kind === "turn.ended") resolve();
      });
      ws.on("error", reject);
      // The harness answers once the subscription has replayed the start of the job.
      setTimeout(() => harness.last.reply("Two files: notes.md and plan.md."), 50);
    });
    ws.close();
    expect(seen.slice(0, 3)).toEqual(["job.created", "turn.started", "message.user"]);
    expect(seen).toContain("message.assistant");
    await settle();
    const job = await api(`/api/v1/spaces/${server.superSpaceId}/tools/jobs.get`, { jobId });
    expect(job.body.job.status).toBe("idle");
    expect(harness.last.launch.env.TURNPANEL_TOKEN).toMatch(/^tp_job_/);
  });

  it("refuses a job token on the direct listener", async () => {
    const res = await api(
      "/api/v1/tools/spaces.list",
      {},
      { cookie: "", authorization: `Bearer ${harness.last.launch.env.TURNPANEL_TOKEN}` },
    );
    expect(res.status).toBe(401);
  });

  it("creates an API key that works over MCP within its scope", async () => {
    const created = await api("/api/v1/tools/keys.create", {
      name: "Laptop",
      scope: "read",
      spaceIds: [server.superSpaceId],
    });
    expect(created.status).toBe(200);
    const key = created.body.value as string;
    expect(key).toMatch(/^tp_key_/);

    const mcp = new Client({ name: "e2e", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${server.url}/mcp/spaces/${server.superSpaceId}`), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
      }),
    );
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toContain("jobs_list");
    const list = await mcp.callTool({ name: "jobs_list", arguments: {} });
    expect(list.isError).toBeFalsy();
    const start = await mcp.callTool({ name: "jobs_start", arguments: { message: { text: "hi" } } });
    expect(start.isError).toBe(true);
    await mcp.close();
  });

  it("recorded all of it in a verifiable audit log", () => {
    const actions = server.audit.query({}, { limit: 500 }).events.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "session.sign_in",
        "job.started",
        "tool.called",
        "key.created",
        "access.denied",
      ]),
    );
  });
});
