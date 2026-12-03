import type { SecureContext } from "node:tls";
import type { ServerConfig } from "@turnpanel/config";
import { type AcmeProviderOptions, createAcmeProvider } from "./acme.js";
import { type CaddyProviderOptions, createCaddyProvider } from "./caddy.js";
import { createCloudflareDns } from "./dns-cloudflare.js";
import { createFilesProvider, type FilesProviderOptions } from "./files.js";
import { createTailscaleProvider, type TailscaleProviderOptions } from "./tailscale.js";

export type TlsMode = "off" | "acme" | "tailscale" | "files";

export interface TlsStatus {
  mode: TlsMode;
  /** The name the served certificate covers. */
  domain?: string;
  notAfter?: Date;
  /** What went wrong last, in words that say what to do. Cleared by the next success. */
  lastError?: string;
  /** When the certificate will next be renewed or re-read. */
  renewsAt?: Date;
  /** What the person gives up in this mode, in plain words (reaching.md §2.4). */
  notes?: string[];
}

export interface TlsProvider {
  mode: TlsMode;
  /** False when a web server in front serves HTTPS (Caddy), so the direct listener stays plain HTTP. */
  direct?: false;
  /** Gives up what the provider set up elsewhere, when the HTTPS setting moves away from it (Caddy's site). */
  release?(): Promise<void>;
  /** Loads or obtains the certificate and starts renewal. Rejects when the configuration cannot work. */
  start(): Promise<void>;
  /** The certificate to serve, or undefined for plain HTTP or before the first certificate exists. */
  secureContext(): SecureContext | undefined;
  status(): TlsStatus;
  /** Called when a new certificate is ready; the listener should call `server.setSecureContext`. */
  onChange(cb: () => void): () => void;
  stop(): void;
}

export const PLAIN_HTTP_NOTES: readonly string[] = [
  "Traffic is not encrypted, so use this only on a network you trust.",
  "Passkeys are unavailable: browsers only allow them on HTTPS (or localhost).",
  "Sessions are shorter.",
  "Passwords cross the network unencrypted, so sign in from outside only over HTTPS.",
];

export function createOffProvider(): TlsProvider {
  return {
    mode: "off",
    start: async () => {},
    secureContext: () => undefined,
    status: () => ({ mode: "off", notes: [...PLAIN_HTTP_NOTES] }),
    onChange: () => () => {},
    stop: () => {},
  };
}

export interface TlsOptions {
  config: ServerConfig;
  /** The data folder; certificates live in `<dataDir>/node/tls/`. */
  dataDir: string;
  /** Called when renewal fails, so the server can raise a notification. */
  onFailure?: (error: Error, mode: TlsMode) => void;
  /** The proxy listener, which Caddy forwards to when it serves the domain (`caddy_admin`). */
  proxySocket?: string;
  /** Cloudflare API token for DNS-01 (a workspace secret the caller reads; this module never reads the environment). */
  cloudflareApiToken?: string;
  /** Test seams, passed to the provider for the chosen mode. */
  acme?: Partial<AcmeProviderOptions>;
  tailscale?: Partial<TailscaleProviderOptions>;
  files?: Partial<FilesProviderOptions>;
  caddy?: Partial<CaddyProviderOptions>;
}

/** Chooses the provider for `httpsMode` (reaching.md §2). */
export function createTlsProvider(opts: TlsOptions): TlsProvider {
  const v = opts.config.values;
  switch (v.httpsMode) {
    case "off":
      // With Caddy in front, port 80 still answers with TurnPanel while no domain is set.
      if (v.caddyAdmin && opts.proxySocket)
        return createCaddyProvider({
          config: opts.config,
          admin: v.caddyAdmin,
          proxySocket: opts.proxySocket,
          site: false,
          onFailure: opts.onFailure,
          ...opts.caddy,
        });
      return createOffProvider();
    case "files":
      return createFilesProvider({
        certFile: v.httpsCertFile,
        keyFile: v.httpsKeyFile,
        onFailure: opts.onFailure,
        ...opts.files,
      });
    case "tailscale":
      return createTailscaleProvider({
        config: opts.config,
        dataDir: opts.dataDir,
        onFailure: opts.onFailure,
        ...opts.tailscale,
      });
    default: // "acme"
      // With Caddy in front (the Linux installer sets it up), Caddy gets the certificate and serves the domain.
      if (v.caddyAdmin && opts.proxySocket)
        return createCaddyProvider({
          config: opts.config,
          admin: v.caddyAdmin,
          proxySocket: opts.proxySocket,
          onFailure: opts.onFailure,
          ...opts.caddy,
        });
      return createAcmeProvider({
        config: opts.config,
        dataDir: opts.dataDir,
        onFailure: opts.onFailure,
        dnsProvider: opts.cloudflareApiToken
          ? createCloudflareDns({ config: opts.config, apiToken: opts.cloudflareApiToken })
          : undefined,
        ...opts.acme,
      });
  }
}
