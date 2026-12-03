import { jobTools, type Principal, spaceTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit } from "../testing/fakes.js";
import { type Authenticator, createApp } from "./app.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member");

const auth: Authenticator = {
  async authenticate(headers, origin) {
    return headers.get("authorization") === "Bearer good"
      ? ({ caller: "session", personId: "usr_sam", spaces: "all", ...origin } as Principal)
      : null;
  },
};

function app() {
  const registry = new ToolRegistry(new Broker(facts), new MemoryAudit());
  registry.implement(jobTools.jobsStop, () => ({ ok: true as const }));
  registry.implement(spaceTools.spacesList, (input) => ({
    // A long list stands for a long thread's page.
    items: input.includeArchived
      ? (Array.from({ length: 200 }, () => ({ id: "spc_alpha", name: "Alpha" })) as never)
      : [],
  }));
  return createApp({ registry, auth, trustedProxies: () => [] });
}

const env = { listener: "direct" as const, remoteAddress: "127.0.0.1" };
const call = (path: string, init: RequestInit = {}) => app().request(path, init, env);

describe("the HTTP API", () => {
  it("asks for a credential with the error object", async () => {
    const res = await call("/api/v1/tools/spaces.list", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthenticated" });
  });

  it("runs space tools on the space in the path", async () => {
    const res = await call("/api/v1/spaces/spc_alpha/tools/jobs.stop", {
      method: "POST",
      headers: { authorization: "Bearer good" },
      body: JSON.stringify({ jobId: "job_1" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("compresses an answer for a client that accepts it", async () => {
    const res = await call("/api/v1/tools/spaces.list", {
      method: "POST",
      headers: { authorization: "Bearer good", "accept-encoding": "gzip" },
      body: JSON.stringify({ includeArchived: true }),
    });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const text = await new Response(res.body?.pipeThrough(new DecompressionStream("gzip"))).text();
    expect(JSON.parse(text).items).toHaveLength(200);
  });

  it("leaves proxy responses as JSON so the proxy owns compression", async () => {
    for (const path of ["/api/v1/tools/spaces.list", "/api/v1/spaces/spc_alpha/tools/spaces.list"]) {
      const res = await app().request(
        path,
        {
          method: "POST",
          headers: { authorization: "Bearer good", "accept-encoding": "gzip, deflate, br" },
          body: JSON.stringify({ includeArchived: true }),
        },
        { listener: "proxy", remoteAddress: "127.0.0.1" },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      const body = (await res.json()) as { items: unknown[] };
      expect(body.items).toHaveLength(200);
    }
  });

  it("maps error codes to HTTP statuses", async () => {
    const res = await call("/api/v1/spaces/spc_other/tools/jobs.stop", {
      method: "POST",
      headers: { authorization: "Bearer good" },
      body: JSON.stringify({ jobId: "job_1" }),
    });
    expect(res.status).toBe(404);
    const bad = await call("/api/v1/tools/spaces.list", {
      method: "POST",
      headers: { authorization: "Bearer good" },
      body: "{",
    });
    expect(bad.status).toBe(400);
  });

  it("lists only the tools this credential may see, with JSON Schemas", async () => {
    const res = await call("/api/v1/tools", { headers: { authorization: "Bearer good" } });
    const body = (await res.json()) as { items: { name: string; inputSchema: { type: string } }[] };
    expect(body.items.map((t) => t.name)).toEqual(["jobs.stop", "spaces.list"]);
    expect(body.items[0]?.inputSchema.type).toBe("object");
  });
});
