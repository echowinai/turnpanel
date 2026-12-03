import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { StreamServer } from "../stream/server.js";
import type { AppEnv } from "./app.js";
import { listen } from "./listen.js";

function get(socketPath: string, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        text += c;
      });
      res.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end();
  });
}

// `direct_listener = false` (reaching.md section 1): the proxy listener alone.
describe.skipIf(process.platform === "win32")("the listeners", () => {
  it("serves only the proxy listener when there is no direct listener", async () => {
    const app = new Hono<AppEnv>();
    app.get("/which", (c) => c.text(c.env.listener));
    const proxy = join(mkdtempSync(join(tmpdir(), "tp-listen-")), "proxy.sock");
    const listening = await listen({
      app,
      auth: { authenticate: async () => null },
      stream: {} as StreamServer,
      trustedProxies: () => [],
      direct: undefined,
      proxy,
    });
    try {
      expect(listening.direct).toBeUndefined();
      expect(await get(proxy, "/which")).toBe("proxy");
      // Changing the HTTPS provider has no direct listener to restart.
      await listening.retls(undefined);
      expect(await get(proxy, "/which")).toBe("proxy");
    } finally {
      await listening.close();
    }
  });
});
