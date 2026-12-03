import type { ServerConfig } from "@turnpanel/config";
import type { Listening, ListenOptions } from "../http/listen.js";
import type { AcmeProvider } from "../reaching/acme.js";
import { createTlsProvider, type TlsMode, type TlsProvider, type TlsStatus } from "../reaching/tls.js";

/** The built-in ACME client, which answers challenges itself; Caddy's provider has mode "acme" too but doesn't. */
function isAcme(p: TlsProvider): p is AcmeProvider {
  return p.mode === "acme" && "challengeHandler" in p;
}

/**
 * Owns the HTTPS provider the direct listener serves with, and swaps it when an admin changes the HTTPS setting
 * (reaching.md section 2). A provider that can't work is refused before anything is switched.
 */
export class TlsController {
  provider: TlsProvider;
  private listening: Listening | undefined;

  constructor(
    private readonly o: {
      config: ServerConfig;
      dataDir: string;
      /** The proxy listener, for Caddy to forward to (reaching/caddy.ts). */
      proxySocket?: string;
      cloudflareApiToken?: () => string | undefined;
      onFailure(error: Error, mode: TlsMode): void;
    },
  ) {
    this.provider = this.build();
  }

  private build(): TlsProvider {
    const token = this.o.cloudflareApiToken?.();
    return createTlsProvider({
      config: this.o.config,
      dataDir: this.o.dataDir,
      onFailure: this.o.onFailure,
      ...(this.o.proxySocket ? { proxySocket: this.o.proxySocket } : {}),
      ...(token ? { cloudflareApiToken: token } : {}),
    });
  }

  private get acme(): AcmeProvider | undefined {
    return isAcme(this.provider) ? this.provider : undefined;
  }

  /** Files and Tailscale certificates must exist before the listener serves TLS; ACME needs the listener first. */
  async startBeforeListening(): Promise<void> {
    if (this.acme) return;
    // Caddy (direct: false) starts after TurnPanel at boot, so not answering yet is reported and retried, not fatal.
    if (this.provider.direct === false)
      await this.provider.start().catch((err: Error) => this.o.onFailure(err, this.provider.mode));
    else await this.provider.start();
  }

  /** ACME starts once the listener can answer its challenges. */
  startAfterListening(onError: (error: Error) => void): void {
    if (this.acme) void this.acme.start().catch(onError);
  }

  answerChallenge(path: string): string | undefined {
    return this.acme?.challengeHandler(path);
  }

  challenge(): ListenOptions["challenge"] | undefined {
    const acme = this.acme;
    if (!acme) return undefined;
    return {
      listen: this.o.config.values.httpsChallengeListen ?? "0.0.0.0:80",
      answer: (path) => acme.challengeHandler(path),
    };
  }

  attach(listening: Listening): void {
    this.listening = listening;
  }

  /** Builds the provider for the current settings and serves with it. Throws, leaving the old one in place, when it can't work. */
  async restart(): Promise<void> {
    const next = this.build();
    const nextAcme = isAcme(next) ? next : undefined;
    if (!nextAcme) {
      try {
        await next.start();
      } catch (err) {
        // Refused: it must not keep retrying in the background.
        next.stop();
        throw err;
      }
    }
    const old = this.provider;
    this.provider = next;
    await this.listening?.retls(next, this.challenge());
    old.stop();
    // Caddy stops serving the domain only when the setting moves away from it, never on a restart of TurnPanel;
    // when the next provider drives Caddy too it has loaded its own configuration already.
    if (!next.release) await old.release?.().catch((err: Error) => this.o.onFailure(err, old.mode));
    if (nextAcme) void nextAcme.start().catch((err: Error) => this.o.onFailure(err, "acme"));
  }

  status(): TlsStatus {
    return this.provider.status();
  }

  stop(): void {
    this.provider.stop();
  }
}
