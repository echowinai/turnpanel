import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { ApiError, type moveTools } from "@turnpanel/api";
import { WORDS } from "../backups/wordlist.js";

/**
 * The move's cryptography (migration.md section 3): the move code, what is derived from its secret, the check phrase,
 * the request signatures both ways, and sealing an `s3` bucket's keys to the target. Pure functions; nothing here
 * touches disk or the network.
 */

export const CODE_PREFIX = "tpmove1";
/** A code is good for 24 hours (section 3.1). */
export const CODE_TTL_MS = 24 * 60 * 60 * 1000;
/** Requests more than 5 minutes off are refused (section 3.2). */
export const SKEW_MS = 5 * 60 * 1000;
/** Nonces are remembered this long. */
export const NONCE_MS = 10 * 60 * 1000;

export interface CodePayload {
  v: 1;
  moveId: string;
  org: string;
  source: string[];
  /** The source's move public key, Ed25519, raw 32 bytes base64. */
  key: string;
  /** 32 random bytes, base64url. */
  secret: string;
  transports: moveTools.MoveTransport[];
  /** Expiry, Unix ms. */
  exp: number;
}

const b64u = (b: Buffer) => b.toString("base64url");

/** `tpmove1.<base64url(JSON)>.<base64url(HMAC-SHA256(secret, JSON))[:16]>` */
export function encodeCode(p: CodePayload): string {
  const json = JSON.stringify(p);
  const mac = createHmac("sha256", Buffer.from(p.secret, "base64url")).update(json).digest();
  return `${CODE_PREFIX}.${b64u(Buffer.from(json))}.${b64u(mac).slice(0, 16)}`;
}

const INCOMPLETE = "That code isn't complete. Copy it again.";

/** Parses a code and checks its MAC and expiry; refuses with the words the screens show. */
export function decodeCode(code: string, now = Date.now()): CodePayload {
  const parts = code.trim().split(".");
  if (parts.length !== 3 || parts[0] !== CODE_PREFIX) throw new ApiError("invalid_input", INCOMPLETE);
  let p: CodePayload;
  let json: string;
  try {
    json = Buffer.from(parts[1] as string, "base64url").toString("utf8");
    p = JSON.parse(json) as CodePayload;
  } catch {
    throw new ApiError("invalid_input", INCOMPLETE);
  }
  if (
    p?.v !== 1 ||
    typeof p.secret !== "string" ||
    typeof p.moveId !== "string" ||
    !Array.isArray(p.source)
  ) {
    throw new ApiError("invalid_input", INCOMPLETE);
  }
  const mac = b64u(createHmac("sha256", Buffer.from(p.secret, "base64url")).update(json).digest()).slice(
    0,
    16,
  );
  if (!safeEqual(mac, parts[2] as string)) throw new ApiError("invalid_input", INCOMPLETE);
  if (p.exp < now) {
    throw new ApiError("invalid_input", "That move code has expired. Make a new one on the other machine.", {
      reason: "wrong_state",
    });
  }
  return p;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** HKDF-SHA256 with the move id as salt (section 3.1). */
export function derive(secret: string, moveId: string, info: string, length = 32): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"), moveId, info, length));
}

export function authKey(secret: string, moveId: string): Buffer {
  return derive(secret, moveId, "turnpanel-move auth");
}

/** restic's password for the move's repository. */
export function movePassword(secret: string, moveId: string): string {
  return b64u(derive(secret, moveId, "turnpanel-move restic"));
}

/** Six words from the backup word list, 11 bits each, the same on both machines. */
export function checkPhrase(secret: string, moveId: string): string {
  const bytes = derive(secret, moveId, "turnpanel-move check", 9);
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  const words: string[] = [];
  for (let i = 0; i < 6; i++)
    words.push(WORDS[Number.parseInt(bits.slice(i * 11, i * 11 + 11), 2)] as string);
  return words.join(" ");
}

/** The check phrase as a person typed it: case, spaces and hyphens don't matter. */
export function samePhrase(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .split(/[\s,-]+/)
      .filter(Boolean)
      .join(" ");
  return safeEqual(norm(a), norm(b));
}

/** Kept on the source instead of the code: HMAC-SHA256(auth key, "code"), hex. */
export function codeHash(secret: string, moveId: string): string {
  return createHmac("sha256", authKey(secret, moveId)).update("code").digest("hex");
}

export const sha256Hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// -- request signatures (section 3.2) ----------------------------------------------------------------------------------

export interface SignedRequest {
  method: string;
  /** The path with its query, as the server sees it. */
  path: string;
  body: Buffer | string;
}

function requestMac(key: Buffer, r: SignedRequest, ts: string, nonce: string): string {
  return createHmac("sha256", key)
    .update(`${r.method.toUpperCase()}\n${r.path}\n${ts}\n${nonce}\n${sha256Hex(r.body)}`)
    .digest("hex");
}

/** `Authorization: TurnPanelMove <moveId>:<timestamp>:<nonce>:<hmac>` */
export function authHeader(key: Buffer, moveId: string, r: SignedRequest, now = Date.now()): string {
  const ts = String(Math.floor(now / 1000));
  const nonce = b64u(randomBytes(16));
  return `TurnPanelMove ${moveId}:${ts}:${nonce}:${requestMac(key, r, ts, nonce)}`;
}

export interface ParsedAuth {
  moveId: string;
  ts: number;
  nonce: string;
  mac: string;
}

export function parseAuthHeader(header: string | undefined): ParsedAuth | undefined {
  const m = /^TurnPanelMove ([A-Za-z0-9_]+):(\d+):([A-Za-z0-9_-]{8,64}):([0-9a-f]{64})$/.exec(header ?? "");
  if (!m) return undefined;
  return { moveId: m[1] as string, ts: Number(m[2]) * 1000, nonce: m[3] as string, mac: m[4] as string };
}

/** Whether the header's MAC is right for this request and its time is within the skew. Nonces are the caller's. */
export function checkAuth(key: Buffer, a: ParsedAuth, r: SignedRequest, now = Date.now()): boolean {
  if (Math.abs(now - a.ts) > SKEW_MS) return false;
  return safeEqual(requestMac(key, r, String(a.ts / 1000), a.nonce), a.mac);
}

// -- Ed25519 and X25519 --------------------------------------------------------------------------------------------------

export interface KeyPair {
  /** Raw 32-byte public key, base64. */
  publicKey: string;
  /** PKCS#8 DER, base64. */
  privateKey: string;
}

function pair(type: "ed25519" | "x25519"): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync(type as "ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return {
    publicKey: Buffer.from(jwk.x, "base64url").toString("base64"),
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

export const ed25519Pair = () => pair("ed25519");
export const x25519Pair = () => pair("x25519");

function publicKeyOf(raw: string, crv: "Ed25519" | "X25519"): KeyObject {
  return createPublicKey({
    key: { kty: "OKP", crv, x: Buffer.from(raw, "base64").toString("base64url") },
    format: "jwk",
  });
}

const privateKeyOf = (der: string) =>
  createPrivateKey({ key: Buffer.from(der, "base64"), format: "der", type: "pkcs8" });

export function signEd25519(privateKey: string, data: Buffer | string): string {
  return sign(null, Buffer.from(data), privateKeyOf(privateKey)).toString("base64");
}

export function verifyEd25519(
  publicKey: string,
  data: Buffer | string,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  try {
    return verify(
      null,
      Buffer.from(data),
      publicKeyOf(publicKey, "Ed25519"),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** First 16 hex characters of SHA-256 of the raw public key. */
export const fingerprint = (publicKey: string) => sha256Hex(Buffer.from(publicKey, "base64")).slice(0, 16);

/** Seals `plaintext` to an X25519 public key: ephemeral key, HKDF, AES-256-GCM. base64(epk | iv | tag | ct). */
export function seal(recipient: string, plaintext: string): string {
  const eph = x25519Pair();
  const shared = diffieHellman({
    privateKey: privateKeyOf(eph.privateKey),
    publicKey: publicKeyOf(recipient, "X25519"),
  });
  const key = Buffer.from(
    hkdfSync("sha256", shared, Buffer.from(eph.publicKey, "base64"), "turnpanel-move seal", 32),
  );
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return Buffer.concat([Buffer.from(eph.publicKey, "base64"), iv, c.getAuthTag(), ct]).toString("base64");
}

export function open(privateKey: string, sealed: string): string {
  const all = Buffer.from(sealed, "base64");
  const epk = all.subarray(0, 32);
  const iv = all.subarray(32, 44);
  const tag = all.subarray(44, 60);
  const ct = all.subarray(60);
  const shared = diffieHellman({
    privateKey: privateKeyOf(privateKey),
    publicKey: publicKeyOf(epk.toString("base64"), "X25519"),
  });
  const key = Buffer.from(hkdfSync("sha256", shared, epk, "turnpanel-move seal", 32));
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

export const newSecret = () => b64u(randomBytes(32));
