import { isIP } from "node:net";

/**
 * Where a passkey can live (identity.md section 3). A passkey belongs to the site it was made on, so the relying party
 * is the host the browser is on, and only a host that can hold one is accepted: the workspace's own HTTPS addresses
 * (its domain, the tunnel's address) and `localhost` or `*.localhost` for development. An IP address never can, and
 * a Host header that isn't one of those is not believed.
 */
export interface PasskeyHosts {
  /** Whether a passkey request on this host name (no port) may go ahead. */
  allows(hostname: string): boolean;
  /** The words for a refused request, naming an address that works when there is one. */
  refusal(): string;
}

export const isLocalhostName = (hostname: string): boolean =>
  hostname === "localhost" || hostname.endsWith(".localhost");

/** `own` lists the addresses people reach the workspace at (the configured domain, the tunnel's address). */
export function passkeyHosts(own: () => { origins: string[]; example: string }): PasskeyHosts {
  const names = (): Set<string> => {
    const out = new Set<string>();
    for (const o of own().origins) {
      try {
        const u = new URL(o);
        if (u.protocol === "https:" && !isIP(u.hostname.replace(/^\[|\]$/g, ""))) out.add(u.hostname);
      } catch {
        // Not an address; nothing to allow.
      }
    }
    return out;
  };
  return {
    allows: (hostname) => isLocalhostName(hostname.toLowerCase()) || names().has(hostname.toLowerCase()),
    refusal: () => {
      const { example } = own();
      // With no domain or tunnel yet the public address is an IP address or plain HTTP, which can't hold a passkey.
      const usable = (() => {
        try {
          const u = new URL(example);
          return u.protocol === "https:" && !isIP(u.hostname.replace(/^\[|\]$/g, ""));
        } catch {
          return false;
        }
      })();
      return usable
        ? `Passkeys work on this organization's own address, such as ${example}.`
        : "Passkeys work on this organization's own address, which needs a domain name or the tunnel's address over HTTPS. An IP address can't have one.";
    },
  };
}
