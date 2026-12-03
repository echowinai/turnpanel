import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { ApiError } from "@turnpanel/api";

/**
 * Downloads a binary that TurnPanel signs (the add-on, the base image). The manifest names the file's SHA-256
 * and carries an Ed25519 signature over its version and that hash, so a download is accepted only when the
 * manifest is signed by a trusted key AND the bytes match the hash. Nothing is kept otherwise.
 */

export interface SignedAsset {
  name: string;
  version: string;
  url: string;
  sha256: string;
  size?: number | undefined;
  keyId: string;
  /** Base64. */
  signature: string;
  /**
   * The same file compressed, to download instead (base-image.md section 5). Not signed and needn't be: what it
   * unpacks to must still match the signed `sha256`, and unpacking stops past the signed `size`.
   */
  compressed?: { url: string; format: "zstd"; size?: number | undefined } | undefined;
  /**
   * A base image's release metadata (base-image.md section 6.1): a security flag and a short "what's new". Not
   * signed either: it only decides how long the prompt to update can be put off and what it says, as plain text.
   */
  release?: AssetRelease | undefined;
}

export interface AssetRelease {
  security: boolean;
  notes: string | null;
  notesUrl: string | null;
}

/** The longest "what's new" kept; the prompt shows a line or two. */
const NOTES_MAX = 280;

function parseRelease(json: unknown): AssetRelease | undefined {
  if (!json || typeof json !== "object") return undefined;
  const r = json as { security?: unknown; notes?: unknown; notesUrl?: unknown };
  const notes = typeof r.notes === "string" ? r.notes.trim().slice(0, NOTES_MAX) : "";
  // Only a web page is linked to, never a script or a local address.
  const notesUrl =
    typeof r.notesUrl === "string" && /^https:\/\/[^\s]+$/.test(r.notesUrl) ? r.notesUrl : null;
  return { security: r.security === true, notes: notes || null, notesUrl };
}

export interface TrustedKey {
  keyId: string;
  /** Raw 32 byte base64, or an SPKI PEM. */
  publicKey: string;
}

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyObject(key: string): KeyObject {
  if (key.includes("BEGIN PUBLIC KEY")) return createPublicKey(key);
  const raw = Buffer.from(key, "base64");
  if (raw.length !== 32) throw new Error("An Ed25519 public key is 32 bytes (base64) or a PEM.");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

/** What a signature covers. Base images sign their name too; the add-on signs `<version>:<sha256>` (addon.md §2). */
export type SignedMessage = (a: Pick<SignedAsset, "name" | "version" | "sha256">) => Buffer;

const assetMessage: SignedMessage = (a) =>
  Buffer.from(`turnpanel-asset-v1\n${a.name}\n${a.version}\n${a.sha256}`, "utf8");

/** The add-on manifest's signed message (addon.md §2). */
export const addonMessage: SignedMessage = (a) => Buffer.from(`${a.version}:${a.sha256}`, "utf8");

/** For release scripts and tests: signs an asset description. */
export function signAsset(
  asset: Omit<SignedAsset, "signature" | "keyId">,
  signer: { keyId: string; privateKey: KeyObject | string },
  message: SignedMessage = assetMessage,
): SignedAsset {
  const key = typeof signer.privateKey === "string" ? createPrivateKey(signer.privateKey) : signer.privateKey;
  return { ...asset, keyId: signer.keyId, signature: sign(null, message(asset), key).toString("base64") };
}

export function verifyAsset(
  asset: SignedAsset,
  trusted: readonly TrustedKey[],
  message: SignedMessage = assetMessage,
): void {
  if (trusted.length === 0)
    throw new ApiError(
      "unavailable",
      "This build of TurnPanel has no signing key for this download, so it won't fetch it. Official builds include the key.",
    );
  const key = trusted.find((k) => k.keyId === asset.keyId);
  let ok = false;
  try {
    ok =
      key !== undefined &&
      verify(null, message(asset), publicKeyObject(key.publicKey), Buffer.from(asset.signature, "base64"));
  } catch {
    ok = false;
  }
  if (!ok)
    throw new ApiError(
      "unavailable",
      `The signature on ${asset.name} ${asset.version} doesn't check out, so it was not downloaded. Try again later, or report this if it keeps happening.`,
    );
}

export function parseSignedAsset(json: unknown): SignedAsset {
  const o = json as Partial<SignedAsset> | null;
  if (
    !o ||
    typeof o.name !== "string" ||
    typeof o.version !== "string" ||
    typeof o.url !== "string" ||
    typeof o.sha256 !== "string" ||
    typeof o.keyId !== "string" ||
    typeof o.signature !== "string"
  )
    throw new ApiError("unavailable", "The download's manifest isn't in the expected form.");
  const c = o.compressed as { url?: unknown; format?: unknown; size?: unknown } | undefined;
  const release = parseRelease(o.release);
  return {
    name: o.name,
    version: o.version,
    url: o.url,
    sha256: o.sha256.toLowerCase(),
    size: typeof o.size === "number" ? o.size : undefined,
    keyId: o.keyId,
    signature: o.signature,
    // A compressed copy in a form this server can't unpack is left out, and the plain file is downloaded.
    ...(c && typeof c.url === "string" && c.format === "zstd"
      ? {
          compressed: {
            url: c.url,
            format: "zstd" as const,
            size: typeof c.size === "number" ? c.size : undefined,
          },
        }
      : {}),
    ...(release ? { release } : {}),
  };
}

export async function fetchManifest(url: string, doFetch: typeof fetch): Promise<SignedAsset> {
  const res = await doFetch(url);
  if (!res.ok)
    throw new ApiError(
      "unavailable",
      `The download server answered ${res.status} for ${url}. Try again later.`,
    );
  return parseSignedAsset(await res.json());
}

export interface DownloadOptions {
  asset: SignedAsset;
  trusted: readonly TrustedKey[];
  fetch: typeof fetch;
  dest: string;
  mode?: number;
  onProgress?(received: number, total: number | null): void;
  onVerifying?(): void;
  /** What the signature covers; the base image's form by default. */
  message?: SignedMessage;
}

/**
 * Verifies the signature, downloads what is published (the compressed copy when there is one) to
 * `<dest>.download`, unpacks it to `<dest>.part` while hashing what it writes, checks the hash, then moves the file
 * into place. A download cut short (the network dropped, the computer slept) keeps what arrived, and the next call
 * asks for the rest with a `Range` request; a server that answers with the whole file starts it again. Progress
 * counts the bytes downloaded, against the size of what is downloaded.
 */
export async function downloadSigned(o: DownloadOptions): Promise<void> {
  verifyAsset(o.asset, o.trusted, o.message);
  const packed = o.asset.compressed;
  const raw = `${o.dest}.download`;
  const note = `${raw}.json`;
  // What a kept partial download is of: resuming another file's bytes would only fail the hash.
  const kept = async (url: string): Promise<number> => {
    try {
      const was = JSON.parse(await readFile(note, "utf8")) as { url?: string; sha256?: string };
      if (was.url === url && was.sha256 === o.asset.sha256) return (await stat(raw)).size;
    } catch {
      // Nothing kept, or a note that can't be read: start from the beginning.
    }
    await rm(raw, { force: true });
    return 0;
  };
  const request = (url: string, from: number) =>
    from > 0 ? o.fetch(url, { headers: { Range: `bytes=${from}-` } }) : o.fetch(url);

  await mkdir(dirname(o.dest), { recursive: true });
  let url = packed?.url ?? o.asset.url;
  let unpack = packed !== undefined;
  let from = await kept(url);
  let res = await request(url, from);
  // The compressed copy missing is no reason to fail: the plain file is the signed one.
  if (packed && (!res.ok || !res.body)) {
    url = o.asset.url;
    unpack = false;
    from = await kept(url);
    res = await request(url, from);
  }
  if (!res.ok || !res.body)
    throw new ApiError("unavailable", `The download server answered ${res.status}. Try again later.`);
  // Only a 206 carries the rest; anything else is the whole file again.
  if (from > 0 && res.status !== 206) from = 0;
  const length = Number(res.headers.get("content-length")) || 0;
  const total = (length ? from + length : null) ?? (unpack ? packed?.size : o.asset.size) ?? null;
  const rawLimit = unpack ? packed?.size : o.asset.size;
  const tooBig = () =>
    new ApiError(
      "unavailable",
      `${o.asset.name} ${o.asset.version} arrived larger than its signed size. It was discarded; try again.`,
    );
  await writeFile(note, JSON.stringify({ url, sha256: o.asset.sha256 }), { mode: 0o600 });
  let received = from;
  if (from > 0) o.onProgress?.(received, total);
  // Every chunk is on the disk before the next is read, so a drop keeps all that arrived.
  const file = await open(raw, from > 0 ? "a" : "w", o.mode ?? 0o600);
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.length;
      if (rawLimit !== undefined && received > rawLimit) throw tooBig();
      await file.write(chunk);
      o.onProgress?.(received, total);
    }
  } catch (err) {
    await file.close();
    // A partial download is kept for the next try, unless what arrived can't be right.
    if (err instanceof ApiError) await rm(raw, { force: true }).then(() => rm(note, { force: true }));
    throw err;
  }
  await file.close();

  o.onVerifying?.();
  const part = `${o.dest}.part`;
  const hash = createHash("sha256");
  let written = 0;
  const limit = o.asset.size;
  // Hashes what is written, so a compressed download is checked against the signed hash of the file itself.
  const check = new Transform({
    transform(chunk: Buffer, _enc, done) {
      written += chunk.length;
      if (limit !== undefined && written > limit) return done(tooBig());
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    if (unpack) {
      await pipeline(
        createReadStream(raw),
        createZstdDecompress(),
        check,
        createWriteStream(part, { mode: o.mode ?? 0o600 }),
      );
    } else {
      // The plain file is the image itself: hash it where it is, with no second copy on the disk.
      await pipeline(createReadStream(raw), check, new Writable({ write: (_c, _e, done) => done() }));
    }
    if (hash.digest("hex") !== o.asset.sha256)
      throw new ApiError(
        "unavailable",
        `${o.asset.name} ${o.asset.version} arrived damaged: its hash doesn't match the signed one. It was discarded; try again.`,
      );
    if (unpack) await rename(part, o.dest);
    else {
      await chmod(raw, o.mode ?? 0o600);
      await rename(raw, o.dest);
    }
  } catch (err) {
    // Bytes that don't check out are never resumed.
    await rm(raw, { force: true });
    throw err;
  } finally {
    await rm(part, { force: true });
    await rm(raw, { force: true });
    await rm(note, { force: true });
  }
}
