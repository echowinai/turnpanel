import { constants } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SpaceCa } from "../../egress/ca.js";

// The undici pi's fetch dispatcher runs on (pnpm-workspace.yaml overrides pi's 8.10.2 pin).
type Undici = {
  Agent: new (options: { connect: object }) => { close(): Promise<void> };
  request(url: string, options: { dispatcher: unknown }): Promise<{ body: { text(): Promise<string> } }>;
};
function piUndici(): Undici {
  const pi = new URL("../../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url);
  return createRequire(realpathSync(pi))("undici");
}

// GHSA-qrxm-fqhp-jwvm: when a TLS 1.2 server renegotiated onto a certificate for another host,
// Node destroyed the socket with ERR_TLS_CERT_ALTNAME_INVALID and undici < 8.12.2 asserted that
// code could not happen there, so the AssertionError was uncaught and ended the process.
describe("pi's undici when the server renegotiates TLS 1.2 onto another certificate", () => {
  const dir = mkdtempSync(join(tmpdir(), "undici-reneg-"));
  let server: net.Server;
  let url: string;
  let caPem: string;
  // The host the certificate presented on renegotiation is for, and the handshakes the server ran.
  let renegotiatedHost = "";
  let handshakes = 0;

  beforeAll(async () => {
    const ca = await SpaceCa.open(join(dir, "ca"), "undici");
    caPem = ca.certificatePem;
    const initial = await ca.leaf("localhost");
    // Each request makes the server renegotiate before it answers.
    const app = http.createServer((req, res) => {
      const socket = req.socket as tls.TLSSocket & { _handle: { enableCertCb(): void } };
      // Node only runs SNICallback on the first handshake unless the certificate callback is re-armed.
      socket._handle.enableCertCb();
      socket.renegotiate({ rejectUnauthorized: false }, (err) => {
        if (!err) res.end("ok");
      });
    });
    server = net.createServer((raw) => {
      let n = 0;
      const socket = new tls.TLSSocket(raw, {
        isServer: true,
        secureContext: initial,
        // Keeping the initial context on the first handshake keeps the certificate callback in place.
        SNICallback: (_name, cb) => {
          handshakes++;
          if (n++ === 0) return cb(null);
          ca.leaf(renegotiatedHost).then((c) => cb(null, c), cb);
        },
      });
      app.emit("connection", socket);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `https://localhost:${(server.address() as { port: number }).port}/`;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function fetchAfterRenegotiation(host: string) {
    renegotiatedHost = host;
    handshakes = 0;
    const { Agent, request } = piUndici();
    // TLS 1.3 has no renegotiation. Without a session ticket the renegotiation is a full
    // handshake, so the server presents a certificate again instead of resuming.
    const agent = new Agent({
      connect: { ca: caPem, maxVersion: "TLSv1.2", secureOptions: constants.SSL_OP_NO_TICKET },
    });
    try {
      const res = await request(url, { dispatcher: agent });
      return await res.body.text();
    } finally {
      await agent.close();
    }
  }

  it("completes a request across a renegotiation that keeps a matching certificate", async () => {
    expect(await fetchAfterRenegotiation("localhost")).toBe("ok");
    expect(handshakes).toBe(2);
  });

  it("fails the request, without crashing, when the new certificate is for another host", async () => {
    await expect(fetchAfterRenegotiation("other.example")).rejects.toMatchObject({
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    expect(handshakes).toBe(2);
  });
});
