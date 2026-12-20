import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// npm packages in pnpm-lock.yaml that must stay at or above a fixed release, and why.
const FLOORS: Record<string, { min: string; why: string }> = {
  // The server's acme-client reaches it through axios (GHSA-mrwp-f3q8-3g9p).
  "follow-redirects": { min: "1.16.2", why: "GHSA-mrwp-f3q8-3g9p" },
  // acme-client parses PEM with it (GHSA-7wch-p9px-956x, GHSA-5x38-2vff-x55p). 1.4.1 also fixes
  // GHSA-8hrf-8g6f-7xwp, GHSA-hqq3-7jhf-c5jx and GHSA-525v-9gp9-w22h, forge.tls crashes TurnPanel never
  // reaches, GHSA-86w9-cpqp-85rv, RSA signatures acme-client's helpers never verify, GHSA-6wvx-3r32-xmcg,
  // prototype pollution through the forge.http cookie jar nothing loads, and GHSA-5cwg-6vw7-rj6p, AES-GCM tag
  // lengths nothing here decrypts with. 1.4.4 lifts it past the small-order Ed25519 key acceptance
  // (GHSA-6889-vf6x-f3g5), the two forge.tls client crashes (GHSA-w4xr-hqv8-ch44, GHSA-j8rw-jp99-435v),
  // the forge.http ReDoS (GHSA-6cv4-p8m7-4r25) and the RSA multi-prime key misread (GHSA-w73w-hhm4-q25p).
  "node-forge": { min: "1.4.4", why: "GHSA-6889-vf6x-f3g5" },
  // The pi harness packages and @modelcontextprotocol/sdk spawn with it (GHSA-ghv9-86vm-4v8m, a Windows
  // batch-file command injection, and GHSA-m6qr-m48x-3xhh, argument injection through backslashes before
  // a double quote). 7.1.x is their ^7 line.
  "cross-spawn": { min: "7.1.0", why: "GHSA-ghv9-86vm-4v8m" },
  // pi-coding-agent globs with it (GHSA-cf2h-pxjq-68xw quadratic compile time, GHSA-c859-jr93-m5j4
  // escape() overmatching, GHSA-hqmv-qgp3-jx75 unbounded pattern cache, GHSA-3924-r96c-gp9w proto-key
  // cache-key bypass). pi-coding-agent 1.8.0 pins 11.0.9; pnpm-workspace.yaml lifts the 11.x line.
  minimatch: { min: "11.0.10", why: "GHSA-3924-r96c-gp9w" },
  semver: { min: "7.8.6", why: "GHSA-rfgr-cjwv-66j6" },
  // micromark-extension-math and rehype-katex render untrusted chat math with it (GHSA-238p-pmpm-9mq7,
  // a prototype-pollution bypass of its trust restrictions). apps/ui already ships 0.19.1 directly.
  katex: { min: "0.18.2", why: "GHSA-238p-pmpm-9mq7" },
  // pi-coding-agent 1.7.0 pins 8.12.4, and pnpm-workspace.yaml keeps the floor for anything older. Only 8.x is locked; 7.x's fix is 7.30.1.
  // 8.12.2 also keeps Agent's function-valued tls options (GHSA-2m5v-pch6-74hx,
  // apps/server/src/harnesses/pi/undici-tls.test.ts), rejects excessive content-encodings without
  // crashing (GHSA-xjj6-f33q-929c, apps/server/src/harnesses/pi/undici-content-encoding.test.ts),
  // survives a TLS 1.2 renegotiation onto another host's certificate (GHSA-qrxm-fqhp-jwvm,
  // apps/server/src/harnesses/pi/undici-renegotiation.test.ts), checks fetch integrity metadata with
  // non-lowercase algorithm tokens (GHSA-f72v-6w45-q472, apps/server/src/harnesses/pi/undici-integrity.test.ts),
  // bounds the EventSource parser's unfinished lines and events (GHSA-4qv8-2p9j-2685,
  // apps/server/src/harnesses/pi/undici-eventsource.test.ts), stops answering a WebSocket PING flood
  // until its PONGs drain (GHSA-9fm3-97px-rjf6, apps/server/src/harnesses/pi/undici-websocket-ping.test.ts)
  // and contains a downstream handler's throw in the decompress interceptor (GHSA-55wc-3pg8-jfw6,
  // apps/server/src/harnesses/pi/undici-decompress.test.ts).
  undici: { min: "8.12.2", why: "GHSA-4w7w-5xrc-9h26" },
  // standardwebhooks 1.4.1 (through @anthropic-ai/sdk) verifies webhook signatures with it
  // (GHSA-x3ff-w252-2g7j, Ed25519 signature malleability from a missing S < L check). No 1.x
  // carries the fix; 2.1.1 adds it. pnpm-workspace.yaml keeps the floor for anything older.
  "@stablelib/ed25519": { min: "2.1.1", why: "GHSA-x3ff-w252-2g7j" },
};

function lockedVersions(lock: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [, name, version] of lock.matchAll(/^ {2}'?(@?[^@\s']+)@(\d[^(:'\s]*)/gm)) {
    found.set(name, [...new Set([...(found.get(name) ?? []), version])]);
  }
  return found;
}

function atLeast(version: string, min: string): boolean {
  const a = version.split(/[.+-]/).slice(0, 3).map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

describe("pnpm lockfile", () => {
  const locked = lockedVersions(readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8"));

  for (const [name, { min, why }] of Object.entries(FLOORS)) {
    it(`locks ${name} at ${min} or later (${why})`, () => {
      const versions = locked.get(name) ?? [];
      expect(versions.length).toBeGreaterThan(0);
      for (const v of versions) expect(atLeast(v, min), `${name} ${v} is below ${min}`).toBe(true);
    });
  }

  it("compares versions numerically", () => {
    expect(atLeast("1.16.1", "1.16.2")).toBe(false);
    expect(atLeast("1.16.2", "1.16.2")).toBe(true);
    expect(atLeast("1.17.0", "1.16.2")).toBe(true);
  });
});

// The follow-redirects the server actually loads, through acme-client and axios.
type FollowRedirects = { http: { get: typeof import("node:http").get } };
function serverFollowRedirects(): FollowRedirects {
  const fromServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
  const fromAcme = createRequire(fromServer.resolve("acme-client"));
  const fromAxios = createRequire(fromAcme.resolve("axios"));
  return fromAxios("follow-redirects");
}

describe("follow-redirects across a cross-origin redirect", () => {
  const seen: IncomingHttpHeaders[] = [];
  const target = createServer((req, res) => {
    seen.push(req.headers);
    res.end("ok");
  });
  const origin = createServer((_req, res) => {
    res.writeHead(302, { location: `http://localhost:${(target.address() as AddressInfo).port}/` });
    res.end();
  });
  const listen = (s: Server) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  beforeAll(async () => {
    await listen(target);
    await listen(origin);
  });
  afterAll(() => {
    origin.close();
    target.close();
  });

  async function redirectedHeaders(sensitiveHeaders: string[]): Promise<IncomingHttpHeaders> {
    const { http } = serverFollowRedirects();
    seen.length = 0;
    await new Promise<void>((resolve, reject) => {
      const options = {
        host: "127.0.0.1",
        port: (origin.address() as AddressInfo).port,
        path: "/",
        headers: { "X-API-Key": "secret", "X-Harmless": "1" },
        sensitiveHeaders,
      };
      http
        .get(options, (res) => {
          res.resume();
          res.on("end", resolve);
        })
        .on("error", reject);
    });
    expect(seen).toHaveLength(1);
    return seen[0];
  }

  it("drops a custom sensitive header listed in a same-realm array", async () => {
    const headers = await redirectedHeaders(["X-API-Key"]);
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["x-harmless"]).toBe("1");
  });

  it("drops a custom sensitive header listed in a cross-realm array (GHSA-mrwp-f3q8-3g9p)", async () => {
    const crossRealm = runInNewContext(`["X-API-Key"]`) as string[];
    expect(Array.isArray(crossRealm)).toBe(true);
    // biome-ignore lint/suspicious/useIsArray: proves the array really comes from another realm
    expect(crossRealm instanceof Array).toBe(false);
    const headers = await redirectedHeaders(crossRealm);
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["x-harmless"]).toBe("1");
  });
});
