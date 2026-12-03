import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, fileTools, uploadFile } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { apiKey } from "../testing/fakes.js";
import { SpaceFiles } from "./space-files.js";
import { type UploadSink, Uploads } from "./uploads.js";

const chunk = fileTools.FILE_UPLOAD_CHUNK_BYTES;
function sink(free = 2 ** 32): UploadSink {
  return {
    free: vi.fn(async () => free),
    write: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  };
}
const input = (action: "chunk" | "status" | "finish" | "cancel", offset = 0, size = 6) => ({
  action,
  offset,
  size,
});

describe("resumable uploads", () => {
  it("uses the shared 1 GB policy and refuses oversize before reading or sending", async () => {
    expect(fileTools.FILE_UPLOAD_MAX_BYTES).toBe(1_073_741_824);
    const write = vi.fn();
    const slice = vi.fn();
    await expect(
      uploadFile(write, "/space/big", { size: Math.ceil(1.1 * 1024 ** 3), slice }),
    ).rejects.toThrow("Files can be up to 1 GB");
    expect(write).not.toHaveBeenCalled();
    expect(slice).not.toHaveBeenCalled();
    expect(
      fileTools.filesWrite.input.safeParse({
        path: "/space/x",
        upload: { id: "x", size: 2 ** 30 + 1, action: "status" },
      }).success,
    ).toBe(false);
  });

  it("acknowledges retries once, reports the saved offset and only publishes complete files", async () => {
    const uploads = new Uploads();
    const target = sink();
    const create = async () => target;
    expect(await uploads.call("a", input("chunk"), Buffer.from("abc"), create)).toBe(3);
    expect(await uploads.call("a", input("chunk"), Buffer.from("abc"), create)).toBe(3);
    expect(await uploads.call("a", input("status"), Buffer.alloc(0), create)).toBe(3);
    expect(await uploads.call("a", input("chunk", 3), Buffer.from("def"), create)).toBe(6);
    await uploads.call("a", input("finish"), Buffer.alloc(0), create);
    await uploads.call("a", input("finish"), Buffer.alloc(0), create);
    expect(target.write).toHaveBeenCalledTimes(2);
    expect(target.finish).toHaveBeenCalledTimes(1);
  });

  it("checks free disk before data, during data and removes failed and cancelled uploads", async () => {
    const uploads = new Uploads();
    const target = sink(600 * 1024 ** 2);
    await expect(
      uploads.call("a", input("chunk", 0, 950 * 1024 ** 2), Buffer.from("abc"), async () => target),
    ).rejects.toThrow("Not enough space in this space: 600 MB free");
    expect(target.write).not.toHaveBeenCalled();
    expect(target.cancel).toHaveBeenCalledOnce();
    const next = sink();
    const create = async () => next;
    await uploads.call("b", input("chunk"), Buffer.from("abc"), create);
    vi.mocked(next.free).mockResolvedValue(1);
    await expect(uploads.call("b", input("chunk", 3), Buffer.from("def"), create)).rejects.toThrow(
      "Not enough space",
    );
    expect(next.cancel).toHaveBeenCalledOnce();
    const cancelled = sink();
    await uploads.call("c", input("chunk"), Buffer.from("abc"), async () => cancelled);
    await uploads.call("c", input("cancel"), Buffer.alloc(0), async () => cancelled);
    expect(cancelled.cancel).toHaveBeenCalledOnce();
  });

  it("queues a retry and cancellation behind a chunk still being written", async () => {
    const uploads = new Uploads();
    const target = sink();
    let release = () => {};
    let started = () => {};
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(target.write).mockImplementation(async () => {
      started();
      await blocked;
    });
    const create = async () => target;
    const first = uploads.call("busy", input("chunk"), Buffer.from("abc"), create);
    await began;
    const retry = uploads.call("busy", input("chunk"), Buffer.from("abc"), create);
    const cancel = uploads.call("busy", input("cancel"), Buffer.alloc(0), create);
    expect(target.cancel).not.toHaveBeenCalled();
    release();
    expect(await first).toBe(3);
    expect(await retry).toBe(3);
    await cancel;
    expect(target.write).toHaveBeenCalledOnce();
    expect(target.cancel).toHaveBeenCalledOnce();
  });

  it("preserves the saved offset across a temporary guest transport failure", async () => {
    const uploads = new Uploads();
    const target = sink();
    vi.mocked(target.write).mockRejectedValueOnce(new ApiError("unavailable", "Guest reconnecting"));
    const create = async () => target;
    await expect(uploads.call("guest", input("chunk"), Buffer.from("abc"), create)).rejects.toThrow(
      "Guest reconnecting",
    );
    expect(target.cancel).not.toHaveBeenCalled();
    expect(await uploads.call("guest", input("chunk"), Buffer.from("abc"), create)).toBe(3);
    await uploads.call("guest", input("cancel"), Buffer.alloc(0), create);
  });

  it("expires abandoned partials", async () => {
    vi.useFakeTimers();
    try {
      const uploads = new Uploads(100);
      const target = sink();
      await uploads.call("a", input("chunk"), Buffer.from("abc"), async () => target);
      await vi.advanceTimersByTimeAsync(101);
      expect(target.cancel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams a 950 MiB source intact to disk, recovers a lost acknowledgement and reports progress", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-upload-"));
    try {
      const files = new SpaceFiles({
        folder: () => root,
        mounts: () => [],
        guest: () => undefined,
        linuxUser: () => "m-alex",
      });
      const principal = apiKey("per_alex", "manage", ["spc_test"]);
      const size = 950 * 1024 ** 2;
      let largestRead = 0;
      const source = {
        size,
        slice: (start: number, end: number) => ({
          arrayBuffer: async () => {
            largestRead = Math.max(largestRead, end - start);
            return new Uint8Array(end - start).fill((start / chunk) % 251).buffer;
          },
        }),
      };
      let dropped = false;
      const progress = vi.fn();
      await uploadFile(
        async (raw) => {
          const parsed = fileTools.filesWrite.input.parse(raw);
          if (!parsed.upload) throw new Error("Expected an upload session");
          const result = await files.upload(principal, "spc_test", { ...parsed, upload: parsed.upload });
          if (!dropped && parsed.upload?.action === "chunk") {
            dropped = true;
            throw new ApiError("unavailable", "Network dropped after saving the chunk");
          }
          return result;
        },
        "/space/dataset.bin",
        source,
        { onProgress: progress },
      );
      expect(largestRead).toBe(chunk);
      const expected = createHash("sha256");
      for (let offset = 0; offset < size; offset += chunk)
        expected.update(new Uint8Array(Math.min(chunk, size - offset)).fill((offset / chunk) % 251));
      const actual = createHash("sha256");
      for await (const piece of createReadStream(join(root, "dataset.bin"))) actual.update(piece);
      expect(actual.digest("hex")).toBe(expected.digest("hex"));
      expect(progress.mock.calls.at(-1)?.[0].percent).toBe(100);
      expect(readdirSync(root)).toEqual(["dataset.bin"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps the destination unchanged until finish and cleans cancellation", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-upload-"));
    try {
      const files = new SpaceFiles({
        folder: () => root,
        mounts: () => [],
        guest: () => undefined,
        linuxUser: () => "m-alex",
      });
      const principal = apiKey("per_alex", "manage", ["spc_test"]);
      const base = { path: "/space/data", encoding: "base64" as const, makeDirs: true };
      await files.upload(principal, "spc_test", {
        ...base,
        content: Buffer.from("abc").toString("base64"),
        upload: { id: "cancel", ...input("chunk") },
      });
      expect(existsSync(join(root, "data"))).toBe(false);
      await files.upload(principal, "spc_test", { ...base, upload: { id: "cancel", ...input("cancel") } });
      expect(readdirSync(root)).toEqual([]);
      await files.upload(principal, "spc_test", {
        ...base,
        content: Buffer.from("abcdef").toString("base64"),
        upload: { id: "finish", ...input("chunk") },
      });
      await files.upload(principal, "spc_test", { ...base, upload: { id: "finish", ...input("finish") } });
      expect(readFileSync(join(root, "data"), "utf8")).toBe("abcdef");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("records publication exactly once even when the finish acknowledgement is lost", async () => {
  const root = mkdtempSync(join(tmpdir(), "tp-audit-upload-"));
  try {
    const files = new SpaceFiles({
      folder: () => root,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-alex",
    });
    const principal = apiKey("per_alex", "manage", ["spc_test"]);
    const audit = vi.fn();
    const base = { path: "/space/data", encoding: "utf8" as const, makeDirs: true };
    await files.upload(
      principal,
      "spc_test",
      { ...base, content: "abcdef", upload: { id: "audit", ...input("chunk") } },
      audit,
    );
    expect(audit).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++)
      await files.upload(
        principal,
        "spc_test",
        { ...base, upload: { id: "audit", ...input("finish") } },
        audit,
      );
    expect(audit).toHaveBeenCalledExactlyOnceWith("/space/data", 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
