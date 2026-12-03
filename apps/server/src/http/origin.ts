import { BlockList, isIP } from "node:net";
import type { Principal } from "@turnpanel/api";

export type Listener = "direct" | "proxy" | "internal";
export type Origin = Principal["origin"];

const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4");
// Shared address space (RFC 6598), where Tailscale gives each device its address. Its IPv6 range, fd7a:115c:a1e0::/48,
// is already in fc00::/7.
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

function unmap(ip: string): string {
  return ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

function family(ip: string): "ipv4" | "ipv6" {
  return isIP(ip) === 6 ? "ipv6" : "ipv4";
}

export function classifyAddress(address: string): Origin {
  const ip = unmap(address);
  if (!isIP(ip)) return "outside";
  if (LOOPBACK.check(ip, family(ip))) return "local";
  if (PRIVATE.check(ip, family(ip))) return "lan";
  return "outside";
}

export interface RequestOrigin {
  origin: Origin;
  /** The client address as far as this listener can know it. */
  ip: string | undefined;
}

/**
 * Where a request comes from is decided by the listener it arrived on, never
 * by a header from an untrusted hop (reaching.md §1).
 */
export function requestOrigin(
  listener: Listener,
  remoteAddress: string | undefined,
  headers: Headers,
  trustedProxies: readonly string[],
): RequestOrigin {
  const forwardedFor = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (listener === "internal") return { origin: "internal", ip: remoteAddress };
  if (listener === "proxy") return { origin: "outside", ip: forwardedFor ?? remoteAddress };
  const remote = remoteAddress ? unmap(remoteAddress) : undefined;
  if (remote && trustedProxies.includes(remote) && forwardedFor) {
    // A trusted proxy on this machine (the UI's development server) stands in for the browser: the browser's own
    // address decides, as if it had connected directly. One on another host relays outside traffic.
    if (classifyAddress(remote) === "local")
      return { origin: classifyAddress(forwardedFor), ip: unmap(forwardedFor) };
    return { origin: "outside", ip: forwardedFor };
  }
  return { origin: remote ? classifyAddress(remote) : "outside", ip: remote };
}

/**
 * The origins a browser can reach the direct listener at, for sign-in's origin
 * check. Listening on all interfaces means this machine's own addresses on the
 * local network too, so people on the LAN can sign in without a public URL.
 */
export function ownOrigins(
  listen: string,
  scheme: "http" | "https",
  interfaces: NodeJS.Dict<{ address: string; family: string; internal: boolean }[]>,
): string[] {
  const i = listen.lastIndexOf(":");
  const host = listen.slice(0, i).replace(/^\[|\]$/g, "");
  const port = listen.slice(i + 1);
  const hosts = new Set<string>();
  if (host === "0.0.0.0" || host === "::") {
    hosts.add("localhost");
    for (const list of Object.values(interfaces)) {
      for (const a of list ?? []) {
        if (a.family === "IPv4" || a.family === "IPv6")
          hosts.add(a.address.includes(":") ? `[${a.address}]` : a.address);
      }
    }
  } else {
    hosts.add(host.includes(":") ? `[${host}]` : host);
    if (host === "127.0.0.1" || host === "::1") hosts.add("localhost");
  }
  return [...hosts].map((h) => `${scheme}://${h}:${port}`);
}

/**
 * Whether the page a browser request comes from is this server's own, so the person's session may be used for it
 * (identity.md §4). Browsers name the page in `Origin` on every request that can change something and on every
 * WebSocket, and a page can't forge it. It must be one of the organization's own origins or the very host the
 * request was sent to: never a sibling name on a shared domain or a space's port on this machine, which browsers
 * count as the same site, so `SameSite` cookies don't stop them. No `Origin` is a navigation, a same-origin read
 * or a client that isn't a browser.
 */
export function pageIsOurs(headers: Headers, own: readonly string[]): boolean {
  const page = headers.get("origin");
  if (page === null) return true;
  let url: URL;
  try {
    url = new URL(page);
  } catch {
    // "null": a sandboxed frame, a file, or a redirect from another site.
    return false;
  }
  if (own.includes(url.origin)) return true;
  const defaultPort = url.protocol === "https:" ? ":443" : ":80";
  return [headers.get("host"), headers.get("x-forwarded-host")].some(
    (h) => !!h && (h === url.host || h === `${url.host}${defaultPort}`),
  );
}
