import { request } from "node:http";
import { connect, type PeerCertificate } from "node:tls";
import type { ServerConfig } from "@turnpanel/config";
import { domainOf } from "./acme.js";
import { PLAIN_HTTP_NOTES, type TlsMode, type TlsProvider, type TlsStatus } from "./tls.js";

/**
 * HTTPS on your own domain with Caddy in front (reaching.md section 2, decided 2026-10-30): the Linux installer runs
 * Caddy on ports 80 and 443 as its own service, and this hands it the domain through Caddy's admin socket. Caddy
 * gets and renews the certificate and forwards to TurnPanel's proxy listener, so everything through it is "from
 * outside" (section 1) and port 7337 stays plain HTTP: a certificate that never arrives can't lock anyone out of it.
 */

export interface CaddyProviderOptions {
  config: ServerConfig;
  /** Caddy's admin socket (`caddy_admin`). */
  admin: string;
  /** The proxy listener's Unix socket, which Caddy forwards to. */
  proxySocket: string;
  onFailure?: (error: Error, mode: TlsMode) => void;
  /** Test seams: the ports Caddy serves, its certificate issuer, and how often the certificate is checked. */
  httpPort?: number;
  httpsPort?: number;
  issuer?: Record<string, unknown>;
  checkEveryMs?: number;
  /**
   * False when HTTPS isn't on your own domain: Caddy then only answers on port 80 with TurnPanel (the provider's
   * mode is "off"), so the server is reachable without its own port while no domain is set.
   */
  site?: boolean;
  now?: () => number;
}

export interface CaddyProvider extends TlsProvider {
  /** Asks Caddy now whether it serves a certificate for the domain, and gives it the site again if it lost it. */
  check(): Promise<void>;
}

const SERVER = "turnpanel";

/** One request to Caddy's admin API over its socket. Resolves with the status and body. */
function admin(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      // Caddy's admin API refuses a request whose Host it doesn't expect; over a socket that is empty.
      { socketPath, path, method, headers: { "content-type": "application/json", host: "" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.setTimeout(15_000, () => req.destroy(new Error("Caddy took too long to answer")));
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/**
 * Caddy's whole configuration. Its admin socket is part of it, so loading it never moves the socket. Port 80 always
 * answers with TurnPanel, for whatever address the server is reached at (the setup link the installer prints uses
 * it, so no other port has to be open). With a domain, port 443 serves it with a certificate Caddy gets, and the
 * domain on port 80 is sent there; any other name on port 80 still reaches TurnPanel.
 */
export function caddyConfig(o: {
  admin: string;
  domain?: string;
  proxySocket: string;
  email?: string;
  httpPort?: number;
  httpsPort?: number;
  issuer?: Record<string, unknown>;
}): Record<string, unknown> {
  // Caddy sets X-Forwarded-For, -Proto and -Host, which the proxy listener reads (reaching.md §1).
  const toTurnPanel = { handler: "reverse_proxy", upstreams: [{ dial: `unix/${o.proxySocket}` }] };
  const httpPort = o.httpPort ?? 80;
  const httpsPort = o.httpsPort ?? 443;
  const plain = {
    listen: [`:${httpPort}`],
    // TurnPanel's own redirect below, so Caddy adds none of its own to this server.
    automatic_https: { disable_redirects: true },
    routes: [
      ...(o.domain
        ? [
            {
              match: [{ host: [o.domain] }],
              handle: [
                {
                  handler: "static_response",
                  status_code: 308,
                  headers: {
                    Location: [
                      `https://{http.request.host}${httpsPort === 443 ? "" : `:${httpsPort}`}{http.request.uri}`,
                    ],
                  },
                },
              ],
              terminal: true,
            },
          ]
        : []),
      { handle: [toTurnPanel] },
    ],
  };
  const servers: Record<string, unknown> = { [`${SERVER}-http`]: plain };
  if (!o.domain) {
    return {
      admin: { listen: `unix/${o.admin}|0660` },
      apps: { http: { http_port: httpPort, https_port: httpsPort, servers } },
    };
  }
  const issuer = o.issuer ?? { module: "acme", ...(o.email ? { email: o.email } : {}) };
  servers[SERVER] = {
    listen: [`:${httpsPort}`],
    routes: [{ match: [{ host: [o.domain] }], handle: [toTurnPanel], terminal: true }],
  };
  return {
    admin: { listen: `unix/${o.admin}|0660` },
    apps: {
      http: { http_port: httpPort, https_port: httpsPort, servers },
      tls: { automation: { policies: [{ subjects: [o.domain], issuers: [issuer] }] } },
      // Caddy's own CA (tests) never puts itself in the machine's trust store.
      ...(issuer.module === "internal"
        ? { pki: { certificate_authorities: { local: { install_trust: false } } } }
        : {}),
    },
  };
}

/** How long a new domain's certificate may take before its absence counts as a problem: Let's Encrypt is quick. */
const CERTIFICATE_GRACE_MS = 3 * 60_000;

const unreachable = (path: string, why: string) =>
  new Error(
    `TurnPanel's web server (Caddy) isn't answering on ${path}: ${why}. Check it with: systemctl status turnpanel-web`,
  );

export function createCaddyProvider(opts: CaddyProviderOptions): CaddyProvider {
  let domain = "";
  let notAfter: Date | undefined;
  let lastError: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let loadedAt = 0;
  let loaded = false;
  const withSite = opts.site !== false;
  const now = opts.now ?? Date.now;
  // False once stopped: a check still running must not give Caddy the site again after it was handed back.
  let active = false;

  const load = async (config: Record<string, unknown>): Promise<void> => {
    let res: { status: number; text: string };
    try {
      res = await admin(opts.admin, "POST", "/load", config);
    } catch (err) {
      throw unreachable(opts.admin, (err as Error).message);
    }
    if (res.status !== 200)
      throw new Error(
        `Caddy refused the site for ${domain || "this organization"}: ${res.text.trim() || res.status}`,
      );
    loaded = true;
  };

  const site = () =>
    caddyConfig({
      admin: opts.admin,
      ...(domain ? { domain } : {}),
      proxySocket: opts.proxySocket,
      ...(opts.config.values.httpsAcmeEmail ? { email: opts.config.values.httpsAcmeEmail } : {}),
      ...(opts.httpPort ? { httpPort: opts.httpPort } : {}),
      ...(opts.httpsPort ? { httpsPort: opts.httpsPort } : {}),
      ...(opts.issuer ? { issuer: opts.issuer } : {}),
    });

  /** The certificate Caddy serves for the domain, or undefined while it has none. */
  const served = (): Promise<PeerCertificate | undefined> =>
    new Promise((resolve) => {
      const socket = connect({
        host: "127.0.0.1",
        port: opts.httpsPort ?? 443,
        servername: domain,
        rejectUnauthorized: false,
      });
      const done = (cert: PeerCertificate | undefined) => {
        socket.destroy();
        resolve(cert);
      };
      socket.setTimeout(10_000, () => done(undefined));
      socket.once("secureConnect", () => {
        const cert = socket.getPeerCertificate();
        done(cert && Object.keys(cert).length > 0 ? cert : undefined);
      });
      socket.once("error", () => done(undefined));
    });

  const check = async (): Promise<void> => {
    if (!active) return;
    try {
      // A Caddy that restarted without its saved configuration gets the site again.
      const has = await admin(
        opts.admin,
        "GET",
        `/config/apps/http/servers/${domain ? SERVER : `${SERVER}-http`}`,
      );
      if (!active) return;
      if (has.status !== 200 || has.text.trim() === "null") await load(site());
      if (!domain) return;
      const cert = await served();
      if (cert) {
        notAfter = new Date(cert.valid_to);
        lastError = undefined;
      } else if (now() - loadedAt < CERTIFICATE_GRACE_MS) {
        // Getting one takes a moment; until then that's progress, not a problem (status notes say so).
        notAfter = undefined;
        lastError = undefined;
      } else {
        notAfter = undefined;
        lastError = `Caddy hasn't got a certificate for ${domain} yet. ${domain} must point at this server, and ports 80 and 443 must be open to the internet. It keeps trying by itself.`;
      }
    } catch (err) {
      const e = err as Error;
      lastError = e.message.startsWith("TurnPanel's web server")
        ? e.message
        : unreachable(opts.admin, e.message).message;
      opts.onFailure?.(new Error(lastError), "acme");
    }
  };

  const mode: TlsMode = withSite ? "acme" : "off";
  return {
    mode,
    direct: false,
    async start() {
      if (withSite) domain = domainOf(opts.config);
      // Checks start first, so a Caddy that isn't up yet (it starts after TurnPanel at boot) gets the site as soon
      // as it answers. start() still rejects then: a change made in settings is refused before anything switches
      // (reaching.md §2), and the controller stops a provider it refused.
      active = true;
      loadedAt = now();
      // Every 5 seconds until Caddy has taken the site once (it may still be starting), then every minute.
      const every = opts.checkEveryMs ?? 60_000;
      const schedule = (ms: number) => {
        timer = setTimeout(async () => {
          await check();
          if (active) schedule(loaded ? every : Math.min(5_000, every));
        }, ms);
        timer.unref();
      };
      schedule(Math.min(5_000, every));
      await load(site());
      loadedAt = now();
      void check();
    },
    check,
    secureContext: () => undefined,
    status(): TlsStatus {
      if (!withSite) return { mode, notes: [...PLAIN_HTTP_NOTES], ...(lastError ? { lastError } : {}) };
      const waiting = !notAfter && !lastError;
      return {
        mode,
        ...(domain ? { domain } : {}),
        ...(notAfter ? { notAfter } : {}),
        ...(lastError ? { lastError } : {}),
        notes: [
          waiting
            ? `Getting a certificate for ${domain}. This usually takes under a minute once ${domain} points at this server.`
            : "Caddy serves this domain on ports 80 and 443, and gets and renews its certificate.",
        ],
      };
    },
    onChange: () => () => {},
    stop() {
      active = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    async release() {
      active = false;
      // Leaves Caddy answering on port 80 only, with no domain.
      await load(
        caddyConfig({
          admin: opts.admin,
          proxySocket: opts.proxySocket,
          ...(opts.httpPort ? { httpPort: opts.httpPort } : {}),
          ...(opts.httpsPort ? { httpsPort: opts.httpsPort } : {}),
        }),
      );
    },
  };
}
