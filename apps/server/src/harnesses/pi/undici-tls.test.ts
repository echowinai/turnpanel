import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SpaceCa } from "../../egress/ca.js";

// The undici pi's fetch dispatcher runs on (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
type Undici = {
  Agent: new (options: { tls: object }) => { close(): Promise<void> };
  request(url: string, options: { dispatcher: unknown }): Promise<{ body: { text(): Promise<string> } }>;
};
function piUndici(): Undici {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi))("undici");
}

// GHSA-2m5v-pch6-74hx: undici < 8.12.2 JSON-cloned Agent options, dropping a function-valued
// `tls` option such as checkServerIdentity, so a pinned-away certificate was still accepted.
describe("pi's undici Agent with a tls checkServerIdentity", () => {
  const dir = mkdtempSync(join(tmpdir(), "undici-tls-"));
  let server: https.Server;
  let url: string;
  let caPem: string;

  beforeAll(async () => {
    const ca = await SpaceCa.open(join(dir, "ca"), "undici");
    caPem = ca.certificatePem;
    server = https.createServer(
      { SNICallback: (_n, cb) => ca.leaf("localhost").then((c) => cb(null, c)) },
      (_q, r) => r.end("ok"),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `https://localhost:${(server.address() as { port: number }).port}/`;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function fetchWith(checkServerIdentity: () => Error | undefined) {
    const { Agent, request } = piUndici();
    const agent = new Agent({ tls: { ca: caPem, checkServerIdentity } });
    try {
      const res = await request(url, { dispatcher: agent });
      return await res.body.text();
    } finally {
      await agent.close();
    }
  }

  it("connects when the callback accepts the certificate, and did call it", async () => {
    let calls = 0;
    expect(
      await fetchWith(() => {
        calls++;
        return undefined;
      }),
    ).toBe("ok");
    expect(calls).toBeGreaterThan(0);
  });

  it("refuses a certificate the callback rejects", async () => {
    await expect(fetchWith(() => new Error("pinned key mismatch"))).rejects.toThrow("pinned key mismatch");
  });
});
