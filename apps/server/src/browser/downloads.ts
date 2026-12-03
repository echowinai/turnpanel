/**
 * Download rules, carried over from v1's `browser-download-policy.ts` (behaviour only): a hard size
 * cap, a stall watchdog, safe file names and bounded retention.
 */
export const DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
export const DOWNLOAD_ACTIVE_MS = 10 * 60_000;
export const DOWNLOAD_STALL_MS = 30_000;
/** Finished downloads stay long enough to be fetched, but never pile up without limit. */
export const DOWNLOAD_RETENTION_MS = 24 * 60 * 60_000;
export const DOWNLOAD_DIRECTORY_MAX_BYTES = 1024 * 1024 * 1024;
/** Leaves room for a prefix under the common 255 byte file name limit. */
export const DOWNLOAD_FILENAME_MAX_BYTES = 180;

export type DownloadViolation = "size" | "timeout" | "stalled";

export interface DownloadFile {
  path: string;
  size: number;
  mtimeMs: number;
  /** A transfer in progress counts toward the cap but is never swept. */
  protected?: boolean;
}

function utf8Prefix(value: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const char of value) {
    const next = Buffer.byteLength(char, "utf8");
    if (bytes + next > maxBytes) break;
    out += char;
    bytes += next;
  }
  return out;
}

/**
 * Makes an untrusted file name safe to show and to save on every platform. Format characters
 * (right-to-left overrides, zero-width marks) can disguise an executable's extension, and Windows
 * device names turn into special paths, so both are neutralised.
 */
export function sanitizeDownloadFilename(value: unknown): string {
  const raw = typeof value === "string" ? value.normalize("NFC") : "";
  let safe = raw
    .replace(/\p{Cc}/gu, "_")
    .replace(/\p{Cf}/gu, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!safe || safe === "." || safe === "..") safe = "download";
  if (safe.startsWith(".")) safe = `_${safe.replace(/^\.+/, "") || "download"}`;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
  safe = utf8Prefix(safe, DOWNLOAD_FILENAME_MAX_BYTES)
    .trim()
    .replace(/[. ]+$/g, "");
  return safe || "download";
}

/** Files to delete: expired ones first, then the oldest until the folder is within its cap. */
export function downloadCleanupCandidates(files: DownloadFile[], now = Date.now()): string[] {
  const clean = files.map((f) => ({
    ...f,
    size: Number.isFinite(f.size) ? Math.max(0, f.size) : 0,
    mtimeMs: Number.isFinite(f.mtimeMs) ? f.mtimeMs : 0,
  }));
  const oldestFirst = [...clean].sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  const chosen = new Set<string>();
  let kept = clean.reduce((sum, f) => sum + f.size, 0);
  for (const f of oldestFirst) {
    if (!f.protected && now - f.mtimeMs >= DOWNLOAD_RETENTION_MS) {
      chosen.add(f.path);
      kept -= f.size;
    }
  }
  for (const f of oldestFirst) {
    if (kept <= DOWNLOAD_DIRECTORY_MAX_BYTES) break;
    if (f.protected || chosen.has(f.path)) continue;
    chosen.add(f.path);
    kept -= f.size;
  }
  return [...chosen];
}

/** Whether a running download has to be stopped. A total of 0 means unknown; received bytes always count. */
export function downloadViolation(state: {
  totalBytes: number;
  receivedBytes: number;
  startedAt: number;
  lastProgressAt: number;
  now: number;
}): DownloadViolation | null {
  const finite = (n: number) =>
    Number.isFinite(n) ? Math.max(0, n) : n === Number.POSITIVE_INFINITY ? n : 0;
  if (finite(state.totalBytes) > DOWNLOAD_MAX_BYTES || finite(state.receivedBytes) > DOWNLOAD_MAX_BYTES)
    return "size";
  if (state.now - state.startedAt >= DOWNLOAD_ACTIVE_MS) return "timeout";
  if (state.now - state.lastProgressAt >= DOWNLOAD_STALL_MS) return "stalled";
  return null;
}
