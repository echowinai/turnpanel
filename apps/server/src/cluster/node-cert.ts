import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as x509 from "@peculiar/x509";
import type { NodeIdentity } from "../nodes/node-identity.js";

/**
 * The node's TLS certificate, derived from its Ed25519 key (cluster.md section 1). It is self-signed
 * and carries nothing a peer trusts: peers pin the node's public key from the directory, so the
 * certificate only has to be a valid wrapper for that key. Dates and serial are fixed so the same key
 * always produces the same certificate.
 */
export interface NodeCertificate {
  /** PEM of the certificate, also written to `<data>/node/node.crt`. */
  certPem: string;
  /** PEM of the private key, for the TLS server and client. */
  keyPem: string;
}

const NOT_BEFORE = new Date("2024-01-01T00:00:00Z");
const NOT_AFTER = new Date("2124-01-01T00:00:00Z");

export async function loadOrCreateNodeCertificate(
  dataDir: string,
  node: NodeIdentity,
): Promise<NodeCertificate> {
  const path = join(dataDir, "node", "node.crt");
  const keyPem = node.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  if (existsSync(path)) {
    const certPem = readFileSync(path, "utf8");
    // A certificate for another key (the key file was replaced) is regenerated rather than trusted.
    if (publicKeyOfCertificate(certPem) === node.publicKeyText) return { certPem, keyPem };
  }
  const certPem = await createNodeCertificate(node);
  writeFileSync(path, certPem, { mode: 0o644 });
  chmodSync(path, 0o644);
  return { certPem, keyPem };
}

export async function createNodeCertificate(node: NodeIdentity): Promise<string> {
  const subtle = globalThis.crypto.subtle;
  const privateKey = await subtle.importKey(
    "pkcs8",
    node.privateKey.export({ type: "pkcs8", format: "der" }),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const publicKey = await subtle.importKey(
    "spki",
    node.publicKey.export({ type: "spki", format: "der" }),
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  const serial = createHash("sha256").update(node.publicKeyText).digest("hex").slice(0, 32);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial,
    name: `CN=${node.id}`,
    notBefore: NOT_BEFORE,
    notAfter: NOT_AFTER,
    signingAlgorithm: { name: "Ed25519" },
    keys: { privateKey, publicKey },
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension(
        [x509.ExtendedKeyUsage.serverAuth, x509.ExtendedKeyUsage.clientAuth],
        false,
      ),
    ],
  });
  return cert.toString("pem");
}

/** The public key of a PEM or DER certificate, as base64 SPKI, which is how the nodes table stores keys. */
export function publicKeyOfCertificate(cert: string | Buffer): string {
  return new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }).toString("base64");
}

/** A short, stable name for a key: what discovery announces and what pairing screens may show. */
export function keyFingerprint(publicKeyText: string): string {
  return createHash("sha256").update(publicKeyText).digest("hex");
}
