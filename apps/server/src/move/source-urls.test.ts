import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { isPrivateAddress, moveSourceUrls } from "./source-urls.js";

const nic = (address: string, family: "IPv4" | "IPv6", internal = false) =>
  ({ address, family, internal, netmask: "", mac: "", cidr: null }) as unknown as NetworkInterfaceInfo;

const interfaces = {
  lo: [nic("127.0.0.1", "IPv4", true), nic("::1", "IPv6", true)],
  eth0: [nic("203.0.113.7", "IPv4"), nic("2001:db8::7", "IPv6"), nic("fe80::1", "IPv6")],
  eth1: [nic("10.20.0.5", "IPv4")],
  tailscale0: [nic("100.101.102.103", "IPv4")],
};

describe("a move code's source URLs", () => {
  it("are the public address, then the listener's private addresses, never loopback", () => {
    expect(
      moveSourceUrls(
        "https://harbour.example.org/",
        { host: "0.0.0.0", port: 7337, secure: false },
        interfaces,
      ),
    ).toEqual(["https://harbour.example.org", "http://10.20.0.5:7337", "http://100.101.102.103:7337"]);
  });

  it("take every address over HTTPS, and a listener bound to one address only that one", () => {
    expect(moveSourceUrls(null, { host: "0.0.0.0", port: 443, secure: true }, interfaces)).toEqual([
      "https://203.0.113.7:443",
      "https://10.20.0.5:443",
      "https://100.101.102.103:443",
    ]);
    expect(moveSourceUrls(null, { host: "127.0.0.1", port: 7337, secure: false }, interfaces)).toEqual([]);
    expect(moveSourceUrls(null, { host: "::", port: 7337, secure: true }, interfaces)).toContain(
      "https://[2001:db8::7]:7337",
    );
  });

  it("know private addresses", () => {
    for (const a of [
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.1",
      "192.168.1.1",
      "100.64.0.1",
      "fd7a:115c:a1e0::1",
      "fc00::1",
    ])
      expect(isPrivateAddress(a)).toBe(true);
    for (const a of ["172.32.0.1", "203.0.113.7", "100.128.0.1", "2001:db8::1"])
      expect(isPrivateAddress(a)).toBe(false);
  });
});
