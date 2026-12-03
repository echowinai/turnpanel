import { BlockList, isIP } from "node:net";

/**
 * Address ranges a server-side fetch must never reach on its own (web.md §3): the workspace's own
 * network, the host, and the cloud metadata services. Written out as ranges so a reader can check
 * each one; a new range is a line here.
 */
const SPECIAL: readonly [string, number, "ipv4" | "ipv6"][] = [
  ["0.0.0.0", 8, "ipv4"], // "this network"
  ["10.0.0.0", 8, "ipv4"], // RFC 1918
  ["100.64.0.0", 10, "ipv4"], // carrier-grade NAT, also Alibaba's metadata service
  ["127.0.0.0", 8, "ipv4"], // loopback
  ["169.254.0.0", 16, "ipv4"], // link-local, AWS/GCP/Azure metadata
  ["172.16.0.0", 12, "ipv4"], // RFC 1918
  ["192.0.0.0", 24, "ipv4"], // IETF protocol assignments
  ["192.0.2.0", 24, "ipv4"], // documentation
  ["192.88.99.0", 24, "ipv4"], // 6to4 relays
  ["192.168.0.0", 16, "ipv4"], // RFC 1918
  ["198.18.0.0", 15, "ipv4"], // benchmarking
  ["198.51.100.0", 24, "ipv4"], // documentation
  ["203.0.113.0", 24, "ipv4"], // documentation
  ["224.0.0.0", 4, "ipv4"], // multicast
  ["240.0.0.0", 4, "ipv4"], // reserved and broadcast
  ["::", 96, "ipv6"], // unspecified, loopback and IPv4-compatible
  ["64:ff9b::", 96, "ipv6"], // NAT64: reaches IPv4 hosts
  ["64:ff9b:1::", 48, "ipv6"],
  ["100::", 64, "ipv6"], // discard
  ["2001::", 23, "ipv6"], // protocol assignments, Teredo
  ["2001:db8::", 32, "ipv6"], // documentation
  ["2002::", 16, "ipv6"], // 6to4: embeds an IPv4 host
  ["fc00::", 7, "ipv6"], // unique local
  ["fe80::", 10, "ipv6"], // link-local
  ["fec0::", 10, "ipv6"], // site-local (deprecated)
  ["ff00::", 8, "ipv6"], // multicast
];

const list = new BlockList();
for (const [net, prefix, family] of SPECIAL) list.addSubnet(net, prefix, family);

/** The IPv4 address inside an IPv4-mapped IPv6 address (`::ffff:7f00:1`), if it is one. */
function mappedV4(ip: string): string | undefined {
  const lower = ip.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return undefined;
  const hi = Number.parseInt(hex[1] as string, 16);
  const lo = Number.parseInt(hex[2] as string, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True when the address is private, loopback, link-local, a metadata address or otherwise not the public internet. */
export function isSpecialAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0] as string;
  const family = isIP(bare);
  if (family === 0) return true; // not an address at all: refuse rather than guess
  const v4 = family === 6 ? mappedV4(bare) : bare;
  if (v4) return list.check(v4, "ipv4");
  return list.check(bare, "ipv6");
}
