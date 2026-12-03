import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ApiError } from "@turnpanel/api";

/**
 * A key, or a function that returns the current one. Stores take the function form so a rotated node key
 * (secrets/rotation.ts) is picked up without restarting them.
 */
export type NodeKey = Buffer | (() => Buffer);

export function keyOf(key: NodeKey): Buffer {
  return typeof key === "function" ? key() : key;
}

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface Sealed {
  /** The encrypted bytes followed by the 16-byte GCM tag. */
  ciphertext: Buffer;
  nonce: Buffer;
}

function checkKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) {
    throw new ApiError(
      "internal",
      `An encryption key must be ${KEY_BYTES} bytes, but this one is ${key.length}.`,
    );
  }
}

/**
 * Encrypts with AES-256-GCM and a fresh random nonce. The `aad` (for example
 * `secret:<id>`) is authenticated but not stored, so a ciphertext copied into
 * another row fails to open.
 */
export function seal(plaintext: string, key: Buffer, aad: string): Sealed {
  checkKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext: Buffer.concat([body, cipher.getAuthTag()]), nonce };
}

/** Reverses `seal`. Fails with one message whatever the cause, so it doesn't help an attacker tell wrong key from wrong row. */
export function open(ciphertext: Buffer, nonce: Buffer, key: Buffer, aad: string): string {
  checkKey(key);
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) {
    throw new ApiError("internal", "The stored value is malformed (wrong nonce or ciphertext length).");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES));
    const body = ciphertext.subarray(0, ciphertext.length - TAG_BYTES);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    throw new ApiError(
      "internal",
      "Could not decrypt the stored value: the key is wrong, the data was changed, or it belongs to another row.",
    );
  }
}
