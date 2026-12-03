import { createHash } from "node:crypto";
import { isUnder } from "./paths.js";

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** JSON with sorted keys, so the same meaning always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Extension data must hold only finite numbers.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  throw new Error("Extension data must hold only JSON values.");
}

export interface HashedFile {
  /** Path relative to the root the files are being hashed under. */
  path: string;
  sha256: string;
}

/**
 * The hash of a resource: its files' paths (relative to the resource) and content hashes. The same
 * function runs on a package's files and on the files a space holds, so "unchanged since install"
 * is a hash comparison (extensions.md §2).
 */
export function hashResourceFiles(files: readonly HashedFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256(canonicalJson(sorted.map((f) => ({ path: f.path, sha256: f.sha256 }))));
}

/** The hash of the resource at `resourcePath` among a package's files. */
export function resourceHash(files: readonly HashedFile[], resourcePath: string): string {
  const under = files.filter((f) => isUnder(f.path, resourcePath));
  return hashResourceFiles(
    under.map((f) => ({
      // A single-file resource hashes under its file name, so the hash doesn't depend on where it lives.
      path: resourcePath.endsWith("/")
        ? f.path.slice(resourcePath.length)
        : (f.path.split("/").pop() ?? f.path),
      sha256: f.sha256,
    })),
  );
}
