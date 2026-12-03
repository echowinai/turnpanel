import { ApiError, fileTools } from "@turnpanel/api";

const { FILE_READ_MAX_BYTES } = fileTools;

/** What `files.read` answers (packages/api, files.ts). */
interface ReadResult {
  encoding: "utf8" | "base64";
  content: string;
  size: number;
  more: boolean;
}

type Read = (path: string, offset: number, length: number) => Promise<ReadResult>;

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
};

/** The media type a file is served with, by its extension; anything unknown is plain bytes. */
export function mediaType(path: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  return TYPES[ext] ?? "application/octet-stream";
}

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` against a size; null for no range, "bad" for one that can't be met. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | "bad" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return "bad";
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "bad";
  return { start, end };
}

const bytesOf = (r: ReadResult) =>
  r.encoding === "base64" ? Buffer.from(r.content, "base64") : Buffer.from(r.content, "utf8");

/**
 * `GET /api/v1/spaces/<spaceId>/files/raw?path=<path>[&download=1]` (api.md §2): a space file's bytes, so a page can
 * show an image, play a video (with ranges, for seeking) or download a file of any size. Each piece is read with
 * `files.read`, so access, routing to the space's node and audit are exactly those of the tool.
 */
export async function serveRawFile(o: {
  read: Read;
  path: string | undefined;
  download: boolean;
  range: string | undefined;
}): Promise<Response> {
  if (!o.path) throw new ApiError("invalid_input", "Say which file with ?path=.");
  const path = o.path;
  // The first piece also says how big the file is.
  const first = await o.read(path, 0, 1);
  const size = first.size;
  const range = parseRange(o.range, size);
  if (range === "bad") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  const name = path.split("/").pop() || "file";
  const headers: Record<string, string> = {
    "content-type": mediaType(path),
    "content-length": String(Math.max(0, end - start + 1)),
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    // Shown inline (an image, a video), but never run: a space's HTML or SVG can't script this origin.
    "content-security-policy":
      "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    "content-disposition": `${o.download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  if (range) headers["content-range"] = `bytes ${start}-${end}/${size}`;
  let offset = start;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset > end) return controller.close();
      try {
        const length = Math.min(FILE_READ_MAX_BYTES, end - offset + 1);
        const piece = bytesOf(await o.read(path, offset, length));
        if (piece.length === 0) return controller.close();
        offset += piece.length;
        controller.enqueue(new Uint8Array(piece));
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return new Response(size === 0 ? null : body, { status: range ? 206 : 200, headers });
}
