import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet, type IncomingMessage, type Server } from "node:http";
import { request } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { caddyConfig, createCaddyProvider } from "./caddy.js";
import { testConfig } from "./test-config.js";
import { createTlsProvider } from "./tls.js";

// reaching.md section 2: with Caddy in front, TurnPanel hands it the domain and Caddy serves HTTPS on it.

const DOMAIN = "turnpanel.example.org";
const config = () => testConfig({ TURNPANEL_PUBLIC_URL: `https://${DOMAIN}`, TURNPANEL_HTTPS_MODE: "acme" });
// Unix socket paths are limited to about 100 bytes, so these live in a short folder.
const shortDir = () => mkdtempSync(join("/tmp", "tpc-"));
const servers: Server[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

const listenOn = (server: Server, path: string) =>
  new Promise<void>((r) => {
    servers.push(server);
    server.listen(path, r);
  });

describe.skipIf(process.platform === "win32")("the Caddy provider", () => {
  it("loads the site for the domain, forwarding to the proxy listener, with its admin socket kept", async () => {
    const dir = shortDir();
    const loads: unknown[] = [];
    await listenOn(
      createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/load") loads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          res.end("null");
        });
      }),
      join(dir, "admin.sock"),
    );
    const p = createCaddyProvider({
      config: config(),
      admin: join(dir, "admin.sock"),
      proxySocket: "/run/turnpanel/proxy.sock",
      checkEveryMs: 3_600_000,
    });
    await p.start();
    p.stop();
    expect(p.direct).toBe(false);
    expect(p.secureContext()).toBeUndefined();
    expect(loads[0]).toEqual(
      caddyConfig({
        admin: join(dir, "admin.sock"),
        domain: DOMAIN,
        proxySocket: "/run/turnpanel/proxy.sock",
      }),
    );
    expect(JSON.stringify(loads[0])).toContain('"dial":"unix//run/turnpanel/proxy.sock"');
    expect((loads[0] as { admin: { listen: string } }).admin.listen).toBe(
      `unix/${join(dir, "admin.sock")}|0660`,
    );
    // Moving away from it leaves Caddy answering on port 80 only, with the same admin socket.
    await p.release?.();
    expect(loads.at(-1)).toEqual(
      caddyConfig({ admin: join(dir, "admin.sock"), proxySocket: "/run/turnpanel/proxy.sock" }),
    );
    expect(JSON.stringify(loads.at(-1))).not.toContain(DOMAIN);
  });

  it("is what your own domain uses when Caddy is configured, and leaves 7337 plain", () => {
    const withCaddy = testConfig({
      TURNPANEL_PUBLIC_URL: `https://${DOMAIN}`,
      TURNPANEL_HTTPS_MODE: "acme",
      TURNPANEL_CADDY_ADMIN: "/run/turnpanel-web/admin.sock",
    });
    const chosen = createTlsProvider({
      config: withCaddy,
      dataDir: shortDir(),
      proxySocket: "/run/turnpanel/proxy.sock",
    });
    expect(chosen.mode).toBe("acme");
    expect(chosen.direct).toBe(false);
    const builtIn = createTlsProvider({
      config: config(),
      dataDir: shortDir(),
      proxySocket: "/run/turnpanel/proxy.sock",
    });
    expect(builtIn.direct).toBeUndefined();
  });

  it("waits a few minutes for a new certificate before calling its absence a problem", async () => {
    const dir = shortDir();
    await listenOn(
      createServer((_req, res) => res.end('{"listen":[":443"]}')),
      join(dir, "admin.sock"),
    );
    let clock = 1_000_000;
    const p = createCaddyProvider({
      config: config(),
      admin: join(dir, "admin.sock"),
      proxySocket: "/run/turnpanel/proxy.sock",
      // Nothing listens there, so no certificate is served.
      httpsPort: 9,
      checkEveryMs: 3_600_000,
      now: () => clock,
    });
    await p.start();
    await p.check();
    expect(p.status().lastError).toBeUndefined();
    expect(p.status().notes?.[0]).toContain("Getting a certificate");
    clock += 4 * 60_000;
    await p.check();
    p.stop();
    expect(p.status().lastError).toContain("must point at this server");
  });

  it("answers on port 80 with no domain, and its start at boot keeps trying while Caddy isn't up", async () => {
    const off = createTlsProvider({
      config: testConfig({
        TURNPANEL_HTTPS_MODE: "off",
        TURNPANEL_CADDY_ADMIN: join(shortDir(), "absent.sock"),
      }),
      dataDir: shortDir(),
      proxySocket: "/run/turnpanel/proxy.sock",
    });
    expect(off.mode).toBe("off");
    expect(off.direct).toBe(false);
    await expect(off.start()).rejects.toThrow(/isn't answering/);
    off.stop();
    expect(
      JSON.stringify(caddyConfig({ admin: "/a.sock", proxySocket: "/run/turnpanel/proxy.sock" })),
    ).toContain('":80"');
  });

  it("refuses to start, in words that say what to check, when Caddy isn't there", async () => {
    const p = createCaddyProvider({
      config: config(),
      admin: join(shortDir(), "missing.sock"),
      proxySocket: "/run/turnpanel/proxy.sock",
    });
    await expect(p.start()).rejects.toThrow(/Caddy\) isn't answering .*systemctl status turnpanel-web/);
  });

  it("needs a domain of your own, like the built-in client", async () => {
    const p = createCaddyProvider({
      config: testConfig({ TURNPANEL_PUBLIC_URL: "https://203.0.113.5", TURNPANEL_HTTPS_MODE: "acme" }),
      admin: "/nowhere.sock",
      proxySocket: "/run/turnpanel/proxy.sock",
    });
    await expect(p.start()).rejects.toThrow(/domain names/);
  });
});

// The Caddy on PATH, by its full path: it is started with an environment of its own, with no PATH to search.
const which = spawnSync("sh", ["-c", "command -v caddy"], { encoding: "utf8" });
const caddyBin = which.status === 0 ? which.stdout.trim() : "";
const caddy = caddyBin ? spawnSync(caddyBin, ["version"], { encoding: "utf8" }) : { status: 1 };
describe.skipIf(caddy.status !== 0 || process.platform === "win32")("with a real Caddy", () => {
  /** A free TCP port, for Caddy to serve on instead of 80 and 443. */
  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as AddressInfo).port;
        s.close(() => resolve(port));
      });
    });

  it("serves the domain over HTTPS and forwards to the proxy listener with the forwarded headers", async () => {
    const dir = shortDir();
    const adminSock = join(dir, "admin.sock");
    const proxySock = join(dir, "proxy.sock");
    let seen: IncomingMessage["headers"] | undefined;
    await listenOn(
      createServer((req, res) => {
        seen = req.headers;
        res.end("from TurnPanel");
      }),
      proxySock,
    );
    writeFileSync(join(dir, "caddy.json"), JSON.stringify({ admin: { listen: `unix/${adminSock}|0660` } }));
    const child = spawn(caddyBin, ["run", "--config", join(dir, "caddy.json")], {
      env: { HOME: dir, XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: join(dir, "config") },
      stdio: "ignore",
    });
    children.push(child);
    for (let i = 0; i < 100 && !existsSync(adminSock); i++) await new Promise((r) => setTimeout(r, 100));

    const [httpPort, httpsPort] = [await freePort(), await freePort()];
    const p = createCaddyProvider({
      config: config(),
      admin: adminSock,
      proxySocket: proxySock,
      httpPort,
      httpsPort,
      issuer: { module: "internal" },
      checkEveryMs: 3_600_000,
    });
    await p.start();
    const get = () =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: httpsPort,
            servername: DOMAIN,
            headers: { host: DOMAIN },
            rejectUnauthorized: false,
          },
          (res) => {
            let body = "";
            res.on("data", (c) => {
              body += c;
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
    let answer = { status: 0, body: "" };
    for (let i = 0; i < 50 && answer.status !== 200; i++) {
      answer = await get().catch(() => ({ status: 0, body: "" }));
      if (answer.status !== 200) await new Promise((r) => setTimeout(r, 200));
    }
    expect(answer).toEqual({ status: 200, body: "from TurnPanel" });
    expect(seen?.host).toBe(DOMAIN);
    expect(seen?.["x-forwarded-proto"]).toBe("https");
    expect(seen?.["x-forwarded-host"]).toBe(DOMAIN);
    expect(seen?.["x-forwarded-for"]).toBe("127.0.0.1");

    await p.check();
    expect(p.status()).toMatchObject({ mode: "acme", domain: DOMAIN });
    expect(p.status().notAfter).toBeInstanceOf(Date);
    expect(p.status().lastError).toBeUndefined();

    // Port 80: the domain goes to HTTPS, and any other name (the server's address) still reaches TurnPanel.
    const plain = (host: string) =>
      new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
        const req = httpGet({ host: "127.0.0.1", port: httpPort, headers: { host } }, (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body,
              ...(res.headers.location ? { location: res.headers.location } : {}),
            }),
          );
        });
        req.on("error", reject);
      });
    expect(await plain(DOMAIN)).toMatchObject({ status: 308, location: `https://${DOMAIN}:${httpsPort}/` });
    expect(await plain("203.0.113.10")).toMatchObject({ status: 200, body: "from TurnPanel" });

    await p.release?.();
    p.stop();
    expect((await get().catch(() => ({ status: 0, body: "" }))).status).not.toBe(200);
    // Handed back, port 80 still answers with TurnPanel for any address.
    expect(await plain("203.0.113.10")).toMatchObject({ status: 200, body: "from TurnPanel" });
  }, 60_000);
});
