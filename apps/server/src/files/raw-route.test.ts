import { fileTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { mediaType, parseRange, serveRawFile } from "./raw-route.js";

/** A file of `size` bytes read as files.read does: at most 2 MiB a call, text as text where it decodes. */
function fakeRead(bytes: Buffer) {
  const calls: { offset: number; length: number }[] = [];
  const read = async (_path: string, offset: number, length: number) => {
    calls.push({ offset, length });
    const piece = bytes.subarray(offset, offset + Math.min(length, fileTools.FILE_READ_MAX_BYTES));
    let text: string | undefined;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(piece);
    } catch {
      text = undefined;
    }
    return text === undefined || piece.includes(0)
      ? { encoding: "base64" as const, content: piece.toString("base64"), size: bytes.length, more: false }
      : { encoding: "utf8" as const, content: text, size: bytes.length, more: false };
  };
  return { read, calls };
}

describe("a space file's bytes over HTTP", () => {
  it("serves a whole file larger than one read, unchanged, with its media type", async () => {
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 7);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 251;
    const { read, calls } = fakeRead(bytes);
    const res = await serveRawFile({ read, path: "/work/clip.mp4", download: false, range: undefined });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''clip.mp4");
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    expect(calls.length).toBeGreaterThan(3);
  });

  it("answers a range for seeking in a video, and refuses one past the end", async () => {
    const bytes = Buffer.from("0123456789");
    const { read } = fakeRead(bytes);
    const part = await serveRawFile({ read, path: "/work/a.webm", download: false, range: "bytes=2-5" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await part.text()).toBe("2345");
    const tail = await serveRawFile({ read, path: "/work/a.webm", download: false, range: "bytes=-3" });
    expect(await tail.text()).toBe("789");
    const past = await serveRawFile({ read, path: "/work/a.webm", download: false, range: "bytes=20-" });
    expect(past.status).toBe(416);
  });

  it("hands over a download by name, and never lets a space's page run here", async () => {
    const { read } = fakeRead(Buffer.from("<script>alert(1)</script>"));
    const res = await serveRawFile({ read, path: "/work/report ä.html", download: true, range: undefined });
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''report%20%C3%A4.html");
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("knows common media types and reads ranges", () => {
    expect(mediaType("/a/B.PNG")).toBe("image/png");
    expect(mediaType("/a/notes")).toBe("application/octet-stream");
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange("bytes=5-", 10)).toEqual({ start: 5, end: 9 });
    expect(parseRange("bytes=3-100", 10)).toEqual({ start: 3, end: 9 });
    expect(parseRange("items=1-2", 10)).toBe("bad");
  });
});
