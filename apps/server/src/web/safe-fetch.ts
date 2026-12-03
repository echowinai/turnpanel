import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { ApiError } from "@turnpanel/api";
import { isSpecialAddress } from "./addresses.js";

/** Resolves a host name to every address it has. Injected so tests don't need DNS. */
export type Resolver = (host: string) => Promise<string[]>;

export const systemResolver: Resolver = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

export interface SafeFetchOptions {
  resolve?: Resolver;
  /** Hosts a space's network policy lets through despite being private (web.md §3). */
  allowHost?: (host: string) => boolean;
  /** Redirects followed before giving up. */
  maxRedirects?: number;
  /** How long to wait for the connection and the response headers. */
  headersTimeoutMs?: number;
  /** Tests only: where to actually connect for an address that passed the check. */
  rewriteAddress?: (address: string) => string;
  userAgent?: string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function refused(host: string, why: string): ApiError {
  return new ApiError(
    "forbidden",
    `TurnPanel won't fetch ${host}: ${why} Use an address on the public internet, or ask a space admin to allow this host in the space's network policy.`,
  );
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/**
 * A `fetch` that cannot be pointed at the workspace's own network. Every connection, including each
 * redirect hop, resolves the name, refuses the whole answer if any address is special, and connects
 * to the very address it checked (so a name that changes its answer between check and connect gains
 * nothing). Address literals are checked before any connection.
 */
export function createSafeFetch(options: SafeFetchOptions = {}) {
  const resolve = options.resolve ?? systemResolver;
  const allow = options.allowHost ?? (() => false);
  const maxRedirects = options.maxRedirects ?? 5;
  const headersTimeout = options.headersTimeoutMs ?? 30_000;

  const lookup = (
    hostname: string,
    opts: { all?: boolean },
    cb: (err: Error | null, address?: unknown, family?: number) => void,
  ): void => {
    resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0) return cb(new ApiError("not_found", `${hostname} has no address.`));
        if (!allow(hostname)) {
          const bad = addresses.find((a) => isSpecialAddress(a));
          if (bad) return cb(refused(hostname, `it resolves to a private or special address (${bad}).`));
        }
        const out = addresses.map((a) => {
          const address = options.rewriteAddress?.(a) ?? a;
          return { address, family: isIP(address) };
        });
        if (opts.all) cb(null, out);
        else cb(null, out[0]?.address, out[0]?.family);
      },
      (err) => cb(new ApiError("not_found", `Couldn't find ${hostname}: ${(err as Error).message}.`)),
    );
  };

  function once(
    url: URL,
    method: string,
    headers: Headers,
    body: Uint8Array | undefined,
    signal?: AbortSignal,
  ) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ApiError(
        "invalid_input",
        `Only http and https addresses can be fetched, not ${url.protocol}.`,
      );
    }
    const host = hostOf(url);
    if (isIP(host) && !allow(host) && isSpecialAddress(host)) {
      throw refused(host, "it is a private or special address.");
    }
    const transport = url.protocol === "https:" ? https : http;
    return new Promise<http.IncomingMessage>((resolveReq, reject) => {
      const req = transport.request(
        url,
        {
          method,
          headers: Object.fromEntries(headers),
          lookup: lookup as never,
          timeout: headersTimeout,
        },
        resolveReq,
      );
      req.on("timeout", () => req.destroy(new ApiError("unavailable", `${host} took too long to answer.`)));
      req.on("error", reject);
      const abort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      req.end(body);
    });
  }

  return async function safeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    let url = new URL(input);
    let method = (init.method ?? "GET").toUpperCase();
    let headers = new Headers(init.headers);
    if (!headers.has("user-agent")) headers.set("user-agent", options.userAgent ?? "TurnPanel");
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", "gzip, deflate, br");
    let body: Uint8Array | undefined;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") body = new TextEncoder().encode(init.body);
      else if (init.body instanceof Uint8Array) body = init.body;
      else if (init.body instanceof URLSearchParams) {
        body = new TextEncoder().encode(init.body.toString());
        if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded");
      } else throw new ApiError("internal", "This fetch sends text or bytes only.");
    }
    if (body && !headers.has("content-length")) headers.set("content-length", String(body.byteLength));

    for (let hops = 0; ; hops++) {
      const res = await once(url, method, headers, body, init.signal ?? undefined);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (REDIRECT_STATUSES.has(status) && location && init.redirect !== "manual") {
        res.resume();
        if (init.redirect === "error")
          throw new ApiError("unavailable", `${url.host} redirected, which isn't allowed here.`);
        if (hops >= maxRedirects) {
          throw new ApiError(
            "unavailable",
            `Too many redirects from ${url.host}. Try the final address directly.`,
          );
        }
        const next = new URL(location, url);
        if (next.origin !== url.origin) {
          headers = new Headers(headers);
          headers.delete("authorization");
          headers.delete("cookie");
        }
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          headers.delete("content-length");
          headers.delete("content-type");
        }
        url = next;
        continue;
      }
      return toResponse(res, url);
    }
  };
}

function toResponse(res: http.IncomingMessage, url: URL): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const status = res.statusCode ?? 502;
  let stream: Readable = res;
  const encoding = res.headers["content-encoding"]?.toLowerCase();
  const decoder =
    encoding === "gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : undefined;
  if (decoder) {
    stream = res.pipe(decoder);
    res.on("error", (e) => decoder.destroy(e));
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const noBody = status === 204 || status === 205 || status === 304 || status < 200;
  const response = new Response(noBody ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), {
    status: status < 200 ? 502 : status,
    statusText: res.statusMessage,
    headers,
  });
  // A Response made by hand has an empty url; callers read the address after redirects from it.
  Object.defineProperty(response, "url", { value: url.toString() });
  return response;
}
