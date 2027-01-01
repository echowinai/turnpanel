import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// pi supplies typebox to extensions at load time; here a plain stand-in records the schemas.
vi.mock("typebox", () => {
  const node = (kind: string) => (arg?: unknown, opts?: unknown) => ({ kind, arg, opts });
  return {
    Type: {
      Object: node("object"),
      String: node("string"),
      Number: node("number"),
      Unknown: node("unknown"),
      Optional: node("optional"),
      Boolean: node("boolean"),
      Literal: node("literal"),
      Union: node("union"),
    },
  };
});

import turnpanelExtension, { contextSection } from "./index.js";
import type {
  CommandDefinition,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolDefinition,
} from "./pi-api.js";

function load() {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool: (t: ToolDefinition) => tools.set(t.name, t),
    registerCommand: () => undefined,
    on: () => undefined,
  } as unknown as ExtensionAPI;
  turnpanelExtension(pi);
  return tools;
}

/** Loads the extension and keeps its tool_call hook and commands, as pi would. */
function loadHooks() {
  const commands = new Map<string, CommandDefinition>();
  let toolCall: ((event: ToolCallEvent, ctx: ExtensionContext) => Promise<unknown>) | undefined;
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, c: CommandDefinition) => commands.set(name, c),
    on: (event: string, handler: never) => {
      if (event === "tool_call") toolCall = handler;
    },
  } as unknown as ExtensionAPI;
  turnpanelExtension(pi);
  const asked: string[] = [];
  const ctx: ExtensionContext = {
    cwd: "/work",
    hasUI: true,
    ui: {
      select: async (title) => {
        asked.push(title);
        return "Allow once";
      },
      notify: () => undefined,
    },
  };
  const bash = () =>
    toolCall?.({ type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "ls" } }, ctx);
  return { commands, bash, asked };
}

describe("TurnPanel's pi extension", () => {
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  beforeEach(() => {
    calls.length = 0;
    vi.stubEnv("TURNPANEL_URL", "http://turnpanel.internal/");
    vi.stubEnv("TURNPANEL_TOKEN", "tok_fictional");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url,
          auth: new Headers(init.headers).get("authorization"),
          body: JSON.parse(String(init.body)),
        });
        return new Response(JSON.stringify({ tabId: "t1", url: "https://shop.example.org/" }), {
          status: 200,
        });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("retains the registry tools without the retired browser", () => {
    expect(load().has("tools_call")).toBe(true);
    expect(load().has("browser_open")).toBe(false);
  });

  it("keeps a desktop frame in this Pi tool result without duplicating it into text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "observed", frame: "example", jpeg: "YWJj" })),
    );
    const result = await load()
      .get("tools_call")
      ?.execute("c1", { name: "desktop.step", input: { action: "observe" } }, undefined, undefined, {
        cwd: "/work",
        hasUI: false,
        ui: { select: async () => undefined, notify: () => {} },
      });
    expect(result?.content[0]?.text).toContain("example");
    expect(result?.content[0]?.text).not.toContain("YWJj");
    expect(result?.content[1]).toEqual({ type: "image", mimeType: "image/jpeg", data: "YWJj" });
  });
  it("registers nothing that calls TurnPanel without a token", () => {
    vi.stubEnv("TURNPANEL_TOKEN", "");
    expect(load().size).toBe(0);
  });

  it("puts the server's guidance in the system prompt", () => {
    const text = contextSection({
      space: { name: "Sales Desk" },
      guidance: ["Use desktop.step for the desktop."],
    });
    expect(text).toContain('You are working in the TurnPanel space "Sales Desk".');
    expect(text).toContain("Use desktop.step for the desktop.");
    expect(text).toContain("tools_search");
  });

  it("holds bash in approve mode and lets the adapter's command change the mode while it runs", async () => {
    vi.stubEnv("TURNPANEL_PERMISSION_MODE", "approve");
    const { commands, bash, asked } = loadHooks();
    await bash();
    expect(asked).toHaveLength(1);
    const command = commands.get("turnpanel-permission-mode");
    await command?.handler("auto", {});
    await bash();
    expect(asked).toHaveLength(1);
    await command?.handler("approve", {});
    await bash();
    expect(asked).toHaveLength(2);
    await expect(command?.handler("everything", {})).rejects.toThrow('no permission mode "everything"');
  });
});
