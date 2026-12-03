import http from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSpecialAddress } from "./addresses.js";
import { createSafeFetch, type Resolver } from "./safe-fetch.js";

let server: http.Server;
let port: number;
const hits: string[] = [];

beforeEach(async () => {
  hits.length = 0;
  server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/hop") {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/secret` }).end();
    } else if (req.url === "/hop-internal") {
      res.writeHead(302, { location: `http://internal.example.org:${port}/secret` }).end();
    } else if (req.url === "/loop") {
      res.writeHead(302, { location: "/loop" }).end();
    } else if (req.url === "/gz") {
      res
        .writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" })
        .end(gzipSync("zipped hello"));
    } else if (req.url === "/br") {
      res
        .writeHead(200, { "content-encoding": "br", "content-type": "text/plain" })
        .end(brotliCompressSync("brotli hello"));
    } else if (req.url === "/ok-hop") {
      res.writeHead(301, { location: "/ok" }).end();
    } else {
      res.writeHead(200, { "content-type": "text/plain" }).end(req.url === "/secret" ? "secret" : "hello");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

const DNS: Record<string, string[]> = {
  "good.example.org": ["93.184.216.34"],
  "evil.example.org": ["10.0.0.5"],
  "mixed.example.org": ["93.184.216.34", "192.168.1.5"],
  "internal.example.org": ["192.168.1.5"],
  "localhost.example.org": ["127.0.0.1"],
  "meta.example.org": ["169.254.169.254"],
};
const resolve: Resolver = async (host) => {
  const a = DNS[host];
  if (!a) throw new Error("ENOTFOUND");
  return a;
};
// The test server is on loopback, so "public" addresses are mapped onto it after they pass the check.
const rewriteAddress = (a: string) => (a === "93.184.216.34" ? "127.0.0.1" : a);
const safe = () => createSafeFetch({ resolve, rewriteAddress });

describe("address ranges", () => {
  it.each([
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "127.0.0.1",
    "0.0.0.0",
    "169.254.169.254",
    "100.64.0.1",
    "100.100.100.200",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00:ec2::254",
    "fc00::1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1",
    "2002:7f00:1::",
    "not an address",
  ])("refuses %s", (a) => expect(isSpecialAddress(a)).toBe(true));

  it.each(["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.63.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])(
    "allows %s",
    (a) => expect(isSpecialAddress(a)).toBe(false),
  );
});

describe("createSafeFetch", () => {
  it("fetches a public name and follows a harmless redirect", async () => {
    const res = await safe()(`http://good.example.org:${port}/ok-hop`);
    expect(await res.text()).toBe("hello");
    expect(res.url).toBe(`http://good.example.org:${port}/ok`);
  });

  it("decompresses gzip", async () => {
    const res = await safe()(`http://good.example.org:${port}/gz`);
    expect(await res.text()).toBe("zipped hello");
  });

  it("decompresses Brotli", async () => {
    const res = await safe()(`http://good.example.org:${port}/br`);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.text()).toBe("brotli hello");
  });

  it("runs on a Node whose Brotli decoder has the CVE-2026-111497 fix (24.22.1 or later)", () => {
    // The fix added this decoder error; a Node without it decodes remote Brotli with the vulnerable decoder.
    expect((zlibConstants as Record<string, number>).BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH).toBeTypeOf(
      "number",
    );
  });

  it.each([
    `http://127.0.0.1:PORT/`,
    `http://[::1]:PORT/`,
    `http://[::ffff:127.0.0.1]:PORT/`,
    `http://2130706433:PORT/`,
    `http://169.254.169.254/latest/meta-data/`,
    `http://10.0.0.5/`,
  ])("refuses the address literal %s", async (url) => {
    await expect(safe()(url.replace("PORT", String(port)))).rejects.toMatchObject({ code: "forbidden" });
    expect(hits).toEqual([]);
  });

  it("refuses a name whose DNS answer is private, before connecting", async () => {
    for (const host of ["evil.example.org", "localhost.example.org", "meta.example.org"]) {
      await expect(safe()(`http://${host}:${port}/`)).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringContaining("private or special"),
      });
    }
    expect(hits).toEqual([]);
  });

  it("refuses a name when any of its addresses is private", async () => {
    await expect(safe()(`http://mixed.example.org:${port}/`)).rejects.toMatchObject({ code: "forbidden" });
    expect(hits).toEqual([]);
  });

  it("rechecks redirects: a public page redirecting to 127.0.0.1 is refused", async () => {
    await expect(safe()(`http://good.example.org:${port}/hop`)).rejects.toMatchObject({ code: "forbidden" });
    // The first hop was made, the second never was.
    expect(hits).toEqual(["/hop"]);
  });

  it("rechecks redirects to a name that resolves to a private address", async () => {
    await expect(safe()(`http://good.example.org:${port}/hop-internal`)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(hits).toEqual(["/hop-internal"]);
  });

  it("stops redirect loops", async () => {
    await expect(safe()(`http://good.example.org:${port}/loop`)).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Too many redirects"),
    });
  });

  it("lets a host through that the space's network policy allows", async () => {
    const f = createSafeFetch({ resolve, rewriteAddress, allowHost: (h) => h === "internal.example.org" });
    DNS["internal.example.org"] = ["127.0.0.1"];
    try {
      expect(await (await f(`http://internal.example.org:${port}/`)).text()).toBe("hello");
    } finally {
      DNS["internal.example.org"] = ["192.168.1.5"];
    }
  });

  it("refuses other schemes", async () => {
    await expect(safe()("file:///etc/passwd")).rejects.toMatchObject({ code: "invalid_input" });
  });
});
