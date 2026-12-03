import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The undici whose fetch pi installs as globalThis.fetch (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
type Undici = { fetch(url: string, init: { integrity: string }): Promise<{ text(): Promise<string> }> };
function piUndici(): Undici {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi))("undici");
}

const digest = (body: string) => createHash("sha256").update(body).digest("base64");

// GHSA-f72v-6w45-q472: undici < 8.12.2 only recognised lowercase algorithm tokens in fetch's
// `integrity`, so "SHA256-..." was ignored as unknown and a response with any body was accepted.
describe("pi's undici fetch with integrity metadata", () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((_req, res) => res.end("served body"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it.each(["sha256", "SHA256", "Sha256"])("rejects a mismatched body for a %s token", async (alg) => {
    const fetched = piUndici().fetch(url, { integrity: `${alg}-${digest("another body")}` });
    await expect(fetched).rejects.toMatchObject({ cause: { message: "integrity mismatch" } });
  });

  it.each(["sha256", "SHA256"])("accepts the matching body for a %s token", async (alg) => {
    const res = await piUndici().fetch(url, { integrity: `${alg}-${digest("served body")}` });
    expect(await res.text()).toBe("served body");
  });
});
