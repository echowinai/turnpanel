import { describe, expect, it } from "vitest";
import {
  DOWNLOAD_DIRECTORY_MAX_BYTES,
  DOWNLOAD_RETENTION_MS,
  downloadCleanupCandidates,
  downloadViolation,
  sanitizeDownloadFilename,
} from "./downloads.js";

describe("sanitizeDownloadFilename", () => {
  it("removes separators, controls and bidi tricks", () => {
    expect(sanitizeDownloadFilename("../../etc/passwd")).toBe("__.._etc_passwd");
    expect(sanitizeDownloadFilename("invoice‮txt.exe")).toBe("invoicetxt.exe");
    expect(sanitizeDownloadFilename("a\u0000b")).toBe("a_b");
  });
  it("neutralises hidden files, Windows device names and empty names", () => {
    expect(sanitizeDownloadFilename(".bashrc")).toBe("_bashrc");
    expect(sanitizeDownloadFilename("CON.txt")).toBe("_CON.txt");
    expect(sanitizeDownloadFilename("")).toBe("download");
    expect(sanitizeDownloadFilename(42)).toBe("download");
    expect(sanitizeDownloadFilename("...")).toBe("download");
  });
  it("keeps names within the byte limit without cutting a character in half", () => {
    const out = sanitizeDownloadFilename(`${"é".repeat(200)}.pdf`);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(180);
    expect(out).not.toContain("�");
  });
});

describe("downloadViolation", () => {
  const base = { totalBytes: 0, receivedBytes: 0, startedAt: 0, lastProgressAt: 0, now: 1000 };
  it("allows a healthy download", () => {
    expect(downloadViolation(base)).toBeNull();
  });
  it("stops anything over 512 MiB, announced or received", () => {
    expect(downloadViolation({ ...base, totalBytes: 600 * 1024 * 1024 })).toBe("size");
    expect(downloadViolation({ ...base, receivedBytes: 600 * 1024 * 1024 })).toBe("size");
  });
  it("stops stalled and over-long downloads", () => {
    expect(downloadViolation({ ...base, now: 31_000 })).toBe("stalled");
    expect(downloadViolation({ ...base, now: 11 * 60_000, lastProgressAt: 11 * 60_000 })).toBe("timeout");
  });
});

describe("downloadCleanupCandidates", () => {
  const now = 10 * DOWNLOAD_RETENTION_MS;
  it("removes expired files, never one in progress", () => {
    const gone = downloadCleanupCandidates(
      [
        { path: "old", size: 1, mtimeMs: now - DOWNLOAD_RETENTION_MS - 1 },
        { path: "fresh", size: 1, mtimeMs: now - 1000 },
        { path: "busy", size: 1, mtimeMs: 0, protected: true },
      ],
      now,
    );
    expect(gone).toEqual(["old"]);
  });
  it("trims the oldest first until the folder fits its cap", () => {
    const big = DOWNLOAD_DIRECTORY_MAX_BYTES / 2 + 1;
    const gone = downloadCleanupCandidates(
      [
        { path: "a", size: big, mtimeMs: now - 3000 },
        { path: "b", size: big, mtimeMs: now - 2000 },
        { path: "c", size: 10, mtimeMs: now - 1000 },
      ],
      now,
    );
    expect(gone).toEqual(["a"]);
  });
});
