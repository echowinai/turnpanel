import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { AppEnv } from "./app.js";
import { mountUi } from "./static.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("mountUi", () => {
  it("serves the current index.html after the UI is rebuilt, not the one it started with", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-ui-"));
    dirs.push(dir);
    const index = join(dir, "index.html");
    writeFileSync(index, '<script src="/assets/index-old.js"></script>');
    const app = new Hono<AppEnv>();
    mountUi(app, dir);
    const first = await app.request("/sign-in");
    expect(first.headers.get("cache-control")).toBe("no-cache");
    expect(await first.text()).toContain("index-old.js");

    writeFileSync(index, '<script src="/assets/index-new.js"></script>');
    // A rebuild within the same clock tick as the first write would look unchanged; move the time on.
    const later = new Date(Date.now() + 5_000);
    utimesSync(index, later, later);
    expect(await (await app.request("/sign-in")).text()).toContain("index-new.js");
  });

  it("caches hashed /assets immutably and compresses only for direct listeners", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-ui-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><html></html>");
    mkdirSync(join(dir, "assets"));
    const payload = `export const x = "${"a".repeat(4096)}";`;
    writeFileSync(join(dir, "assets", "app-abc123.js"), payload);
    const app = new Hono<AppEnv>();
    mountUi(app, dir);

    const direct = await app.request(
      "/assets/app-abc123.js",
      { headers: { "accept-encoding": "gzip" } },
      { listener: "direct", remoteAddress: "127.0.0.1" },
    );
    expect(direct.status).toBe(200);
    expect(direct.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(direct.headers.get("content-encoding")).toBe("gzip");
    const decoded = await new Response(direct.body?.pipeThrough(new DecompressionStream("gzip"))).text();
    expect(decoded).toBe(payload);

    const proxied = await app.request(
      "/assets/app-abc123.js",
      { headers: { "accept-encoding": "gzip" } },
      { listener: "proxy", remoteAddress: "127.0.0.1" },
    );
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(proxied.headers.get("content-encoding")).toBeNull();
    expect(await proxied.text()).toBe(payload);
  });
});
