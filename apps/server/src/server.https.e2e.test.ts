import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, describe, expect, it } from "vitest";
import { opensslAvailable, selfSigned } from "./reaching/test-certificates.js";
import { type RunningServer, startServer } from "./server.js";
import { ownProxyPort } from "./testing/proxy-env.js";

let server: RunningServer | undefined;
afterAll(async () => {
  await server?.stop();
});

describe.skipIf(!opensslAvailable())("HTTPS on the direct listener", () => {
  it("serves the API over TLS with an imported certificate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-https-"));
    const pem = selfSigned("localhost");
    writeFileSync(join(dir, "cert.pem"), pem.certPem);
    writeFileSync(join(dir, "key.pem"), pem.keyPem, { mode: 0o600 });
    server = await startServer({
      config: loadServerConfig({
        env: {
          TURNPANEL_DATA_DIR: join(dir, "data"),
          ...ownProxyPort,
          TURNPANEL_HTTPS_MODE: "files",
          TURNPANEL_HTTPS_CERT_FILE: join(dir, "cert.pem"),
          TURNPANEL_HTTPS_KEY_FILE: join(dir, "key.pem"),
        },
        platform: "darwin",
        home: dir,
      }),
      secretKey: randomBytes(32),
      listen: "127.0.0.1:0",
      log: () => {},
    });
    expect(server.url).toMatch(/^https:/);
    const body = await new Promise<string>((resolve, reject) => {
      get(`${server?.url}/api/v1/health`, { ca: pem.certPem, servername: "localhost" }, (res) => {
        let text = "";
        res.on("data", (d) => {
          text += d;
        });
        res.on("end", () => resolve(text));
      }).on("error", reject);
    });
    expect(JSON.parse(body)).toEqual({ ok: true });
  });
});
