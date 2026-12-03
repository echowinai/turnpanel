import { gunzipSync, gzipSync } from "node:zlib";
import { type HashedFile, resourceHash, sha256 } from "./hash.js";
import { isSafePackagePath, isUnder } from "./paths.js";
import {
  EXTENSION_LIMITS,
  type ExtensionManifest,
  type ExtensionManifestDraft,
  type ExtensionSignature,
  extensionManifest,
  extensionManifestDraft,
  extensionSignature,
} from "./schema.js";
import { manifestDigest } from "./signature.js";
import { readTar, type TarEntry, writeTar } from "./tar.js";

/**
 * A package is a gzipped tar: `manifest.json`, an optional `signature.json`, and the files under
 * `files/`, laid out like the space folder they install into.
 */
export interface PackageFile {
  /** Path inside the package's `files/` folder, e.g. "skills/crm-notes/SKILL.md". */
  path: string;
  data: Uint8Array;
  executable?: boolean;
}

export interface ExtensionPackage {
  manifest: ExtensionManifest;
  files: PackageFile[];
  signature?: ExtensionSignature;
  /** Hash of the manifest; what a signature covers. */
  digest: string;
}

export type PackageErrorCode =
  | "damaged"
  | "manifest_invalid"
  | "too_large"
  | "too_many_files"
  | "unsafe_path"
  | "hash_mismatch"
  | "unlisted_file"
  | "empty_resource";

export class ExtensionPackageError extends Error {
  constructor(
    readonly code: PackageErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ExtensionPackageError";
  }
}

const MANIFEST = "manifest.json";
const SIGNATURE = "signature.json";
const FILES = "files/";
const encoder = new TextEncoder();

const hashed = (files: readonly PackageFile[]): HashedFile[] =>
  files.map((f) => ({ path: f.path, sha256: sha256(f.data) }));

function checkFiles(
  files: readonly PackageFile[],
  manifest: ExtensionManifest | ExtensionManifestDraft,
): void {
  if (files.length > EXTENSION_LIMITS.files) {
    throw new ExtensionPackageError(
      "too_many_files",
      `A package holds at most ${EXTENSION_LIMITS.files} files; this one has ${files.length}.`,
    );
  }
  let total = 0;
  const seen = new Set<string>();
  for (const f of files) {
    if (!isSafePackagePath(f.path)) {
      throw new ExtensionPackageError(
        "unsafe_path",
        `${f.path} can't be used in a package. Use plain relative paths without "..", colons or reserved names.`,
      );
    }
    const lower = f.path.toLowerCase();
    if (seen.has(lower))
      throw new ExtensionPackageError(
        "unsafe_path",
        `${f.path} appears twice (paths differing only in case clash on macOS and Windows).`,
      );
    seen.add(lower);
    if (f.data.length > EXTENSION_LIMITS.fileBytes) {
      throw new ExtensionPackageError(
        "too_large",
        `${f.path} is ${f.data.length} bytes; the limit is ${EXTENSION_LIMITS.fileBytes} per file.`,
      );
    }
    total += f.data.length;
    if (!manifest.resources.some((r) => isUnder(f.path, r.path))) {
      throw new ExtensionPackageError(
        "unlisted_file",
        `${f.path} isn't part of any resource in the manifest. List it as a resource or leave it out.`,
      );
    }
  }
  if (total > EXTENSION_LIMITS.packageBytes) {
    throw new ExtensionPackageError(
      "too_large",
      `The files add up to ${total} bytes; the limit is ${EXTENSION_LIMITS.packageBytes}.`,
    );
  }
  for (const r of manifest.resources) {
    if (!files.some((f) => isUnder(f.path, r.path))) {
      throw new ExtensionPackageError(
        "empty_resource",
        `The resource ${r.id} (${r.path}) has no files in the package.`,
      );
    }
  }
}

/** Builds a package, filling in each resource's hash from the files. */
export function packExtension(input: {
  manifest: ExtensionManifestDraft;
  files: readonly PackageFile[];
  signature?: ExtensionSignature;
}): { bytes: Uint8Array; manifest: ExtensionManifest; digest: string } {
  const draft = extensionManifestDraft.safeParse(input.manifest);
  if (!draft.success) {
    throw new ExtensionPackageError("manifest_invalid", `The manifest isn't valid: ${describe(draft.error)}`);
  }
  checkFiles(input.files, draft.data);
  const hashes = hashed(input.files);
  const manifest = extensionManifest.parse({
    ...draft.data,
    resources: draft.data.resources.map((r) => ({ ...r, hash: resourceHash(hashes, r.path) })),
  });
  const entries: TarEntry[] = [
    { path: MANIFEST, data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
    ...(input.signature
      ? [{ path: SIGNATURE, data: encoder.encode(`${JSON.stringify(input.signature)}\n`) }]
      : []),
    ...[...input.files]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .map((f) => ({
        path: `${FILES}${f.path}`,
        data: f.data,
        ...(f.executable ? { executable: true } : {}),
      })),
  ];
  const bytes = gzipSync(writeTar(entries), { level: 9 });
  return { bytes, manifest, digest: manifestDigest(manifest) };
}

function describe(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0];
  if (!issue) return "check it against the schema.";
  return `${issue.path.length ? `${issue.path.map(String).join(".")}: ` : ""}${issue.message}`;
}

/**
 * Reads a package from untrusted bytes. Nothing in it is run; it is checked against the limits and
 * every resource's hash, and the files are returned for the caller to plan with.
 */
export function unpackExtension(bytes: Uint8Array): ExtensionPackage {
  let entries: TarEntry[];
  try {
    // Room for tar headers on top of the content limit; anything bigger is a decompression bomb.
    const tar = gunzipSync(bytes, {
      maxOutputLength: EXTENSION_LIMITS.packageBytes + (EXTENSION_LIMITS.files + 4) * 1536,
    });
    entries = readTar(tar, { files: EXTENSION_LIMITS.files + 2, fileBytes: EXTENSION_LIMITS.fileBytes });
  } catch (err) {
    throw new ExtensionPackageError(
      "damaged",
      `This isn't a readable extension package: ${(err as Error).message}`,
    );
  }
  const manifestEntry = entries.find((e) => e.path === MANIFEST);
  if (!manifestEntry) throw new ExtensionPackageError("damaged", "The package has no manifest.json.");
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(Buffer.from(manifestEntry.data).toString("utf8"));
  } catch {
    throw new ExtensionPackageError("manifest_invalid", "manifest.json isn't valid JSON.");
  }
  const manifest = extensionManifest.safeParse(manifestJson);
  if (!manifest.success) {
    throw new ExtensionPackageError(
      "manifest_invalid",
      `The manifest isn't valid: ${describe(manifest.error)}`,
    );
  }
  let signature: ExtensionSignature | undefined;
  const signatureEntry = entries.find((e) => e.path === SIGNATURE);
  if (signatureEntry) {
    try {
      signature = extensionSignature.parse(JSON.parse(Buffer.from(signatureEntry.data).toString("utf8")));
    } catch {
      throw new ExtensionPackageError("manifest_invalid", "signature.json isn't a valid signature.");
    }
  }
  const files: PackageFile[] = [];
  for (const e of entries) {
    if (e.path === MANIFEST || e.path === SIGNATURE) continue;
    if (!e.path.startsWith(FILES)) {
      throw new ExtensionPackageError("unlisted_file", `${e.path} is outside the package's files folder.`);
    }
    files.push({
      path: e.path.slice(FILES.length),
      data: e.data,
      ...(e.executable ? { executable: true } : {}),
    });
  }
  checkFiles(files, manifest.data);
  const hashes = hashed(files);
  for (const r of manifest.data.resources) {
    if (resourceHash(hashes, r.path) !== r.hash) {
      throw new ExtensionPackageError(
        "hash_mismatch",
        `The files of ${r.id} (${r.path}) don't match the hash in the manifest, so the package was changed after it was made.`,
      );
    }
  }
  return {
    manifest: manifest.data,
    files,
    ...(signature ? { signature } : {}),
    digest: manifestDigest(manifest.data),
  };
}
