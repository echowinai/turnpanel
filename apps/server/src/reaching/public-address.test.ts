import { describe, expect, it } from "vitest";
import { PublicAddress, type PublicAddressDeps } from "./public-address.js";

const lan = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  en0: [
    { address: "fe80::1", family: "IPv6", internal: false },
    { address: "192.168.1.20", family: "IPv4", internal: false },
  ],
};

function build(o: Partial<PublicAddressDeps> = {}) {
  return new PublicAddress({
    domain: () => undefined,
    tunnel: () => undefined,
    listen: () => "127.0.0.1:7337",
    scheme: () => "http",
    interfaces: () => lan,
    ...o,
  });
}

describe("the public address", () => {
  it("is your own domain when one is set, over the tunnel", () => {
    const a = build({
      domain: () => "https://turnpanel.example.org/",
      tunnel: () => ({ enabled: true, address: "sam-studio.tunnel.example.org" }),
    });
    expect(a.current()).toMatchObject({ url: "https://turnpanel.example.org", source: "domain" });
  });

  it("is the tunnel's address while the tunnel is on and has one", () => {
    const a = build({ tunnel: () => ({ enabled: true, address: "sam-studio.tunnel.example.org" }) });
    expect(a.current()).toMatchObject({ url: "https://sam-studio.tunnel.example.org", source: "tunnel" });
  });

  it("is the organization's own domain the tunnel serves, when one is paid for and active", () => {
    const a = build({
      tunnel: () => ({ enabled: true, address: "sam-studio.tunnel.example.org" }),
      tunnelDomains: () => ["app.example.com"],
    });
    expect(a.current()).toMatchObject({ url: "https://app.example.com", source: "tunnel" });
    // A configured domain still comes first.
    const b = build({
      domain: () => "https://turnpanel.example.org",
      tunnel: () => ({ enabled: true, address: "sam-studio.tunnel.example.org" }),
      tunnelDomains: () => ["app.example.com"],
    });
    expect(b.current().url).toBe("https://turnpanel.example.org");
  });

  it("uses the selected address only while it is available", () => {
    const tunnel = "sam-studio.tunnel.example.org";
    const custom = "https://app.example.com";
    let preferred = `https://${tunnel}`;
    let domains = ["app.example.com", "tools.example.com"];
    const address = build({
      preferred: () => preferred,
      tunnel: () => ({ enabled: true, address: tunnel }),
      tunnelDomains: () => domains,
    });
    expect(address.url()).toBe(preferred);
    expect(address.current().options.map((option) => option.url)).toEqual([
      custom,
      "https://tools.example.com",
      preferred,
    ]);
    preferred = custom;
    expect(address.url()).toBe(custom);
    domains = [];
    expect(address.current()).toEqual({
      url: `https://${tunnel}`,
      source: "tunnel",
      options: [{ url: `https://${tunnel}`, source: "tunnel" }],
    });
  });

  it("falls back to the local address when the tunnel is on without an address, or off with a remembered one", () => {
    expect(build({ tunnel: () => ({ enabled: true, address: null }) }).current().source).toBe("local");
    expect(
      build({ tunnel: () => ({ enabled: false, address: "sam-studio.tunnel.example.org" }) }).current(),
    ).toMatchObject({ url: "http://127.0.0.1:7337", source: "local" });
  });

  it("uses this machine's local-network address when the listener is on every interface", () => {
    expect(build({ listen: () => "0.0.0.0:7337" }).current()).toMatchObject({
      url: "http://192.168.1.20:7337",
      source: "local",
    });
    expect(build({ listen: () => "0.0.0.0:7337", interfaces: () => ({ lo0: lan.lo0 }) }).url()).toBe(
      "http://127.0.0.1:7337",
    );
  });

  it("uses port 80 with Caddy in front, so the setup link needs no other port open", () => {
    expect(build({ listen: () => "0.0.0.0:7337", front: () => true }).current()).toMatchObject({
      url: "http://192.168.1.20",
      source: "local",
    });
    // A domain still wins.
    expect(build({ front: () => true, domain: () => "https://turnpanel.example.org" }).url()).toBe(
      "https://turnpanel.example.org",
    );
  });

  it("keeps the address the listener has when it is not on every interface, with its scheme", () => {
    expect(build({ listen: () => "127.0.0.1:7337" }).url()).toBe("http://127.0.0.1:7337");
    expect(build({ listen: () => "[::1]:7337", scheme: () => "https" }).url()).toBe("https://[::1]:7337");
  });

  it("follows changes without being rebuilt", () => {
    let domain: string | undefined;
    const a = build({ domain: () => domain });
    expect(a.current().source).toBe("local");
    domain = "https://turnpanel.example.org";
    expect(a.current().source).toBe("domain");
  });

  it("never hands out the machine's own address when there is no direct listener", () => {
    const a = build({ listen: () => "0.0.0.0:7337", direct: () => false });
    expect(a.current()).toMatchObject({ url: "http://127.0.0.1:7337", source: "local" });
    const tunnel = build({
      listen: () => "0.0.0.0:7337",
      direct: () => false,
      tunnel: () => ({ enabled: true, address: "studio.tunnel.example.org" }),
    });
    expect(tunnel.current()).toMatchObject({ url: "https://studio.tunnel.example.org", source: "tunnel" });
  });
});
