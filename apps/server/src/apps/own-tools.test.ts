import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { toolAnnotations } from "@turnpanel/api";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { registerAgentTools } from "../agent/tools.js";
import { FakeLauncher } from "../harnesses/fake-process.js";
import { HostLauncher } from "../harnesses/host-launcher.js";
import type { AppEnv } from "../http/app.js";
import { mcpToolName, mountMcp } from "../mcp/mcp.js";
import { apiKey } from "../testing/fakes.js";
import { type AppsKit, PRIYA, SAM, SPACE, setupApps, VIEWER } from "./test-kit.js";

// Real tiny shell scripts through the host launcher: stdin, stdout, exit codes and signals are the real thing.
const posix = process.platform !== "win32";
const describePosix = posix ? describe : describe.skip;

const TOOL = {
  name: "add_book",
  description: "Add a book to the reading list.",
  input: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  program: "add-book",
};

const script = (body: string) => ({ path: "bin/add-book", content: `#!/bin/sh\n${body}\n` });

const ECHO = script(
  `read -r line
printf '{"got":%s,"app":"%s","tool":"%s","cwd":"%s","token":"%s","url":"%s"}' "$line" "$TURNPANEL_APP" "$TURNPANEL_APP_TOOL" "$(pwd)" "$TURNPANEL_TOKEN" "$TURNPANEL_URL"`,
);

let kit: AppsKit;

function setup(limits: { timeoutMs?: number; killGraceMs?: number; maxOutputBytes?: number } = {}) {
  kit = setupApps({
    withMemoryTool: true,
    programs: { launcher: () => new HostLauncher({ PATH: "/usr/bin:/bin" }), ...limits },
  });
}

afterEach(async () => {
  await kit.cleanup();
});

const tool = (appId: string) => `apps.${appId}.add_book`;

async function install(files = [ECHO], capabilities: string[] = ["storage"]) {
  const r = await kit.installed(files, { tools: [TOOL], capabilities });
  if (r.result.status === "needs_approval") {
    await kit.call(kit.principal(SAM), "apps.install", {
      appId: r.appId,
      approvedHash: r.result.manifestHash,
    });
  }
  return r.appId;
}

describePosix("an app's own tools", () => {
  it("join the registry on install and leave it on uninstall", async () => {
    setup();
    const created = (await kit.call(kit.principal(SAM), "apps.create", {
      name: "Reading list",
      template: "tracker",
    })) as { appId: string };
    const names = () =>
      kit.registry
        .visibleTo(kit.principal(SAM), SPACE)
        .map((t) => t.name)
        .filter((n) => n.startsWith("apps.app_"));
    expect(names()).toEqual([]);
    const appId = await install();
    expect(created.appId).not.toBe(appId);
    expect(names()).toEqual([tool(appId)]);
    expect(mcpToolName(tool(appId))).toBe(`apps_${appId}_add_book`);
    const listed = kit.registry.visibleTo(kit.principal(SAM), SPACE).find((t) => t.name === tool(appId));
    expect(listed?.description).toContain("Add a book");
    expect(listed?.display?.title).toBe("Add book");
    expect((listed as { inputJsonSchema?: unknown }).inputJsonSchema).toEqual(TOOL.input);

    await kit.call(kit.principal(SAM), "apps.uninstall", { appId, removeFiles: false });
    expect(names()).toEqual([]);
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("discovers app installs, manifest updates and removals through one linked MCP client", async () => {
    setup();
    registerAgentTools(kit.registry, {
      spaceName: () => "Reading room",
      personName: () => "Sam",
      jobHarness: () => undefined,
      instructions: () => [],
      pinnedMemories: () => [],
    });
    const app = new Hono<AppEnv>();
    app.use(async (c, next) => {
      c.set("principal", apiKey(SAM, "act", [SPACE]));
      c.set("requestId", "req_test");
      await next();
    });
    mountMcp(app, { registry: kit.registry, serverVersion: "0.0.0", instructions: () => "" });
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://mcp.example.org/mcp/spaces/${SPACE}`),
      {
        fetch: async (input, init) => app.request(input, init),
      },
    );
    try {
      await client.connect(transport);
      const cached = (await client.listTools()).tools;
      expect(cached.map(({ name }) => name)).toEqual(
        expect.arrayContaining(["tools_search", "tools_describe", "tools_call"]),
      );
      const search = () => client.callTool({ name: "tools_search", arguments: { query: "add_book" } });
      expect((await search()).structuredContent).toEqual({ items: [] });

      const appId = await install([script("cat")]);
      const name = tool(appId);
      const describeTool = () => client.callTool({ name: "tools_describe", arguments: { name } });
      const dispatch = (input: object) => client.callTool({ name: "tools_call", arguments: { name, input } });
      expect(cached.map((t) => t.name)).not.toContain(mcpToolName(name));
      expect((await search()).structuredContent).toMatchObject({ items: [{ name }] });
      expect((await describeTool()).structuredContent).toMatchObject({
        inputSchema: { required: ["title"] },
      });
      expect((await dispatch({ title: "The Glass Garden" })).structuredContent).toEqual({
        title: "The Glass Garden",
      });

      const current = kit.apps.appService.projects.readManifest(SPACE, appId);
      if (!current.ok) throw new Error(current.problems.join());
      const input = { type: "object", properties: { isbn: { type: "string" } }, required: ["isbn"] };
      const manifest = {
        ...current.manifest,
        tools: [{ ...TOOL, description: "Add a book by ISBN.", input }],
      };
      const admin = kit.principal(SAM);
      await kit.call(admin, "apps.write", {
        appId,
        files: [{ path: "manifest.json", content: JSON.stringify(manifest) }],
      });
      const update = (await kit.call(admin, "apps.install", { appId })) as {
        status: string;
        manifestHash: string;
      };
      if (update.status === "needs_approval")
        await kit.call(admin, "apps.install", { appId, approvedHash: update.manifestHash });
      expect((await describeTool()).structuredContent).toMatchObject({ inputSchema: input });
      expect((await dispatch({ title: "The Glass Garden" })).isError).toBe(true);
      expect((await dispatch({ isbn: "fixture-isbn" })).structuredContent).toEqual({ isbn: "fixture-isbn" });
      expect((await client.listTools()).tools.find((t) => t.name === mcpToolName(name))?.inputSchema).toEqual(
        input,
      );

      await kit.call(admin, "apps.uninstall", { appId, removeFiles: false });
      expect((await search()).structuredContent).toEqual({ items: [] });
      expect((await dispatch({ isbn: "fixture-isbn" })).isError).toBe(true);
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(mcpToolName(name));
    } finally {
      await client.close();
    }
  });

  it("offers an app's declared read-only tool with its MCP hints", async () => {
    setup();
    const r = await kit.installed([ECHO], {
      tools: [
        {
          ...TOOL,
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
      ],
      capabilities: ["storage"],
    });
    const listed = kit.registry.visibleTo(kit.principal(SAM), SPACE).find((t) => t.name === tool(r.appId));
    expect(listed?.access).toBe("act");
    if (!listed) throw new Error("Missing app tool");
    expect(toolAnnotations(listed)).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("run the program with the input on stdin, in the app's folder, and answer with its JSON", async () => {
    setup();
    const appId = await install();
    const out = (await kit.call(kit.principal(SAM), tool(appId), { title: "Dune" })) as Record<
      string,
      string
    >;
    expect(out.got).toEqual({ title: "Dune" });
    expect(out.app).toBe(appId);
    expect(out.tool).toBe("add_book");
    expect(out.cwd?.endsWith(`/apps/${appId}`)).toBe(true);
    expect(out.url).toBe("http://turnpanel.internal");
  });

  it("refuse input that doesn't match the manifest's schema, before any program runs", async () => {
    setup();
    const appId = await install();
    await expect(kit.call(kit.principal(SAM), tool(appId), {})).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("need a member who may act; a viewer is refused", async () => {
    setup();
    const appId = await install();
    await expect(kit.call(kit.principal(VIEWER), tool(appId), { title: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(kit.call(kit.principal(PRIYA), tool(appId), { title: "x" })).resolves.toBeTruthy();
  });

  it("start as space-runner, with a run token for the app and the calling person", async () => {
    const launcher = new FakeLauncher();
    launcher.prepare = (p) => {
      p.print('{"ok":true}');
      p.exit(0);
    };
    kit = setupApps({ withMemoryTool: true, programs: { launcher: () => launcher } });
    const appId = await install();
    expect(await kit.call(kit.principal(PRIYA), tool(appId), { title: "x" })).toEqual({ ok: true });
    const start = launcher.starts[0];
    expect(start?.user).toBe("space-runner");
    expect(start?.argv[0]?.endsWith(`/apps/${appId}/bin/add-book`)).toBe(true);
    const verified = kit.tokens.verify(start?.env.TURNPANEL_TOKEN ?? "");
    expect(verified?.kind).toBe("run");
    expect(verified?.claims).toMatchObject({ spaceId: SPACE, personId: PRIYA, appId });
  });

  it("get the space's variables and secrets, and never show a secret's value in the answer or an error", async () => {
    const asked: { spaceId: string; runId: string; user: string }[] = [];
    kit = setupApps({
      withMemoryTool: true,
      programs: {
        launcher: () => new HostLauncher({ PATH: "/usr/bin:/bin" }),
        prepare: async (spaceId, run) => {
          asked.push({ spaceId, ...run });
          return {
            env: { DEPLOY_REGION: "eu-west", API_TOKEN: "tok-fictional-0042", TURNPANEL_APP: "spoofed" },
            redact: [{ name: "API_TOKEN", value: "tok-fictional-0042" }],
          };
        },
      },
    });
    const appId = await install([
      script(
        `cat >/dev/null; printf '{"region":"%s","token":"%s","app":"%s"}' "$DEPLOY_REGION" "$API_TOKEN" "$TURNPANEL_APP"`,
      ),
    ]);
    expect(await kit.call(kit.principal(SAM), tool(appId), { title: "x" })).toEqual({
      region: "eu-west",
      token: "‹secret:API_TOKEN›",
      // TurnPanel's own variables win over the space's.
      app: appId,
    });
    expect(asked).toEqual([{ spaceId: SPACE, runId: expect.stringMatching(/^run_/), user: "space-runner" }]);

    await kit.call(kit.principal(SAM), "apps.write", {
      appId,
      files: [script(`cat >/dev/null; echo "rejected $API_TOKEN" >&2; exit 1`)],
    });
    const failed = kit.call(kit.principal(SAM), tool(appId), { title: "x" });
    await expect(failed).rejects.toThrow(/rejected ‹secret:API_TOKEN›/);
    await expect(failed).rejects.not.toThrow(/tok-fictional-0042/);
  });

  it("fail clearly: exit code with stderr, bad JSON, missing program", async () => {
    setup();
    const appId = await install([script("cat >/dev/null; echo 'disk is full' >&2; exit 3")]);
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toMatchObject({
      code: "internal",
      message: expect.stringContaining("exit code 3"),
    });
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toThrow(/disk is full/);

    await kit.call(kit.principal(SAM), "apps.write", {
      appId,
      files: [script("cat >/dev/null; echo not json")],
    });
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toThrow(
      /must print one JSON value/,
    );

    await kit.call(kit.principal(SAM), "apps.write", { appId, files: [], delete: ["bin/add-book"] });
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("stop a program that runs too long", async () => {
    setup({ timeoutMs: 300, killGraceMs: 100 });
    const appId = await install([script("exec sleep 5")]);
    const started = Date.now();
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toThrow(
      /still running after/,
    );
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("stop a program that prints too much", async () => {
    setup({ maxOutputBytes: 1000 });
    const appId = await install([script("head -c 20000 /dev/zero | tr '\\0' a")]);
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toThrow(
      /printed more than/,
    );
  });

  it("are audited once per call as app.tool_called, never with the arguments or the answer", async () => {
    setup();
    const appId = await install();
    kit.audit.events.length = 0;
    await kit.call(kit.principal(SAM), tool(appId), { title: "Secret Title" });
    const called = kit.audit.events.filter((e) => e.action === "app.tool_called");
    expect(called).toHaveLength(1);
    expect(called[0]).toMatchObject({
      outcome: "success",
      target: { type: "app", id: appId, name: "add_book" },
    });
    expect(JSON.stringify(kit.audit.events)).not.toContain("Secret Title");
  });

  it("audit a failed call as a failure with its code", async () => {
    setup();
    const appId = await install([script("cat >/dev/null; exit 2")]);
    kit.audit.events.length = 0;
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toBeTruthy();
    expect(kit.audit.events.filter((e) => e.action === "app.tool_called")).toMatchObject([
      { outcome: "failure", reason: "internal" },
    ]);
  });

  it("give the program a token that acts as the app: the person's rights narrowed to its grants", async () => {
    setup();
    const appId = await install([ECHO], ["storage", "tools:memory.search"]);
    const out = (await kit.call(kit.principal(SAM), tool(appId), { title: "x" })) as { token: string };
    const verified = kit.tokens.verify(out.token);
    expect(verified?.claims).toMatchObject({ appId, personId: SAM, spaceId: SPACE });
    // What the resolver builds from that token (identity tests cover the mapping itself).
    const program = {
      caller: "app" as const,
      personId: SAM,
      spaces: [SPACE],
      appId,
      runId: (verified?.claims as { runId: string } | undefined)?.runId ?? "",
      origin: "internal" as const,
    };
    // Declared: allowed. Not declared: refused, though Sam herself may call it.
    await expect(kit.call(program, "memory.search", { query: "x" })).resolves.toBeTruthy();
    await expect(
      kit.call(program, "jobs.start", { message: { text: "hi", attachments: [] } }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(kit.call(kit.principal(SAM), "memory.search", { query: "x" })).resolves.toBeTruthy();
    // A tool program can't call its own app's tools (that would loop).
    await expect(kit.call(program, tool(appId), { title: "x" })).rejects.toMatchObject({ code: "forbidden" });
    // Turned off or removed: the token stops working.
    await kit.call(kit.principal(SAM), "apps.uninstall", { appId, removeFiles: false });
    await expect(kit.call(program, "memory.search", { query: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("can be called from the app's own page through the bridge, and from no other app's", async () => {
    setup();
    const appId = await install();
    const other = await install();
    const open = kit.open(SAM, appId);
    const viaBridge = (name: string, args: unknown) =>
      kit.apps.bridge.call(kit.principal(SAM), open.token, name, args);
    const out = (await viaBridge(tool(appId), { title: "Dune" })) as { got: unknown; app: string };
    expect(out.got).toEqual({ title: "Dune" });
    expect(out.app).toBe(appId);
    await expect(viaBridge(tool(other), { title: "x" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(viaBridge(tool(appId), {})).rejects.toMatchObject({ code: "invalid_input" });
    expect(kit.audit.events.filter((e) => e.action === "app.tool_called")).toHaveLength(1);
  });
});

describe("without a launcher", () => {
  it("answers unavailable and says why", async () => {
    kit = setupApps();
    const appId = await install();
    await expect(kit.call(kit.principal(SAM), tool(appId), { title: "x" })).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

it("uses the app tool annotation title instead of its description", async () => {
  setup();
  const r = await kit.installed([ECHO], {
    tools: [{ ...TOOL, annotations: { title: "Add to reading list" } }],
    capabilities: ["storage"],
  });
  if (r.result.status === "needs_approval")
    await kit.call(kit.principal(SAM), "apps.install", {
      appId: r.appId,
      approvedHash: r.result.manifestHash,
    });
  const listed = kit.registry.visibleTo(kit.principal(SAM), SPACE).find((t) => t.name === tool(r.appId));
  expect(listed?.display?.title).toBe("Add to reading list");
  if (!listed) throw new Error("Missing app tool");
  expect(toolAnnotations(listed)).toMatchObject({ title: "Add to reading list" });
});
