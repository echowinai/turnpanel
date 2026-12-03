import { type KeyObject, sign, verify } from "node:crypto";
import { canonicalize } from "./canonical-json.js";

export interface SealBody {
  segment: string;
  firstSeq: number;
  lastSeq: number;
  lastHash: string;
  count: number;
  from: string;
  to: string;
  /** Offset against the primary's clock. Clustering fills this in later; a single node is 0. */
  clockOffsetMs: number;
}

export type Seal = SealBody & { signature: string };

export function signSeal(body: SealBody, key: KeyObject): Seal {
  const signature = sign(null, Buffer.from(canonicalize(body)), key).toString("base64");
  return { ...body, signature };
}

export function sealBody(seal: Seal): SealBody {
  const { signature: _signature, ...body } = seal;
  return body;
}

export function sealSignatureValid(seal: Seal, publicKey: KeyObject): boolean {
  try {
    return verify(
      null,
      Buffer.from(canonicalize(sealBody(seal))),
      publicKey,
      Buffer.from(seal.signature, "base64"),
    );
  } catch {
    return false;
  }
}
