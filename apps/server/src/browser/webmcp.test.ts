import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  callExpression,
  listExpression,
  type PageToolList,
  type PageToolOutcome,
  WEBMCP_SHIM,
} from "./webmcp.js";

/** A page's globals, enough for the shim: navigator, document, location and the web's event and abort types. */
function page(opts: { origin?: string; secure?: boolean; navigator?: Record<string, unknown> } = {}) {
  const g: Record<string, unknown> = {
    navigator: opts.navigator ?? {},
    document: {},
    location: { origin: opts.origin ?? "https://fern-and-pebble.example" },
    isSecureContext: opts.secure ?? true,
    EventTarget,
    Event,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    JSON,
  };
  const ctx = vm.createContext(g);
  const run = <T>(code: string): T => vm.runInContext(code, ctx) as T;
  run(WEBMCP_SHIM);
  return {
    g,
    run,
    list: () => run<Promise<PageToolList>>(listExpression()),
    call: (name: string, input: unknown = {}, origin?: string, timeoutMs = 1000) =>
      run<Promise<PageToolOutcome>>(callExpression(name, input, origin, timeoutMs)),
  };
}

const plant = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `The ${name} tool.`,
  execute: (input: { plant?: string }) => ({ content: [{ type: "text", text: `ok ${input.plant ?? ""}` }] }),
  ...extra,
});

describe("the WebMCP shim", () => {
  it("records the tools a page provides, and provideContext replaces the whole set", async () => {
    const p = page();
    p.run(`navigator.modelContext.provideContext({ tools: [
      { name: "searchPlants", description: "Find plants.", inputSchema: { type: "object", properties: { q: { type: "string" } } },
        annotations: { readOnlyHint: true, note: "not a boolean" }, execute: () => 1 },
      { name: "addToBasket", description: "Add one.", execute: () => 2 },
    ] })`);
    let list = await p.list();
    expect(list).toMatchObject({ secure: true, origin: "https://fern-and-pebble.example", source: "shim" });
    expect(list.tools).toEqual([
      {
        name: "searchPlants",
        description: "Find plants.",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        annotations: { readOnlyHint: true },
      },
      { name: "addToBasket", description: "Add one." },
    ]);
    p.run(
      `navigator.modelContext.provideContext({ tools: [{ name: "only", description: "The one left.", execute: () => 3 }] })`,
    );
    list = await p.list();
    expect(list.tools.map((t) => t.name)).toEqual(["only"]);
    p.run("navigator.modelContext.clearContext()");
    expect((await p.list()).tools).toEqual([]);
  });

  it("registers and unregisters single tools through both drafts' shapes", async () => {
    const p = page();
    const nav = (p.g.navigator as { modelContext: Record<string, (...a: unknown[]) => unknown> })
      .modelContext;
    const doc = (p.g.document as { modelContext: Record<string, (...a: unknown[]) => Promise<unknown>> })
      .modelContext;
    const handle = nav.registerTool?.(plant("water")) as { unregister(): void };
    nav.registerTool?.(plant("prune"));
    const ctl = new AbortController();
    await doc.registerTool?.(plant("repot", { title: "Repot a plant" }), { signal: ctl.signal });
    expect((await p.list()).tools.map((t) => t.name)).toEqual(["water", "prune", "repot"]);
    expect((await p.list()).tools[2]?.title).toBe("Repot a plant");

    handle.unregister();
    nav.unregisterTool?.("prune");
    ctl.abort();
    expect((await p.list()).tools).toEqual([]);

    // The current draft's own callers see the same tools.
    await doc.registerTool?.(plant("water"));
    const tools = (await doc.getTools?.()) as { name: string; origin: string }[];
    expect(tools.map((t) => [t.name, t.origin])).toEqual([["water", "https://fern-and-pebble.example"]]);
    expect(JSON.parse((await doc.executeTool?.("water", { plant: "fern" })) as string)).toEqual({
      content: [{ type: "text", text: "ok fern" }],
    });
  });

  it("refuses bad names, empty descriptions and duplicates as the draft says", async () => {
    const p = page();
    const nav = (p.g.navigator as { modelContext: Record<string, (...a: unknown[]) => unknown> })
      .modelContext;
    const doc = (p.g.document as { modelContext: Record<string, (...a: unknown[]) => Promise<unknown>> })
      .modelContext;
    expect(() => nav.registerTool?.(plant("has space"))).toThrow(/name/);
    expect(() => nav.registerTool?.(plant("x".repeat(129)))).toThrow(/name/);
    expect(() => nav.registerTool?.(plant("quiet", { description: "" }))).toThrow(/description/);
    expect(() => nav.registerTool?.({ name: "noRun", description: "No execute." })).toThrow(/execute/);
    nav.registerTool?.(plant("water"));
    expect(() => nav.registerTool?.(plant("water"))).toThrow(/already registered/);
    await expect(doc.registerTool?.(plant("water"))).rejects.toMatchObject({ name: "InvalidStateError" });
    expect(() => nav.provideContext?.({ tools: [plant("a"), plant("a")] })).toThrow(/Two WebMCP tools/);
    // A refused set leaves the tools as they were.
    expect((await p.list()).tools.map((t) => t.name)).toEqual(["water"]);
  });

  it("calls a tool with JSON input and returns its result faithfully", async () => {
    const p = page();
    p.run(`navigator.modelContext.registerTool({ name: "addToBasket", description: "Add one.",
      execute: async (input, client) => ({ content: [{ type: "text", text: "Added " + input.plant }], count: 2, client: typeof client.requestUserInteraction }) })`);
    p.run(
      `navigator.modelContext.registerTool({ name: "nothing", description: "Returns nothing.", execute: () => {} })`,
    );
    expect(await p.call("addToBasket", { plant: "Boston fern" })).toEqual({
      ok: true,
      origin: "https://fern-and-pebble.example",
      resultJson: JSON.stringify({
        content: [{ type: "text", text: "Added Boston fern" }],
        count: 2,
        client: "function",
      }),
      userInteraction: false,
    });
    expect(await p.call("nothing")).toMatchObject({ ok: true, resultJson: null });
  });

  it("reports errors, unknown tools, bad input and a tool that never answers", async () => {
    const p = page();
    p.run(
      `navigator.modelContext.registerTool({ name: "broken", description: "Fails.", execute: () => { throw new Error("The greenhouse is closed today."); } })`,
    );
    p.run(
      `navigator.modelContext.registerTool({ name: "slow", description: "Never answers.", execute: (i, c) => new Promise(() => {}) })`,
    );
    p.run(
      `navigator.modelContext.registerTool({ name: "cyclic", description: "Odd result.", execute: () => { const a = {}; a.a = a; return a; } })`,
    );
    expect(await p.call("broken")).toMatchObject({
      ok: false,
      error: "failed",
      message: "The greenhouse is closed today.",
      errorName: "Error",
    });
    expect(await p.call("missing")).toMatchObject({ ok: false, error: "not_found" });
    expect(await p.call("broken", [1, 2])).toMatchObject({ ok: false, error: "invalid_input" });
    expect(await p.call("slow", {}, undefined, 50)).toMatchObject({ ok: false, error: "timeout" });
    expect(await p.call("cyclic")).toMatchObject({ ok: false, error: "failed" });
  });

  it("refuses to call a tool when the page is on another origin than the agent saw", async () => {
    const p = page({ origin: "https://moss-market.example" });
    let ran = false;
    (p.g as { ran: () => void }).ran = () => {
      ran = true;
    };
    p.run(
      `navigator.modelContext.registerTool({ name: "pay", description: "Pays.", execute: () => { ran(); return 1; } })`,
    );
    expect(await p.call("pay", {}, "https://fern-and-pebble.example")).toMatchObject({
      ok: false,
      error: "origin_changed",
      origin: "https://moss-market.example",
    });
    expect(ran).toBe(false);
    expect(await p.call("pay", {}, "https://moss-market.example")).toMatchObject({
      ok: true,
      resultJson: "1",
    });
  });

  it("lets requestUserInteraction go ahead and says it was asked", async () => {
    const p = page();
    p.run(`navigator.modelContext.registerTool({ name: "confirm", description: "Asks first.",
      execute: async (i, client) => ({ answer: await client.requestUserInteraction(async () => "yes") }) })`);
    expect(await p.call("confirm")).toMatchObject({
      ok: true,
      resultJson: JSON.stringify({ answer: "yes" }),
      userInteraction: true,
    });
  });

  it("keeps its bridge out of the page's way and installs once", () => {
    const p = page();
    const before = (p.g.navigator as { modelContext: unknown }).modelContext;
    p.run(WEBMCP_SHIM);
    expect((p.g.navigator as { modelContext: unknown }).modelContext).toBe(before);
    expect(p.run<string[]>("Object.keys(globalThis)")).not.toContain("turnpanel.webmcp");
    expect(
      p.run<boolean>(
        `Object.getOwnPropertyDescriptor(globalThis, Symbol.for("turnpanel.webmcp")).enumerable`,
      ),
    ).toBe(false);
    // A page may replace modelContext with its own; that doesn't throw.
    p.run(`navigator.modelContext = { mine: true }`);
    expect((p.g.navigator as { modelContext: unknown }).modelContext).toEqual({ mine: true });
  });

  it("leaves a native modelContext alone and lists through the browser's testing API", async () => {
    const native = {
      modelContext: { native: true },
      modelContextTesting: {
        listTools: async () => [
          { name: "nativeTool", description: "From the browser.", inputSchema: '{"type":"object"}' },
        ],
        executeTool: async (name: string, json: string) => JSON.stringify({ name, input: JSON.parse(json) }),
      },
    };
    const p = page({ navigator: native });
    expect((p.g.navigator as typeof native).modelContext).toEqual({ native: true });
    expect(await p.list()).toEqual({
      secure: true,
      origin: "https://fern-and-pebble.example",
      source: "native",
      tools: [{ name: "nativeTool", description: "From the browser.", inputSchema: { type: "object" } }],
    });
    expect(await p.call("nativeTool", { plant: "fern" })).toMatchObject({
      ok: true,
      resultJson: JSON.stringify({ name: "nativeTool", input: { plant: "fern" } }),
    });
    expect(await p.call("other")).toMatchObject({ ok: false, error: "not_found" });
  });

  it("offers nothing on a page that isn't a secure context", async () => {
    const p = page({ origin: "http://plants.example", secure: false });
    expect((p.g.navigator as { modelContext?: unknown }).modelContext).toBeUndefined();
    expect(await p.list()).toMatchObject({ secure: false, source: "none", tools: [] });
    expect(await p.call("anything")).toMatchObject({ ok: false, error: "insecure" });
  });

  it("passes names and input as data, never as code", () => {
    const expr = callExpression('x"); globalThis.hacked = (1', { a: '"); evil(' }, undefined, 10);
    expect(expr).toContain(JSON.stringify('x"); globalThis.hacked = (1'));
    const p = page();
    return p.run<Promise<PageToolOutcome>>(expr).then((r) => {
      expect(r).toMatchObject({ ok: false, error: "not_found" });
      expect(p.g.hacked).toBeUndefined();
    });
  });
});
