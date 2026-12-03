import { describe, expect, it } from "vitest";
import { classifyAddress, ownOrigins, pageIsOurs, requestOrigin } from "./origin.js";

const h = (init: Record<string, string> = {}) => new Headers(init);

describe("request origin", () => {
  it("classifies loopback, private and public addresses", () => {
    expect(classifyAddress("127.0.0.1")).toBe("local");
    expect(classifyAddress("::ffff:127.0.0.1")).toBe("local");
    expect(classifyAddress("::1")).toBe("local");
    expect(classifyAddress("192.168.1.20")).toBe("lan");
    expect(classifyAddress("fd12::1")).toBe("lan");
    // Tailscale devices, on both its address ranges.
    expect(classifyAddress("100.101.102.103")).toBe("lan");
    expect(classifyAddress("fd7a:115c:a1e0::1")).toBe("lan");
    expect(classifyAddress("100.128.0.1")).toBe("outside");
    expect(classifyAddress("203.0.113.9")).toBe("outside");
  });

  it("never treats a request as local because of a header", () => {
    const r = requestOrigin("direct", "203.0.113.9", h({ "x-forwarded-for": "127.0.0.1" }), []);
    expect(r).toEqual({ origin: "outside", ip: "203.0.113.9" });
  });

  it("treats everything on the proxy listener as outside and reads forwarded headers there", () => {
    expect(requestOrigin("proxy", undefined, h({ "x-forwarded-for": "198.51.100.4, 10.0.0.2" }), [])).toEqual(
      {
        origin: "outside",
        ip: "198.51.100.4",
      },
    );
  });

  it("reads forwarded headers on the direct listener only from trusted proxies", () => {
    expect(
      requestOrigin("direct", "10.0.0.5", h({ "x-forwarded-for": "198.51.100.4" }), ["10.0.0.5"]),
    ).toEqual({
      origin: "outside",
      ip: "198.51.100.4",
    });
    expect(
      requestOrigin("direct", "10.0.0.6", h({ "x-forwarded-for": "198.51.100.4" }), ["10.0.0.5"]),
    ).toEqual({
      origin: "lan",
      ip: "10.0.0.6",
    });
  });

  it("takes the browser's own address from a trusted proxy on this machine, such as the UI's dev server", () => {
    const via = (client: string) =>
      requestOrigin("direct", "127.0.0.1", h({ "x-forwarded-for": client }), ["127.0.0.1"]).origin;
    expect(via("192.168.1.40")).toBe("lan");
    expect(via("::ffff:192.168.1.40")).toBe("lan");
    expect(via("127.0.0.1")).toBe("local");
    expect(via("198.51.100.4")).toBe("outside");
    // Without the header it is the proxy's own connection, from this machine.
    expect(requestOrigin("direct", "127.0.0.1", h({}), ["127.0.0.1"]).origin).toBe("local");
  });
});

describe("own origins", () => {
  const nics = {
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [
      { address: "192.168.1.20", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
    ],
  };

  it("lists the machine's LAN addresses when listening on all interfaces", () => {
    expect(ownOrigins("0.0.0.0:7337", "http", nics)).toEqual([
      "http://localhost:7337",
      "http://127.0.0.1:7337",
      "http://192.168.1.20:7337",
      "http://[fe80::1]:7337",
    ]);
  });

  it("lists only the bound address otherwise", () => {
    expect(ownOrigins("127.0.0.1:7337", "https", nics)).toEqual([
      "https://127.0.0.1:7337",
      "https://localhost:7337",
    ]);
  });
});

describe("the page a request comes from", () => {
  it("takes a request with no Origin: a navigation, a same-origin read or a client that isn't a browser", () => {
    expect(pageIsOurs(h({ host: "studio.example.com" }), [])).toBe(true);
  });

  it("takes a page on the host the request was sent to, with or without its default port", () => {
    expect(pageIsOurs(h({ origin: "https://studio.example.com", host: "studio.example.com" }), [])).toBe(
      true,
    );
    expect(pageIsOurs(h({ origin: "https://studio.example.com", host: "studio.example.com:443" }), [])).toBe(
      true,
    );
    expect(pageIsOurs(h({ origin: "http://192.168.1.10:7337", host: "192.168.1.10:7337" }), [])).toBe(true);
    // Behind the tunnel or a proxy, the public name arrives as the forwarded host.
    expect(
      pageIsOurs(
        h({
          origin: "https://studio.example.com",
          host: "localhost",
          "x-forwarded-host": "studio.example.com",
        }),
        [],
      ),
    ).toBe(true);
  });

  it("takes one of the organization's own origins, such as the development UI's rewritten one", () => {
    expect(
      pageIsOurs(h({ origin: "http://127.0.0.1:7337", host: "localhost:5173" }), ["http://127.0.0.1:7337"]),
    ).toBe(true);
  });

  it("refuses a sibling name on a shared domain, which browsers count as the same site", () => {
    expect(pageIsOurs(h({ origin: "https://other.example.net", host: "studio.example.net" }), [])).toBe(
      false,
    );
  });

  it("refuses a space's port on this machine: another port is the same site but not the same origin", () => {
    expect(pageIsOurs(h({ origin: "http://192.168.1.10:3000", host: "192.168.1.10:7337" }), [])).toBe(false);
    expect(
      pageIsOurs(h({ origin: "http://localhost:3000", host: "localhost:7337" }), ["http://localhost:7337"]),
    ).toBe(false);
  });

  it("refuses an opaque page and a scheme that isn't the server's default port", () => {
    expect(pageIsOurs(h({ origin: "null", host: "studio.example.com" }), [])).toBe(false);
    expect(pageIsOurs(h({ origin: "http://studio.example.com", host: "studio.example.com:443" }), [])).toBe(
      false,
    );
  });
});
