import { createHash } from "node:crypto";
import type { Principal } from "@turnpanel/api";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Broker } from "../broker/broker.js";
import type { AppEnv } from "../http/app.js";
import type { AppBridge } from "./bridge.js";
import { mountAppRoutes } from "./routes.js";
import type { AppService } from "./service.js";
import { STALE_PAGE_HASH, STALE_PAGE_HTML, STALE_PAGE_JS, stalePageHeaders } from "./stale-page.js";

const SAM = { caller: "session", personId: "usr_sam", spaces: "all" } as unknown as Principal;

/** The app routes alone, with an app whose current build is `b_new`. */
function routes() {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set("principal", SAM);
    await next();
  });
  mountAppRoutes(app, {
    apps: {
      builtPage: () => ({
        buildId: "b_new",
        html: '<!doctype html><div id="root"></div>',
        scriptHash: "sha256-a",
        styleHash: "sha256-b",
      }),
    } as unknown as AppService,
    broker: { decide: () => ({ allowed: true }) } as unknown as Broker,
    bridge: {} as AppBridge,
  });
  return app;
}

describe("the page for a build that is gone", () => {
  it("tells the frame's host and nothing else, allowed by its own hash", () => {
    expect(STALE_PAGE_HASH).toBe(`sha256-${createHash("sha256").update(STALE_PAGE_JS).digest("base64")}`);
    expect(STALE_PAGE_JS).toContain('type: "tp:stale-build"');
    expect(STALE_PAGE_HTML).toContain(`<script>${STALE_PAGE_JS}</script>`);
    const csp = stalePageHeaders()["content-security-policy"];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src '${STALE_PAGE_HASH}'`);
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
  });

  it("is what an old build's address answers, in words and never as the error's JSON", async () => {
    const app = routes();
    const res = await app.request("/app-content/spc_alpha/app_01j00000000000000000000001/b_old");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain(STALE_PAGE_HASH);
    const html = await res.text();
    expect(html).toBe(STALE_PAGE_HTML);
    expect(html).toContain("This app was updated. Reload it to open the new version.");
    expect(html).not.toContain("not_found");
    // The current build is still the app's page.
    const current = await app.request("/app-content/spc_alpha/app_01j00000000000000000000001/b_new");
    expect(current.status).toBe(200);
    expect(await current.text()).toContain('<div id="root"></div>');
  });
});
