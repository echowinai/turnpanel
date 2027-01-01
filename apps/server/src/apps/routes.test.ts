import type { Principal } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RequestHandler } from "../cluster/links.js";
import { type Authenticator, createApp } from "../http/app.js";
import { STALE_PAGE_HASH, STALE_PAGE_JS } from "./stale-page.js";
import { type AppsKit, SAM, SPACE, setupApps } from "./test-kit.js";

let kit: AppsKit;
let appId: string;
let client: ReturnType<typeof createApp>;

const auth: Authenticator = {
  async authenticate(headers, origin) {
    const who = headers.get("x-test-person");
    return who ? ({ caller: "session", personId: who, spaces: "all", ...origin } as Principal) : null;
  },
};
const env = { listener: "direct" as const, remoteAddress: "127.0.0.1" };
const request = (path: string, init: RequestInit & { as?: string } = {}) =>
  client.request(
    path,
    {
      ...init,
      headers: { ...(init.as ? { "x-test-person": init.as } : {}), "content-type": "application/json" },
    },
    env,
  );

describe.each(["local", "remote"])("%s app home", (mode) => {
  let front: AppsKit | undefined;
  let currentHome: string;
  beforeEach(async () => {
    currentHome = "target";
    kit = setupApps();
    appId = (await kit.installed()).appId;
    const handlers = new Map<string, RequestHandler>();
    if (mode === "remote") {
      front = setupApps();
      createApp({
        registry: kit.registry,
        auth,
        trustedProxies: () => [],
        mount: (app) =>
          kit.apps.mountRoutes(app, {
            selfId: "target",
            home: () => currentHome,
            links: {
              handle: (name, handler) => {
                handlers.set(name, handler);
              },
              request: async () => {
                throw new Error("Unexpected forward");
              },
            },
          }),
      });
    }
    const entry = front ?? kit;
    client = createApp({
      registry: entry.registry,
      auth,
      trustedProxies: () => [],
      mount: (app) =>
        entry.apps.mountRoutes(
          app,
          front
            ? {
                selfId: "source",
                home: () => "target",
                links: {
                  handle: () => {},
                  request: async (node, method, input) => {
                    expect(node).toBe("target");
                    const handler = handlers.get(method);
                    if (!handler) throw new Error(method);
                    return JSON.parse(
                      JSON.stringify(await handler(JSON.parse(JSON.stringify(input)), {} as never)),
                    );
                  },
                },
              }
            : undefined,
        ),
    });
  });
  afterEach(() => {
    front?.cleanup();
    kit.cleanup();
  });

  if (mode === "remote") {
    it("refuses a stale route when the space moves again during an open session", async () => {
      const { token, contentUrl } = await kit.open(SAM, appId);
      const read = (value: string) =>
        request("/api/v1/app-bridge/call", {
          method: "POST",
          as: SAM,
          body: JSON.stringify({ token: value, tool: "storage.get", args: { key: "a" } }),
        });
      expect((await read(token)).status).toBe(200);
      expect((await read(`${token.split(".")[0]}.invalid`)).status).toBe(401);
      currentHome = "new-home";
      expect((await read(token)).status).toBe(503);
      expect((await request(contentUrl, { as: SAM })).status).toBe(503);
    });
  }

  describe("serving an app", () => {
    it("serves the built page with the strict policy to a member", async () => {
      const session = (await (
        await request(`/api/v1/spaces/${SPACE}/apps/${appId}/session`, { method: "POST", as: SAM })
      ).json()) as {
        contentUrl: string;
      };
      const res = await request(session.contentUrl, { as: SAM });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'none'");
      expect(csp).toContain("sandbox allow-scripts");
      expect(csp).not.toContain("allow-same-origin");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const html = await res.text();
      expect(html).toContain('<div id="root"></div>');
    });

    it("tags the page so a browser that has it gets a 304 instead of the whole page again", async () => {
      const url = (await kit.open(SAM, appId)).contentUrl;
      const first = await request(url, { as: SAM });
      const etag = first.headers.get("etag") ?? "";
      expect(etag).toMatch(/^"[0-9a-f]{16}-[0-9a-f]{16}"$/);
      expect(first.headers.get("cache-control")).toBe("private, no-cache");
      const again = await client.request(
        url,
        { headers: { "x-test-person": SAM, "if-none-match": etag } },
        env,
      );
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(again.headers.get("etag")).toBe(etag);
      expect(again.headers.get("content-security-policy")).toBe(first.headers.get("content-security-policy"));
      const other = await client.request(
        url,
        { headers: { "x-test-person": SAM, "if-none-match": '"0000000000000000-0000000000000000"' } },
        env,
      );
      expect(other.status).toBe(200);
      // The tag isn't a way in: without access there is no 304.
      const stranger = await client.request(url, { headers: { "if-none-match": etag } }, env);
      expect(stranger.status).toBe(401);
    });

    it("needs a signed-in member of the space", async () => {
      const url = (await kit.open(SAM, appId)).contentUrl;
      expect((await request(url)).status).toBe(401);
      const outsider = await request(url, { as: "usr_stranger" });
      expect(outsider.status).toBeGreaterThanOrEqual(400);
    });

    it("answers a stale build id with a page that tells the host to reopen, never the error's JSON", async () => {
      const res = await request(`/app-content/${SPACE}/${appId}/0000000000000000`, { as: SAM });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("text/html");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain(`script-src '${STALE_PAGE_HASH}'`);
      expect(csp).toContain("sandbox allow-scripts");
      expect(csp).not.toContain("allow-same-origin");
      const html = await res.text();
      expect(html).toContain(`<script>${STALE_PAGE_JS}</script>`);
      expect(html).toContain("This app was updated.");
      expect(html).not.toContain("not_found");
    });
  });

  describe("the bridge endpoint", () => {
    it("relays a call with the person's session and the app token", async () => {
      const session = (await (
        await request(`/api/v1/spaces/${SPACE}/apps/${appId}/session`, { method: "POST", as: SAM })
      ).json()) as {
        token: string;
      };
      const body = (tool: string, args: unknown) => JSON.stringify({ token: session.token, tool, args });
      const ok = await request("/api/v1/app-bridge/call", {
        method: "POST",
        as: SAM,
        body: body("storage.set", { key: "a", value: 1 }),
      });
      expect(ok.status).toBe(200);
      const refused = await request("/api/v1/app-bridge/call", {
        method: "POST",
        as: SAM,
        body: body("web.fetch", { url: "https://example.org" }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: "forbidden", details: { reason: "not_declared" } });
      const noCookie = await request("/api/v1/app-bridge/call", {
        method: "POST",
        body: body("storage.get", { key: "a" }),
      });
      expect(noCookie.status).toBe(403);
      expect(
        (
          await request("/api/v1/app-bridge/close", {
            method: "POST",
            as: "usr_priya",
            body: JSON.stringify({ token: session.token }),
          })
        ).status,
      ).toBe(403);
      const closed = await request("/api/v1/app-bridge/close", {
        method: "POST",
        as: SAM,
        body: JSON.stringify({ token: session.token }),
      });
      expect(closed.status).toBe(200);
      const after = await request("/api/v1/app-bridge/call", {
        method: "POST",
        as: SAM,
        body: body("storage.get", { key: "a" }),
      });
      expect(after.status).toBe(401);
    });

    it("says whether an app may open a job, and refuses one it didn't start", async () => {
      const { appId: starter, result } = await kit.installed([], {
        capabilities: ["storage", "tools:jobs.start"],
      });
      await kit.call(kit.principal(SAM), "apps.install", {
        appId: starter,
        approvedHash: result.manifestHash,
      });
      kit.jobs.set("job_mine", {
        id: "job_mine",
        title: "Summary",
        status: "running",
        origin: { kind: "app", appId: starter },
        archivedAt: null,
      });
      kit.jobs.set("job_other", { id: "job_other", title: "Plans", status: "idle", archivedAt: null });
      const { token } = kit.open(SAM, starter);
      const ask = (jobId: string) =>
        request("/api/v1/app-bridge/job", {
          method: "POST",
          as: SAM,
          body: JSON.stringify({ token, jobId }),
        });
      const mine = await ask("job_mine");
      expect(mine.status).toBe(200);
      expect(await mine.json()).toMatchObject({ jobId: "job_mine", state: "available", status: "running" });
      expect(await (await ask("job_gone")).json()).toEqual({ jobId: "job_gone", state: "missing" });
      expect((await ask("job_other")).status).toBe(403);
      const embed = await request("/api/v1/app-bridge/job", {
        method: "POST",
        as: SAM,
        body: JSON.stringify({ token, jobId: "job_other", purpose: "embed" }),
      });
      expect(embed.status).toBe(403);
    });
  });

  describe("forwarding what an app printed", () => {
    const post = (body: unknown, as?: string) =>
      request("/api/v1/app-bridge/log", {
        method: "POST",
        body: JSON.stringify(body),
        ...(as ? { as } : {}),
      });

    it("keeps a signed-in person's warnings and errors for apps.logs", async () => {
      const { token } = kit.open(SAM, appId);
      const res = await post(
        {
          token,
          view: "main",
          entries: [{ level: "error", source: "error", message: "Cannot read the shelf" }],
        },
        SAM,
      );
      expect(res.status).toBe(200);
      expect(kit.apps.appService.logs.list(SPACE, appId, { level: "warn", limit: 10 }).entries).toMatchObject(
        [{ message: "Cannot read the shelf", personId: SAM, view: "main" }],
      );
    });

    it("refuses without a session, for another person's token, and for oversized or odd entries", async () => {
      const { token } = kit.open(SAM, appId);
      const entry = { level: "error", source: "console", message: "x" };
      expect((await post({ token, entries: [entry] })).status).toBe(403);
      expect((await post({ token, entries: [entry] }, "usr_priya")).status).toBe(403);
      expect((await post({ token, entries: [{ ...entry, level: "log" }] }, SAM)).status).toBe(400);
      expect((await post({ token, entries: Array.from({ length: 51 }, () => entry) }, SAM)).status).toBe(400);
      expect(kit.apps.appService.logs.list(SPACE, appId, { level: "warn", limit: 10 }).total).toBe(0);
    });
  });

  describe("serving an app's icon", () => {
    it("serves the svg as an image under a policy that runs nothing, to a member only", async () => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>';
      const { appId: withIcon } = await kit.installed([{ path: "icon.svg", content: svg }], {
        icon: "icon.svg",
      });
      const url = `/app-icon/${SPACE}/${withIcon}`;
      expect(kit.open(SAM, withIcon).app.iconUrl).toMatch(new RegExp(`^${url}\\?v=\\d+$`));
      expect(kit.open(SAM, appId).app.iconUrl).toBeNull();
      const res = await request(url, { as: SAM });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("image/svg+xml");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).toBe(svg);
      expect((await request(url)).status).toBe(401);
      expect((await request(`/app-icon/${SPACE}/${appId}`, { as: SAM })).status).toBe(404);
    });
  });
});
