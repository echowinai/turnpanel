import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import { crypto as acmeCrypto, Client, directory } from "acme-client";
import {
  backoffMs,
  CertificateHolder,
  coversDomain,
  loadCertificate,
  realSchedule,
  type Schedule,
} from "./certificate.js";
import type { DnsProvider } from "./dns-cloudflare.js";
import type { TlsMode, TlsProvider, TlsStatus } from "./tls.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CHALLENGE_PREFIX = "/.well-known/acme-challenge/";

/** The part of an ACME client this module uses; tests supply a fake so nothing touches the network. */
export interface AcmeClientLike {
  auto(opts: {
    csr: Buffer;
    email?: string;
    termsOfServiceAgreed: boolean;
    challengePriority: string[];
    challengeCreateFn: (
      authz: { identifier: { value: string } },
      challenge: { type: string; token: string },
      keyAuthorization: string,
    ) => Promise<unknown>;
    challengeRemoveFn: (
      authz: { identifier: { value: string } },
      challenge: { type: string; token: string },
      keyAuthorization: string,
    ) => Promise<unknown>;
  }): Promise<string>;
}

export interface AcmeProviderOptions {
  config: ServerConfig;
  dataDir: string;
  /** Use the CA's staging directory (certificates are not trusted by browsers). */
  staging?: boolean;
  /** When set, certificates are proven by DNS-01; otherwise by HTTP-01 through `challengeHandler`. */
  dnsProvider?: DnsProvider;
  createClient?: (args: { directoryUrl: string; accountKey: Buffer }) => AcmeClientLike;
  onFailure?: (error: Error, mode: TlsMode) => void;
  now?: () => Date;
  schedule?: Schedule;
  /** How long before expiry to renew. Default 30 days (reaching.md §2). */
  renewBeforeMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface AcmeProvider extends TlsProvider {
  mode: "acme";
  /**
   * The response body for GET `/.well-known/acme-challenge/<token>`, or undefined when the path is not a
   * pending challenge (answer 404). Mount it on port 80 or on the direct listener.
   */
  challengeHandler(path: string): string | undefined;
  /** Obtains a new certificate now instead of waiting for the timer. Resolves when done; failures are recorded. */
  renewNow(): Promise<void>;
}

/** The domain to certify is the host of the public URL. */
export function domainOf(config: ServerConfig): string {
  const url = config.values.publicUrl;
  if (!url) {
    throw new Error(
      "HTTPS mode acme needs a public URL on your own domain (public_url, for example https://turnpanel.example.org).",
    );
  }
  const host = new URL(url).hostname;
  if (host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":")) {
    throw new Error(
      `Let's Encrypt only issues certificates for domain names, but the public URL host is ${host}. Use a domain you own.`,
    );
  }
  return host;
}

export function createAcmeProvider(opts: AcmeProviderOptions): AcmeProvider {
  const holder = new CertificateHolder();
  const now = opts.now ?? (() => new Date());
  const schedule = opts.schedule ?? realSchedule;
  const renewBefore = opts.renewBeforeMs ?? 30 * DAY_MS;
  const retryBase = opts.retryBaseMs ?? 60_000;
  const retryMax = opts.retryMaxMs ?? 6 * 60 * 60_000;
  const tlsDir = join(opts.dataDir, "node", "tls");
  const pending = new Map<string, string>();

  let domain = "";
  let lastError: string | undefined;
  let renewsAt: Date | undefined;
  let failures = 0;
  let cancelTimer: (() => void) | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  function directoryUrl(): string {
    // Asked every time: air-gapped mode forbids this call whatever was configured earlier.
    const answer = endpoint("acme", opts.config);
    if (!("url" in answer)) {
      throw new Error(
        "Getting a certificate needs an outside call to Let's Encrypt, and this server is air-gapped. Use your own certificate (https_mode files) instead.",
      );
    }
    return opts.staging ? directory.letsencrypt.staging : answer.url;
  }

  async function writeSecret(path: string, data: string | Buffer): Promise<void> {
    await writeFile(path, data, { mode: 0o600 });
    // writeFile's mode applies only to new files; tighten files that already existed.
    await chmod(path, 0o600).catch(() => {});
  }

  async function accountKey(): Promise<Buffer> {
    const path = join(tlsDir, "acme-account.key");
    try {
      return await readFile(path);
    } catch {
      const key = await acmeCrypto.createPrivateEcdsaKey();
      await writeSecret(path, key);
      return key;
    }
  }

  const certPath = () => join(tlsDir, `${domain}.crt`);
  const keyPath = () => join(tlsDir, `${domain}.key`);

  async function loadStored(): Promise<boolean> {
    try {
      const [certPem, keyPem] = await Promise.all([
        readFile(certPath(), "utf8"),
        readFile(keyPath(), "utf8"),
      ]);
      if (!coversDomain(certPem, domain)) return false;
      holder.set(loadCertificate(certPem, keyPem, now()));
      return true;
    } catch {
      return false;
    }
  }

  function planRenewal(): void {
    cancelTimer?.();
    cancelTimer = undefined;
    if (stopped) return;
    const notAfter = holder.current?.notAfter;
    let at: number;
    if (failures > 0 || !notAfter) {
      at = now().getTime() + backoffMs(Math.max(1, failures), retryBase, retryMax);
    } else {
      at = notAfter.getTime() - renewBefore;
    }
    renewsAt = new Date(at);
    const delay = Math.max(0, at - now().getTime());
    cancelTimer = schedule(() => {
      // Long waits are done in steps; check whether the time has really come.
      if (now().getTime() < at) planRenewal();
      else void renew();
    }, delay);
  }

  async function obtain(): Promise<void> {
    const url = directoryUrl();
    await mkdir(tlsDir, { recursive: true });
    const client = (opts.createClient ?? defaultClient)({
      directoryUrl: url,
      accountKey: await accountKey(),
    });
    const [keyPem, csr] = await acmeCrypto.createCsr(
      { commonName: domain },
      await acmeCrypto.createPrivateEcdsaKey(),
    );
    const useDns = opts.dnsProvider !== undefined;
    const challengeType = useDns ? "dns-01" : "http-01";
    const txtName = (authz: { identifier: { value: string } }) => `_acme-challenge.${authz.identifier.value}`;
    const certPem = await client.auto({
      csr,
      email: opts.config.values.httpsAcmeEmail,
      termsOfServiceAgreed: true,
      challengePriority: [challengeType],
      async challengeCreateFn(authz, challenge, keyAuthorization) {
        if (challenge.type === "dns-01" && opts.dnsProvider) {
          await opts.dnsProvider.setTxt(txtName(authz), keyAuthorization);
        } else {
          pending.set(challenge.token, keyAuthorization);
        }
      },
      async challengeRemoveFn(authz, challenge, keyAuthorization) {
        if (challenge.type === "dns-01" && opts.dnsProvider) {
          await opts.dnsProvider.removeTxt(txtName(authz), keyAuthorization);
        } else {
          pending.delete(challenge.token);
        }
      },
    });
    // Validate before writing so a bad answer never replaces a working certificate.
    const loaded = loadCertificate(certPem, keyPem.toString(), now());
    await writeFile(certPath(), certPem);
    await writeSecret(keyPath(), keyPem);
    holder.set(loaded);
  }

  function renew(): Promise<void> {
    running ??= (async () => {
      try {
        await obtain();
        failures = 0;
        lastError = undefined;
      } catch (err) {
        failures += 1;
        const error = err as Error;
        lastError = `Couldn't get a certificate for ${domain}: ${error.message} Will try again automatically.`;
        opts.onFailure?.(new Error(lastError), "acme");
      } finally {
        running = undefined;
        planRenewal();
      }
    })();
    return running;
  }

  return {
    mode: "acme",
    async start() {
      domain = domainOf(opts.config);
      directoryUrl(); // Refuse early (air-gap) rather than after a timer.
      stopped = false;
      await loadStored();
      const due = !holder.current || holder.current.notAfter.getTime() - now().getTime() <= renewBefore;
      if (due) await renew();
      else planRenewal();
    },
    secureContext: () => holder.current?.context,
    status(): TlsStatus {
      const c = holder.current;
      return {
        mode: "acme",
        domain: c?.domain ?? (domain || undefined),
        notAfter: c?.notAfter,
        lastError,
        renewsAt,
      };
    },
    onChange: (cb) => holder.onChange(cb),
    stop() {
      stopped = true;
      cancelTimer?.();
      cancelTimer = undefined;
    },
    challengeHandler(path) {
      if (!path.startsWith(CHALLENGE_PREFIX)) return undefined;
      return pending.get(path.slice(CHALLENGE_PREFIX.length));
    },
    renewNow: renew,
  };
}

function defaultClient(args: { directoryUrl: string; accountKey: Buffer }): AcmeClientLike {
  return new Client(args);
}
