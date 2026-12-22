import { ApiError, webTools } from "@turnpanel/api";
import { extractPage } from "./extract.js";

const WEB_FETCH_DEFAULT_MAX_BYTES = webTools.WEB_FETCH_DEFAULT_MAX_BYTES;
const WEB_FETCH_DEFAULT_MAX_CHARS = webTools.WEB_FETCH_DEFAULT_MAX_CHARS;

export interface PageRequest {
  delegated?: true | undefined;
  url: string;
  format: "markdown" | "text" | "html";
  maxBytes?: number;
}

export interface Page {
  url: string;
  finalUrl: string;
  title: string;
  content: string;
  truncated: boolean;
  contentType: string;
  note?: string;
}

export interface WebFetcherOptions {
  /** A fetch that refuses private addresses (safe-fetch.ts). */
  fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  maxChars?: number;
}

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

function isTextual(type: string): boolean {
  return (
    type.startsWith("text/") ||
    type.endsWith("+json") ||
    type.endsWith("+xml") ||
    /^application\/(json|xml|javascript|x-yaml|yaml)$/.test(type)
  );
}

/** Reads at most `limit` bytes; says whether more was left. */
async function readLimited(res: Response, limit: number): Promise<{ bytes: Uint8Array; more: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), more: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let more = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      more = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { bytes, more };
}

function decode(bytes: Uint8Array, contentTypeHeader: string): string {
  let label = /charset=["']?([\w-]+)/i.exec(contentTypeHeader)?.[1];
  if (!label)
    label = /<meta[^>]+charset=["']?([\w-]+)/i.exec(
      new TextDecoder("latin1").decode(bytes.subarray(0, 2048)),
    )?.[1];
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** web.fetch: one page as Markdown, text or HTML, with limits on time, redirects and size (web.md §3). */
export class WebFetcher {
  constructor(private readonly o: WebFetcherOptions) {}

  async fetchPage(req: PageRequest): Promise<Page> {
    const limit = req.maxBytes ?? WEB_FETCH_DEFAULT_MAX_BYTES;
    const maxChars = this.o.maxChars ?? WEB_FETCH_DEFAULT_MAX_CHARS;
    const signal = AbortSignal.timeout(this.o.timeoutMs ?? 10_000);
    let res: Response;
    try {
      res = await this.o.fetch(req.url, {
        ...(req.delegated ? { redirect: "error" as const } : {}),
        signal,
        headers: { accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5" },
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const timedOut = signal.aborted;
      throw new ApiError(
        "unavailable",
        timedOut
          ? `${new URL(req.url).host} didn't answer within the time limit. Try again, or try another page.`
          : `Couldn't fetch ${new URL(req.url).host}: ${(err as Error).message}.`,
      );
    }
    const finalUrl = res.url || req.url;
    if (!res.ok) {
      await res.body?.cancel();
      throw new ApiError(
        res.status === 404 ? "not_found" : "unavailable",
        `${new URL(finalUrl).host} answered ${res.status}${res.status === 404 ? ": that page doesn't exist" : ""}. Check the address.`,
      );
    }
    const contentTypeHeader = res.headers.get("content-type") ?? "application/octet-stream";
    const contentType = (contentTypeHeader.split(";")[0] as string).trim().toLowerCase();
    if (!HTML_TYPES.has(contentType) && !isTextual(contentType)) {
      await res.body?.cancel();
      throw new ApiError(
        "invalid_input",
        `web.fetch reads web pages and text, not ${contentType}. Download the file into the space instead.`,
      );
    }
    let read: { bytes: Uint8Array; more: boolean };
    try {
      read = await readLimited(res, limit);
    } catch (err) {
      throw new ApiError(
        "unavailable",
        signal.aborted
          ? "The page took too long to download. Try again, or try another page."
          : `The download from ${new URL(finalUrl).host} broke off: ${(err as Error).message}.`,
      );
    }
    const text = decode(read.bytes, contentTypeHeader);
    let title = "";
    let content = text;
    let note: string | undefined;
    if (HTML_TYPES.has(contentType)) {
      const extracted = extractPage(text, finalUrl, req.format);
      title = extracted.title;
      content = extracted.content;
      if (extracted.needsScript && content.length < 200) {
        note =
          "This page seems to need JavaScript to show its content. Try browser.open to see it as a browser would.";
      }
    }
    const cut = content.length > maxChars;
    if (cut) content = content.slice(0, maxChars);
    return {
      url: req.url,
      finalUrl,
      title,
      content,
      truncated: read.more || cut,
      contentType,
      ...(note ? { note } : {}),
    };
  }
}
