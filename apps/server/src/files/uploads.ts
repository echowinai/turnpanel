import { ApiError, fileTools } from "@turnpanel/api";

export interface UploadSink {
  free(): Promise<number>;
  write(bytes: Uint8Array, offset: number): Promise<void>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
}
interface Session {
  size: number;
  offset: number;
  sink: UploadSink;
  timer: ReturnType<typeof setTimeout>;
  finished: boolean;
}

/** The file owner supplies a checked destination; only a bounded chunk is retained in memory. */
export class Uploads {
  private sessions = new Map<string, Session>();
  private queues = new Map<string, Promise<void>>();
  constructor(private readonly ttl = 30 * 60 * 1000) {}

  /** Serialize retries and cancellation behind the bounded write already in flight. */
  async call(
    key: string,
    input: { size: number; offset: number; action: "chunk" | "status" | "finish" | "cancel" },
    bytes: Uint8Array,
    create: () => Promise<UploadSink>,
  ): Promise<number> {
    const previous = this.queues.get(key);
    let release = () => {};
    const queued = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queues.set(key, queued);
    await previous;
    try {
      return await this.perform(key, input, bytes, create);
    } finally {
      release();
      if (this.queues.get(key) === queued) this.queues.delete(key);
    }
  }

  private async perform(
    key: string,
    input: { size: number; offset: number; action: "chunk" | "status" | "finish" | "cancel" },
    bytes: Uint8Array,
    create: () => Promise<UploadSink>,
  ): Promise<number> {
    if (input.size > fileTools.FILE_UPLOAD_MAX_BYTES)
      throw new ApiError("quota_exceeded", fileTools.FILE_UPLOAD_LIMIT_MESSAGE);
    if (bytes.length > fileTools.FILE_UPLOAD_CHUNK_BYTES)
      throw new ApiError("quota_exceeded", "Upload chunks must be at most 512 KiB.");
    let s = this.sessions.get(key);
    if (!s) {
      if (input.action === "cancel") return 0;
      if (input.offset !== 0 || input.action === "finish")
        throw new ApiError("not_found", "This upload expired. Start it again.");
      if ([...this.sessions.values()].filter((session) => !session.finished).length >= 128)
        throw new ApiError("rate_limited", "Too many active uploads. Finish or cancel one first.");
      const sink = await create();
      s = { size: input.size, offset: 0, sink, timer: setTimeout(() => {}, 0), finished: false };
      this.sessions.set(key, s);
    }
    if (s.size !== input.size) throw new ApiError("conflict", "The upload size changed. Start a new upload.");
    clearTimeout(s.timer);
    try {
      if (input.action === "cancel") {
        if (!s.finished) await s.sink.cancel();
        this.sessions.delete(key);
        return s.offset;
      }
      if (s.finished) return s.offset; // Lost finish responses are safe to retry.
      if (input.action === "status") return s.offset;
      if (input.action === "finish") {
        if (s.offset !== s.size) throw new ApiError("conflict", "The upload is incomplete. Resume it first.");
        await s.sink.finish();
        s.finished = true;
        return s.offset;
      }
      if (input.offset !== s.offset) return s.offset; // Lost chunk acknowledgements never duplicate bytes.
      if (s.offset + bytes.length > s.size)
        throw new ApiError("invalid_input", "The chunk exceeds the declared file size.");
      const free = await s.sink.free();
      if (free < s.size - s.offset)
        throw new ApiError(
          "quota_exceeded",
          `Not enough space in this space: ${Math.floor(free / 1024 / 1024)} MB free`,
        );
      await s.sink.write(bytes, s.offset);
      s.offset += bytes.length;
      return s.offset;
    } catch (e) {
      // A guest reconnect may interrupt a chunk. Keep its prior offset so retry overwrites that chunk.
      if (e instanceof ApiError && ["unavailable", "space_offline", "vm_restarting"].includes(e.code))
        throw e;
      try {
        await s.sink.cancel();
      } finally {
        this.sessions.delete(key);
      }
      throw e;
    } finally {
      if (this.sessions.has(key)) {
        s.timer = setTimeout(() => {
          this.sessions.delete(key);
          if (!s.finished) void s.sink.cancel().catch(() => {});
        }, this.ttl);
        s.timer.unref?.();
      }
    }
  }
}
