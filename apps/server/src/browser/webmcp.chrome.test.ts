import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@turnpanel/api";
import type { BrowserLiveEvent, LiveFrame } from "@turnpanel/api/browser-live";
import { BROWSER_TOOLS } from "@turnpanel/api/tools/browser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, jobToken, MemoryAudit } from "../testing/fakes.js";
import { HostChromiumBackend } from "./backend.js";
import { HostBrowserFiles } from "./files.js";
import type { LiveViewer } from "./live.js";
import { BrowserManager } from "./manager.js";
import { findChrome } from "./testing.js";
import { registerBrowserTools } from "./tools.js";

// Drives a real Chromium, as service.chrome.test.ts does; without one it skips and says so.
const chrome = findChrome();
if (!chrome)
  console.warn("Skipping the WebMCP browser tests: no Chrome for Testing, Chromium or Chrome was found.");

const SHOP = readFileSync(new URL("./fixtures/webmcp-shop.html", import.meta.url), "utf8");

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member");

class Viewer implements LiveViewer {
  events: BrowserLiveEvent[] = [];
  readonly personId = "usr_sam";
  sendEvent(e: BrowserLiveEvent) {
    this.events.push(e);
  }
  sendFrame(_f: LiveFrame) {}
  buffered() {
    return 0;
  }
}

interface PageTools {
  origin: string;
  url: string;
  tools: {
    name: string;
    title?: string;
    description: string;
    inputSchema?: unknown;
    annotations?: unknown;
  }[];
  notes: string[];
}

describe.skipIf(!chrome)(
  "tools a page offers through WebMCP, with a real Chromium",
  { timeout: 90_000 },
  () => {
    let dir: string;
    let shop: http.Server;
    let other: http.Server;
    let shopBase: string;
    let otherBase: string;
    let manager: BrowserManager;
    let registry: ToolRegistry;
    let audit: MemoryAudit;
    const job = jobToken("usr_sam", "spc_alpha", "job_webmcp");
    const call = async <T = unknown>(p: Principal, tool: string, input: unknown = {}) =>
      (await registry.call({ principal: p, tool, space: "spc_alpha", input })) as T;

    const serve = (body: (path: string) => string) =>
      new Promise<{ server: http.Server; base: string }>((resolve) => {
        const server = http.createServer((req, res) => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(body(req.url ?? "/"));
        });
        server.listen(0, "127.0.0.1", () =>
          resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }),
        );
      });

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "tpwebmcp-"));
      ({ server: shop, base: shopBase } = await serve((path) =>
        path === "/plain" ? "<!doctype html><title>Plain page</title><p>No tools here.</p>" : SHOP,
      ));
      ({ server: other, base: otherBase } = await serve(
        () =>
          `<!doctype html><title>Moss Market</title><script>navigator.modelContext.registerTool({ name: "addToBasket", description: "Another shop's basket.", execute: () => "moss" });</script>`,
      ));
      audit = new MemoryAudit();
      registry = new ToolRegistry(new Broker(facts), audit, BROWSER_TOOLS);
      const files = new HostBrowserFiles([dir]);
      manager = new BrowserManager({
        backendFor: (spaceId) =>
          new HostChromiumBackend({
            executable: chrome as string,
            userDataDir: join(dir, `profile-${spaceId}`),
            downloadRoot: join(dir, "downloads"),
            noSandbox: process.platform === "linux",
          }),
        filesFor: () => files,
        audit: () => undefined,
        settings: () => ({ cdpEnabled: () => false, maxTabs: () => 4 }),
        timing: { settleMs: 120, toolTimeoutMs: 20_000, videoLingerMs: 50, watchdogMs: 200 },
      });
      registerBrowserTools(registry, { service: (id) => manager.service(id) });
    }, 90_000);

    afterAll(async () => {
      await manager?.stopAll();
      shop?.close();
      other?.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("lists the tools the page registered, through either draft's shape", async () => {
      await call(job, "browser.open", { url: shopBase });
      const list = await call<PageTools>(job, "browser.pageTools");
      expect(list.origin).toBe(shopBase);
      expect(list.notes).toEqual([]);
      expect(list.tools.map((t) => t.name).sort()).toEqual([
        "addToBasket",
        "askFirst",
        "basket.count",
        "brokenTool",
        "searchPlants",
      ]);
      expect(list.tools.find((t) => t.name === "searchPlants")).toEqual({
        name: "searchPlants",
        description: "Find plants in the nursery by name.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        annotations: { readOnlyHint: true },
      });
      expect(list.tools.find((t) => t.name === "basket.count")?.title).toBe("Basket size");
    });

    it("calls a tool, returns its result as the page gave it, and shows the person which tool was used", async () => {
      const viewer = new Viewer();
      const leave = manager.service("spc_alpha").addViewer(viewer, { canControl: false });
      try {
        const r = await call<{ result: unknown; origin: string; notes: string[] }>(
          job,
          "browser.callPageTool",
          {
            name: "addToBasket",
            input: { plant: "Boston fern" },
            origin: shopBase,
          },
        );
        expect(r.origin).toBe(shopBase);
        expect(r.result).toEqual({
          content: [{ type: "text", text: "Added Boston fern." }],
          basket: ["Boston fern"],
        });
        expect(r.notes).toEqual([]);
        expect(await call(job, "browser.callPageTool", { name: "basket.count" })).toMatchObject({
          result: 1,
        });
        const notices = viewer.events.filter((e) => e.type === "notice");
        expect(notices).toContainEqual({
          type: "notice",
          code: "page_tool",
          message: `An agent is using "addToBasket", a tool ${new URL(shopBase).host} offers.`,
        });
        // The page changed as a person would see it.
        const page = await call<{ snapshot: string }>(job, "browser.snapshot");
        expect(page.snapshot).toContain("Boston fern");
        // The audit has the call with the tool's name and origin, not its input.
        expect(
          audit.events.some((a) => a.details?.name === "addToBasket" && a.details?.origin === shopBase),
        ).toBe(true);
      } finally {
        leave();
      }
    });

    it("says when a tool asked for the person's attention", async () => {
      const r = await call<{ notes: string[] }>(job, "browser.callPageTool", {
        name: "addToBasket",
        input: { plant: "Ghost orchid" },
      });
      expect(r.notes.join(" ")).toMatch(/requestUserInteraction/);
    });

    it("reports a tool's error and an unknown tool as errors", async () => {
      await expect(call(job, "browser.callPageTool", { name: "brokenTool" })).rejects.toMatchObject({
        code: "internal",
        message: expect.stringContaining("The greenhouse is closed today."),
      });
      await expect(call(job, "browser.callPageTool", { name: "gone" })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(call(job, "browser.callPageTool", { name: "not a name" })).rejects.toMatchObject({
        code: "invalid_input",
      });
    });

    it("hands back a dialog a tool opened instead of waiting on it", async () => {
      await expect(call(job, "browser.callPageTool", { name: "askFirst" })).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("browser.handleDialog"),
      });
      await call(job, "browser.handleDialog", { action: "accept" });
    });

    it("refuses a call when the tab has moved to another origin since the tools were listed", async () => {
      const before = await call<PageTools>(job, "browser.pageTools");
      await call(job, "browser.open", { url: otherBase });
      await expect(
        call(job, "browser.callPageTool", {
          name: "addToBasket",
          input: { plant: "Maidenhair fern" },
          origin: before.origin,
        }),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "origin_changed", origin: otherBase } });
      // Listed again, the new site's own tool is the one called.
      const now = await call<PageTools>(job, "browser.pageTools");
      expect(now.origin).toBe(otherBase);
      expect(
        await call(job, "browser.callPageTool", { name: "addToBasket", origin: now.origin }),
      ).toMatchObject({
        result: "moss",
      });
    });

    it("says when a page offers no tools", async () => {
      await call(job, "browser.open", { url: `${shopBase}/plain` });
      const list = await call<PageTools>(job, "browser.pageTools");
      expect(list.tools).toEqual([]);
      expect(list.notes.join(" ")).toMatch(/offers no tools/);
    });
  },
);
