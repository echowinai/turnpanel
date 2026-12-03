import { networkInterfaces } from "node:os";
import type { settingsTools } from "@turnpanel/api";

/**
 * The public address (reaching.md §3.1): where people reach this workspace. The one place that decides it; every
 * link, callback and copied address the system hands out asks here. The selected address wins while it is
 * available. The default is a configured domain, then an address on the tunnel, then the local address.
 */

type AddressOption = settingsTools.ReachingAddress["options"][number];

type Interfaces = NodeJS.Dict<{ address: string; family: string; internal: boolean }[]>;

export interface PublicAddressDeps {
  /** `public_url`, read each time because the HTTPS settings can change it while running. */
  domain(): string | undefined | null;
  /** The tunnel's status, read lazily (the tunnel is built after some of its callers). */
  tunnel(): { enabled: boolean; address: string | null } | undefined;
  tunnelDomains?(): string[];
  preferred?(): string | undefined;
  /** The direct listener as `host:port`; once bound, the address it really got. */
  listen(): string;
  scheme(): "http" | "https";
  /** True when a web server in front (Caddy) answers on port 80: the local address then needs no port. */
  front?(): boolean;
  /**
   * False when there is no direct listener (`direct_listener = false`, reaching.md section 1): the machine's own
   * address then answers nothing, so it is never handed out, and the local address is loopback.
   */
  direct?(): boolean;
  interfaces?(): Interfaces;
}

const stripSlash = (url: string) => url.replace(/\/+$/, "");

/** This machine's first local-network IPv4 address, or loopback when it has none. */
function lanAddress(interfaces: Interfaces): string {
  for (const list of Object.values(interfaces))
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  return "127.0.0.1";
}

export class PublicAddress {
  constructor(private readonly d: PublicAddressDeps) {}

  private options(): AddressOption[] {
    const options = new Map<string, AddressOption>();
    const add = (url: string, source: AddressOption["source"]) => {
      if (!options.has(url)) options.set(url, { url, source });
    };
    const domain = this.d.domain();
    if (domain) add(stripSlash(domain), "domain");
    const tunnel = this.d.tunnel();
    if (tunnel?.enabled) {
      for (const hostname of this.d.tunnelDomains?.() ?? []) add(`https://${hostname}`, "tunnel");
      if (tunnel.address) add(`https://${tunnel.address}`, "tunnel");
    }
    return [...options.values()];
  }

  current(): settingsTools.ReachingAddress {
    const options = this.options();
    const preferred = this.d.preferred?.();
    const current = options.find((option) => option.url === preferred) ??
      options[0] ?? { url: this.local(), source: "local" };
    return { ...current, options: options.length ? options : [current] };
  }

  /** For callers that only need the address. */
  url(): string {
    return this.current().url;
  }

  private local(): string {
    const listen = this.d.listen();
    const i = listen.lastIndexOf(":");
    const host = listen.slice(0, i).replace(/^\[|\]$/g, "");
    const port = listen.slice(i + 1);
    const every = host === "0.0.0.0" || host === "::" || host === "";
    if (this.d.direct?.() === false) return `${this.d.scheme()}://127.0.0.1:${port}`;
    const shown = every ? lanAddress((this.d.interfaces ?? networkInterfaces)()) : host;
    const name = shown.includes(":") ? `[${shown}]` : shown;
    // Port 80 through Caddy, so a firewall that only lets the web in still lets the setup link through.
    if (this.d.front?.() && every) return `http://${name}`;
    return `${this.d.scheme()}://${name}:${port}`;
  }
}
