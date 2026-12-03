import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";
import { canonicalJson, sha256 } from "./hash.js";
import type { ExtensionManifest, ExtensionSignature } from "./schema.js";

/** A public key the signer's signatures are trusted under. Raw 32 byte base64, or an SPKI PEM. */
export interface TrustedKey {
  keyId: string;
  publicKey: string;
}

export type SignatureReason = "valid" | "unsigned" | "unknown_key" | "bad_signature";
export interface SignatureCheck {
  ok: boolean;
  reason: SignatureReason;
  /** Who signed. Present only when the signature is valid. */
  publisher: string | null;
}

/** The SPKI prefix of an Ed25519 key; a raw 32 byte key goes after it. */
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyObject(key: string): KeyObject {
  if (key.includes("BEGIN PUBLIC KEY")) return createPublicKey(key);
  const raw = Buffer.from(key, "base64");
  if (raw.length !== 32) throw new Error("An Ed25519 public key is 32 bytes (base64) or a PEM.");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

/** What is signed: the publisher's name and the digest of the manifest, which commits to every file's hash. */
export function manifestDigest(manifest: ExtensionManifest): string {
  return sha256(canonicalJson(manifest));
}

function message(publisher: string, digest: string): Buffer {
  return Buffer.from(`turnpanel-extension-v2\n${publisher}\n${digest}`, "utf8");
}

export function signManifest(
  manifest: ExtensionManifest,
  signer: { privateKey: KeyObject | string; keyId: string; publisher: string },
): ExtensionSignature {
  const key = typeof signer.privateKey === "string" ? createPrivateKey(signer.privateKey) : signer.privateKey;
  const signature = sign(null, message(signer.publisher, manifestDigest(manifest)), key).toString("base64");
  return { algorithm: "ed25519", keyId: signer.keyId, publisher: signer.publisher, signature };
}

export function verifyManifestSignature(
  manifest: ExtensionManifest,
  signature: ExtensionSignature | undefined,
  trusted: readonly TrustedKey[],
): SignatureCheck {
  if (!signature) return { ok: false, reason: "unsigned", publisher: null };
  const key = trusted.find((k) => k.keyId === signature.keyId);
  if (!key) return { ok: false, reason: "unknown_key", publisher: null };
  let valid = false;
  try {
    valid = verify(
      null,
      message(signature.publisher, manifestDigest(manifest)),
      publicKeyObject(key.publicKey),
      Buffer.from(signature.signature, "base64"),
    );
  } catch {
    valid = false;
  }
  return valid
    ? { ok: true, reason: "valid", publisher: signature.publisher }
    : { ok: false, reason: "bad_signature", publisher: null };
}
