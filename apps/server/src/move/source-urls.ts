import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";

/** Where the direct listener bound: its host as configured (0.0.0.0 or :: for every address), port and scheme. */
export interface BoundListener {
  host: string;
  port: number;
  secure: boolean;
}

/** RFC 1918, ULA (fc00::/7) and Tailscale's (100.64.0.0/10 and fd7a:115c:a1e0::/48, which is inside ULA). */
export function isPrivateAddress(address: string): boolean {
  const a = address.toLowerCase();
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return (
      x === 10 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 100 && y >= 64 && y <= 127)
    );
  }
  return /^f[cd][0-9a-f]{2}:/.test(a);
}

const LOOPBACK = /^(127\.|::1$|localhost$)/i;

/**
 * The `source` URLs of a move code (migration.md section 3.1), best first: the public address, then the direct
 * listener's own addresses. Never a loopback address, which on the target is the target itself (found 2026-11-13:
 * codes said http://127.0.0.1:7337, so after the address moved a target had no way back to its source for an undo).
 * Plain HTTP only on a private or Tailscale address (section 3.4).
 */
export function moveSourceUrls(
  publicUrl: string | null | undefined,
  bound: BoundListener | undefined,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const urls: string[] = [];
  if (publicUrl) urls.push(new URL(publicUrl).origin);
  if (bound) {
    const hosts =
      bound.host === "0.0.0.0" || bound.host === "::"
        ? Object.values(interfaces)
            .flatMap((list) => list ?? [])
            .filter((i) => !i.internal && (bound.host === "::" || i.family === "IPv4"))
            .filter((i) => !(i.family === "IPv6" && i.address.toLowerCase().startsWith("fe80:")))
            .map((i) => i.address)
        : [bound.host];
    for (const host of hosts) {
      if (LOOPBACK.test(host)) continue;
      if (!bound.secure && !isPrivateAddress(host)) continue;
      const h = host.includes(":") ? `[${host}]` : host;
      urls.push(`${bound.secure ? "https" : "http"}://${h}:${bound.port}`);
    }
  }
  return [...new Set(urls)];
}
