import type { z } from "zod";
import type { filesWrite } from "./tools/files.js";
import {
  FILE_UPLOAD_CHUNK_BYTES,
  FILE_UPLOAD_LIMIT_MESSAGE,
  FILE_UPLOAD_MAX_BYTES,
} from "./upload-policy.js";

export interface UploadSource {
  size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}
export interface UploadProgress {
  percent: number;
  bytes: number;
  bytesPerSecond: number;
  secondsLeft: number;
}
export interface UploadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
  /** Reuse with the same file and path to resume a known upload. */
  id?: string;
  ifAbsent?: boolean;
}
type Write = (input: z.input<typeof filesWrite.input>, signal?: AbortSignal) => Promise<{ offset?: number }>;

export function uploadProgressText(p: UploadProgress): string {
  return `${p.percent}% · ${(p.bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s · ${Math.ceil(p.secondsLeft)}s left`;
}

async function base64(source: UploadSource, start: number, end: number): Promise<string> {
  const bytes = new Uint8Array(await source.slice(start, end).arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Shared by the browser, SDK and CLI. Every request fits below public proxy body limits. */
export async function uploadFile(
  write: Write,
  path: string,
  source: UploadSource,
  options: UploadOptions = {},
): Promise<void> {
  if (!Number.isSafeInteger(source.size) || source.size < 0 || source.size > FILE_UPLOAD_MAX_BYTES)
    throw new Error(FILE_UPLOAD_LIMIT_MESSAGE);
  options.signal?.throwIfAborted();
  const started = Date.now();
  const progress = (bytes: number) => {
    const speed = bytes / Math.max((Date.now() - started) / 1000, 0.001);
    options.onProgress?.({
      bytes,
      percent: source.size ? Math.floor((bytes / source.size) * 100) : 100,
      bytesPerSecond: speed,
      secondsLeft: speed ? (source.size - bytes) / speed : 0,
    });
  };
  // Tiny files keep the ordinary atomic write, with no staging round trips.
  if (source.size <= FILE_UPLOAD_CHUNK_BYTES) {
    await write({
      path,
      content: await base64(source, 0, source.size),
      encoding: "base64",
      makeDirs: true,
      ifAbsent: options.ifAbsent,
    });
    progress(source.size);
    return;
  }
  const id = options.id ?? crypto.randomUUID();
  const request = (action: "status" | "chunk" | "finish" | "cancel", offset = 0, content?: string) =>
    write(
      {
        path,
        content,
        encoding: "base64",
        makeDirs: true,
        ifAbsent: options.ifAbsent,
        upload: { id, size: source.size, offset, action },
      },
      action === "cancel" ? undefined : options.signal,
    );
  const retry = async <T>(call: () => Promise<T>): Promise<T> => {
    let failures = 0;
    for (;;) {
      options.signal?.throwIfAborted();
      try {
        return await call();
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code && !["unavailable", "internal", "rate_limited"].includes(code)) throw e;
        if (++failures > 180) throw e;
        await new Promise<void>((resolve, reject) => {
          const done = () => {
            options.signal?.removeEventListener("abort", abort);
            resolve();
          };
          const timer = setTimeout(done, Math.min(1000 * failures, 5000));
          const abort = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", abort);
            reject(options.signal?.reason ?? new Error("Upload cancelled"));
          };
          options.signal?.addEventListener("abort", abort, { once: true });
        });
      }
    }
  };
  try {
    let offset = (await retry(() => request("status"))).offset ?? 0;
    progress(offset);
    while (offset < source.size) {
      options.signal?.throwIfAborted();
      const content = await base64(source, offset, Math.min(source.size, offset + FILE_UPLOAD_CHUNK_BYTES));
      const result = await retry(() => request("chunk", offset, content));
      if (result.offset === undefined || result.offset <= offset)
        throw new Error("The upload made no progress. Retry it.");
      offset = result.offset;
      progress(offset);
    }
    await retry(() => request("finish", offset));
  } catch (e) {
    // No abort signal on cleanup: cancelling the data request must still remove the staged file.
    await request("cancel").catch(() => {});
    throw e;
  }
}
