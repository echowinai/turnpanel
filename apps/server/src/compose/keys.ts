import { hkdfSync } from "node:crypto";

/** Derives a purpose-bound key from the node secret key, so one secret never serves two jobs. */
export function derive(secretKey: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secretKey, Buffer.alloc(0), `turnpanel:${purpose}`, 32));
}
