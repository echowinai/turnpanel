import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  agentTools,
  jobTools,
  type Principal,
  serviceTools,
  spaceTools,
  terminalTools,
} from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { type Authenticator, createApp } from "../http/app.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit } from "../testing/fakes.js";
import { mountMcp } from "./mcp.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member")
  .person("usr_dana", "owner")
  .director("spc_dana_director", "usr_dana");

let slowMs = 0;

function client(path: string, token = "tp_key_test") {
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit);
  registry.implement(jobTools.jobsStop, async () => {
    await new Promise((resolve) => setTimeout(resolve, slowMs));
    return { ok: true as const };
  });
  registry.implement(terminalTools.terminalRun, (_input, ctx) => ({
    output: ctx.spaceId ?? "",
    exitCode: 0,
    timedOut: false,
    truncated: false,
  }));
  registry.implement(spaceTools.spacesList, () => ({ items: [] }));
  registry.implement(agentTools.toolsSearch, () => ({ items: [] }));
  if (token === "tp_job_desktop") {
    registry.implement(serviceTools.desktopStep, () => ({
      status: "observed" as const,
      jpeg: "YWJj",
      windows: [],
      controls: [],
    }));
    registry.implement(agentTools.toolsCall, (input, ctx) => ctx.call(input.name, input.input));
  }
  const auth: Authenticator = {
    async authenticate(headers, origin) {
      if (headers.get("authorization") === "Bearer tp_job_desktop")
        return {
          caller: "job",
          personId: "usr_sam",
          jobId: "job_display",
          spaces: ["spc_alpha"],
          ...origin,
        } as Principal;
      if (headers.get("authorization") === "Bearer tp_job_director")
        return {
          caller: "director",
          personId: "usr_dana",
          workspaceRole: "owner",
          spaces: "all",
          jobId: "job_director",
          directorSpaceId: "spc_dana_director",
          ...origin,
        } as Principal;
      return headers.get("authorization") === "Bearer tp_key_test"
        ? ({
            caller: "key",
            personId: "usr_sam",
            scope: "act",
            spaces: ["spc_alpha"],
            keyId: "key_1",
            ...origin,
          } as Principal)
        : null;
    },
  };
  const app = createApp({
    registry,
    auth,
    trustedProxies: () => [],
    mount: (a) => mountMcp(a, { registry, serverVersion: "0.0.0", instructions: () => "Test space." }),
  });
  const transport = new StreamableHTTPClientTransport(new URL(`http://test${path}`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (input, init) =>
      app.request(new Request(input, init), undefined, { listener: "direct", remoteAddress: "10.0.0.8" }),
  });
  const raw = (init: RequestInit) =>
    app.request(new Request(`http://test${path}`, init), undefined, {
      listener: "direct",
      remoteAddress: "10.0.0.8",
    });
  return { mcp: new Client({ name: "test", version: "1" }), transport, audit, raw };
}

describe("MCP", () => {
  it("returns desktop images directly to the calling harness through core MCP and the tool proxy", async () => {
    const { mcp, transport } = client("/mcp/spaces/spc_alpha?tools=core", "tp_job_desktop");
    await mcp.connect(transport);
    try {
      expect((await mcp.listTools()).tools.map((t) => t.name)).toContain("desktop_step");
      for (const name of ["desktop_step", "tools_call"]) {
        const input = { action: "observe" };
        const result = await mcp.callTool({
          name,
          arguments: name === "tools_call" ? { name: "desktop.step", input } : input,
        });
        expect(result.content).toEqual([
          { type: "text", text: JSON.stringify({ status: "observed", windows: [], controls: [] }) },
          { type: "image", mimeType: "image/jpeg", data: "YWJj" },
        ]);
        expect(result.structuredContent).not.toHaveProperty("jpeg");
      }
    } finally {
      await mcp.close();
    }
  });
  it("lists space tools with underscore names on a space endpoint", async () => {
    const { mcp, transport } = client("/mcp/spaces/spc_alpha");
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual(["jobs_stop", "tools_search"]);
    expect(mcp.getInstructions()).toBe("Test space.");
    expect(tools[0]?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  // Antigravity refused even "hi" once a space's full tool list took its message budget.
  it("lists only the core tools with ?tools=core, and still answers a tool it didn't list", async () => {
    const { mcp, transport } = client("/mcp/spaces/spc_alpha?tools=core");
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual(["tools_search"]);
    const ok = await mcp.callTool({ name: "jobs_stop", arguments: { jobId: "job_1" } });
    expect(ok.isError).toBeFalsy();
  });

  it("takes a space argument on /mcp and goes through the broker", async () => {
    const { mcp, transport, audit } = client("/mcp");
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual(["jobs_stop", "spaces_list", "tools_search"]);
    expect(tools[0]?.inputSchema.required).toContain("space");
    expect(tools.find((t) => t.name === "spaces_list")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    const ok = await mcp.callTool({ name: "jobs_stop", arguments: { space: "spc_alpha", jobId: "job_1" } });
    expect(ok.isError).toBeFalsy();
    const denied = await mcp.callTool({
      name: "jobs_stop",
      arguments: { space: "spc_other", jobId: "job_1" },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.parse((denied.content as { text: string }[])[0]?.text ?? "{}")).toMatchObject({
      code: "forbidden",
    });
    expect(audit.actions()).toEqual(["tool.called", "access.denied"]);
  });

  // Ticket #199: Claude Code opens the server's own event stream with a GET and, when it closes, opens it again every
  // second for as long as it runs. A stateless endpoint has none to offer, which a 405 says once.
  it("answers GET and DELETE with 405, before anything else, so a client stops asking", async () => {
    const { raw } = client("/mcp/spaces/spc_alpha");
    for (const method of ["GET", "DELETE"]) {
      const res = await raw({ method, headers: { accept: "text/event-stream" } });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("answers a tool call as an event stream and everything else as JSON, and a slow call still finishes", async () => {
    const { raw } = client("/mcp/spaces/spc_alpha");
    const post = (body: unknown) =>
      raw({
        method: "POST",
        headers: {
          authorization: "Bearer tp_key_test",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify(body),
      });
    const listed = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.headers.get("content-type")).toContain("application/json");
    slowMs = 300;
    try {
      const called = await post({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "jobs_stop", arguments: { jobId: "job_1" } },
      });
      // The headers come before the tool has finished, so the client's request timeout isn't waiting on the tool.
      expect(called.headers.get("content-type")).toContain("text/event-stream");
      const text = await called.text();
      expect(text).toContain('"id":2');
      expect(text).toContain("ok");
    } finally {
      slowMs = 0;
    }
  });

  it("serves a client end to end with tool calls streamed", async () => {
    const { mcp, transport } = client("/mcp/spaces/spc_alpha");
    await mcp.connect(transport);
    const ok = await mcp.callTool({ name: "jobs_stop", arguments: { jobId: "job_1" } });
    expect(ok.isError).toBeFalsy();
    await mcp.close();
  });
});

describe("MCP for a Director", () => {
  it("lists its core tools, takes a space or works in its own Director space", async () => {
    const { mcp, transport, audit } = client("/mcp?tools=core", "tp_job_director");
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    // spaces.list is a Director core tool; jobs.stop isn't listed but still answers by its name.
    expect(tools.map((t) => t.name).sort()).toEqual(["spaces_list", "terminal_run", "tools_search"]);
    await mcp.callTool({ name: "terminal_run", arguments: { space: "spc_alpha", command: "pwd" } });
    expect(audit.events.at(-1)).toMatchObject({
      outcome: "success",
      actor: { type: "person", id: "usr_dana", via: "director" },
      context: { space: "spc_alpha" },
    });
    expect(tools.find((t) => t.name === "tools_search")?.inputSchema.required ?? []).not.toContain("space");
    await mcp.callTool({ name: "jobs_stop", arguments: { jobId: "job_x" } });
    expect(audit.events.at(-1)).toMatchObject({
      actor: { type: "person", id: "usr_dana", via: "director" },
      context: { space: "spc_dana_director" },
    });
  });
});
