import { createPrivateKey, X509Certificate } from "node:crypto";
import { createSecureContext, type SecureContext } from "node:tls";

/** A certificate chain and key that have been checked and are ready to serve. */
export interface LoadedCertificate {
  context: SecureContext;
  notAfter: Date;
  /** The first name the certificate covers (subject alternative name, else common name). */
  domain: string | undefined;
  certPem: string;
  keyPem: string;
}

export class CertificateError extends Error {}

/**
 * Checks a PEM chain and key before they are served: the pair must match and the leaf must be in date.
 * A bad certificate is refused here so a listener never switches to one that browsers would reject.
 */
export function loadCertificate(certPem: string, keyPem: string, now: Date): LoadedCertificate {
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(certPem);
  } catch {
    throw new CertificateError(
      "The certificate file is not a readable PEM certificate. Check that it holds the full chain in PEM format.",
    );
  }
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(keyPem);
  } catch {
    throw new CertificateError(
      "The key file is not a readable unencrypted PEM private key. Remove the passphrase or export it again.",
    );
  }
  if (!leaf.checkPrivateKey(key)) {
    throw new CertificateError(
      "The private key does not belong to the certificate. Use the key that was created with this certificate.",
    );
  }
  const notAfter = new Date(leaf.validTo);
  if (notAfter.getTime() <= now.getTime()) {
    throw new CertificateError(
      `The certificate expired on ${notAfter.toISOString()}. Get a new one and replace the file.`,
    );
  }
  if (new Date(leaf.validFrom).getTime() > now.getTime()) {
    throw new CertificateError(
      `The certificate is not valid until ${new Date(leaf.validFrom).toISOString()}. Check the machine's clock.`,
    );
  }
  return {
    context: createSecureContext({ cert: certPem, key: keyPem }),
    notAfter,
    domain: namesOf(leaf)[0],
    certPem,
    keyPem,
  };
}

export function namesOf(cert: X509Certificate): string[] {
  const names = (cert.subjectAltName ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("DNS:"))
    .map((s) => s.slice(4));
  if (names.length) return names;
  const cn = /CN=([^\n,]+)/.exec(cert.subject)?.[1];
  return cn ? [cn] : [];
}

export function coversDomain(certPem: string, domain: string): boolean {
  try {
    return new X509Certificate(certPem).checkHost(domain) !== undefined;
  } catch {
    return false;
  }
}

/** Retry delay after the nth failure in a row: doubles from `base` up to `max`. */
export function backoffMs(failures: number, base: number, max: number): number {
  return Math.min(max, base * 2 ** Math.max(0, failures - 1));
}

/** Longest delay setTimeout accepts; longer waits are done in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type Schedule = (fn: () => void, ms: number) => () => void;

export const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, Math.min(ms, MAX_TIMER_MS));
  t.unref();
  return () => clearTimeout(t);
};

/** Holds the certificate being served and tells listeners when it changes. */
export class CertificateHolder {
  current: LoadedCertificate | undefined;
  private listeners = new Set<() => void>();

  set(cert: LoadedCertificate): void {
    this.current = cert;
    for (const cb of this.listeners) cb();
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}
