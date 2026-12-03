import { webcrypto } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import * as x509 from "@peculiar/x509";

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const DAY = 86_400_000;

const pem = (label: string, der: ArrayBuffer) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der)
    .toString("base64")
    .replace(/.{1,64}/g, "$&\n")}-----END ${label}-----\n`;

export const caDirectory = (dataDir: string, spaceId: string) => join(dataDir, "spaces", spaceId, "ca");

export interface Leaf {
  context: SecureContext;
  expiresAt: number;
}

/**
 * The certificate authority of one space (vm-networking.md §4). Its private key stays in the
 * space's folder on the host with mode 0600 and is never sent into the VM; only the certificate
 * is, so the VM trusts what this proxy mints for hosts that have a proxied secret.
 */
export class SpaceCa {
  private readonly leaves = new Map<string, Leaf>();

  private constructor(
    readonly certificatePem: string,
    private readonly caKey: webcrypto.CryptoKey,
    private readonly leafKeys: webcrypto.CryptoKeyPair,
    private readonly leafKeyPem: string,
    private readonly now: () => number,
  ) {}

  /** Loads the space's CA, creating it on first use. */
  static async open(dir: string, spaceId: string, now: () => number = Date.now): Promise<SpaceCa> {
    const certPath = join(dir, "ca.pem");
    const keyPath = join(dir, "ca.key");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(certPath) || !existsSync(keyPath)) {
      const keys = await webcrypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
      const cert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: randomSerial(),
        name: `CN=TurnPanel space ${spaceId}`,
        notBefore: new Date(now() - DAY),
        notAfter: new Date(now() + 3650 * DAY),
        signingAlgorithm: ALGORITHM,
        keys,
        extensions: [
          new x509.BasicConstraintsExtension(true, 0, true),
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
          await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
        ],
      });
      const key = pem("PRIVATE KEY", await webcrypto.subtle.exportKey("pkcs8", keys.privateKey));
      writeFileSync(keyPath, key, { mode: 0o600 });
      chmodSync(keyPath, 0o600); // the mode above is masked by umask on creation only
      writeFileSync(certPath, certPem(cert));
    }
    const certificatePem = readFileSync(certPath, "utf8");
    const caKey = await webcrypto.subtle.importKey(
      "pkcs8",
      pemToDer(readFileSync(keyPath, "utf8")),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    // One key pair signs every leaf: minting a certificate is then cheap, and the key lives only in memory.
    const leafKeys = await webcrypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
    const leafKeyPem = pem("PRIVATE KEY", await webcrypto.subtle.exportKey("pkcs8", leafKeys.privateKey));
    return new SpaceCa(certificatePem, caKey, leafKeys, leafKeyPem, now);
  }

  /** A TLS context presenting a certificate for `host`, signed by this CA and cached. */
  async leaf(host: string): Promise<SecureContext> {
    const cached = this.leaves.get(host);
    if (cached && cached.expiresAt - this.now() > DAY) return cached.context;
    const issuer = new x509.X509Certificate(this.certificatePem);
    const notAfter = this.now() + 7 * DAY;
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: randomSerial(),
      subject: `CN=${host.replace(/[,+="\\<>#;]/g, "")}`,
      issuer: issuer.subject,
      notBefore: new Date(this.now() - DAY),
      notAfter: new Date(notAfter),
      signingAlgorithm: ALGORITHM,
      signingKey: this.caKey,
      publicKey: this.leafKeys.publicKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        new x509.SubjectAlternativeNameExtension([{ type: isIP(host) ? "ip" : "dns", value: host }], false),
      ],
    });
    const context = createSecureContext({
      key: this.leafKeyPem,
      cert: `${certPem(cert)}${this.certificatePem}`,
    });
    this.leaves.set(host, { context, expiresAt: notAfter });
    return context;
  }
}

/** The library's PEM has CRLF line ends and no final newline, which OpenSSL refuses when certificates are joined. */
const certPem = (cert: x509.X509Certificate) => `${cert.toString("pem").replace(/\r/g, "").trim()}\n`;

function randomSerial(): string {
  const b = webcrypto.getRandomValues(new Uint8Array(16));
  b[0] = (b[0] as number) & 0x7f; // keep it positive
  return Buffer.from(b).toString("hex");
}

function pemToDer(text: string): ArrayBuffer {
  const b64 = text.replace(/-----[A-Z ]+-----|\s/g, "");
  const buf = Buffer.from(b64, "base64");
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}
