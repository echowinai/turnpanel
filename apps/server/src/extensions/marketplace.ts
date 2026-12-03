import { ApiError, accountTools } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import { EXTENSION_LIMITS, type MarketplaceListing, marketplacePage } from "@turnpanel/extension-contract";
import type { AddonClient } from "../addon/client.js";

const { ADDON_MISSING } = accountTools;

const TIMEOUT_MS = 30_000;
/** A package plus its tar and gzip overhead. */
const MAX_DOWNLOAD = EXTENSION_LIMITS.packageBytes + 2 * 1024 * 1024;

export type Fetch = typeof fetch;

/** Reads a response body, stopping at `max` bytes so a hostile server can't fill memory. */
export async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max)
    throw new ApiError(
      "invalid_input",
      `That download is larger than ${max} bytes, which is more than a package may be.`,
    );
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > max)
      throw new ApiError(
        "invalid_input",
        `That download is larger than ${max} bytes, which is more than a package may be.`,
      );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * The extension marketplace (extensions.md §3). The default one is TurnPanel's, reached only through the add-on
 * (addon.md §8); a custom marketplace URL (the `marketplace` setting) is called directly through the config
 * module. Both serve the same read API.
 */
export class MarketplaceClient {
  constructor(
    private readonly config: ServerConfig,
    private readonly addon: AddonClient | undefined,
    private readonly doFetch: Fetch = fetch,
  ) {}

  /** Where listings come from, or the reason the marketplace can't be used, in plain words. */
  available():
    | { url: string }
    | { addon: true }
    | { reason: string; code: "unavailable_in_air_gap" | "unavailable" } {
    const answer = endpoint("marketplace", this.config);
    if ("url" in answer) return { url: answer.url.replace(/\/+$/, "") };
    if (answer.off === "air_gap") {
      return {
        code: "unavailable_in_air_gap",
        reason:
          "This organization is air-gapped, so the marketplace is off. Install from a file or the organization catalogue.",
      };
    }
    if (answer.off === "not_configured") {
      if (this.addon?.has("marketplace")) return { addon: true };
      const why = this.addon?.presence() === "down" ? this.addon.missing().message : ADDON_MISSING;
      return {
        code: "unavailable",
        reason: `${why} Install from a file or the organization catalogue, or set a custom marketplace address.`,
      };
    }
    return {
      code: "unavailable",
      reason:
        "The marketplace is switched off for this organization. Install from a file or the organization catalogue.",
    };
  }

  /** Reads one path of the marketplace's read API (`extensions?q=`, `extensions/<id>/<version>/package`). */
  private async get(path: string, max: number): Promise<Uint8Array> {
    const where = this.available();
    if ("reason" in where) throw new ApiError(where.code, where.reason);
    let res: Response;
    try {
      res =
        "addon" in where
          ? await (this.addon as AddonClient).marketplace(path, AbortSignal.timeout(TIMEOUT_MS))
          : await this.doFetch(`${where.url}/${path}`, {
              signal: AbortSignal.timeout(TIMEOUT_MS),
              redirect: "follow",
            });
    } catch (err) {
      if (err instanceof ApiError && err.code === "not_found")
        throw new ApiError("not_found", "The marketplace has no such extension.");
      if (err instanceof ApiError) throw err;
      throw new ApiError(
        "unavailable",
        `The marketplace couldn't be reached (${(err as Error).message}). Try again, or install from a file.`,
      );
    }
    if (res.status === 404) throw new ApiError("not_found", "The marketplace has no such extension.");
    if (!res.ok)
      throw new ApiError(
        "unavailable",
        `The marketplace answered ${res.status}. Try again later, or install from a file.`,
      );
    return readLimited(res, max);
  }

  async list(query?: string): Promise<{ items: MarketplaceListing[] }> {
    const q = query ? `?q=${encodeURIComponent(query)}` : "";
    const bytes = await this.get(`extensions${q}`, 2 * 1024 * 1024);
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      throw new ApiError(
        "unavailable",
        "The marketplace sent something that isn't a listing. Try again later.",
      );
    }
    const page = marketplacePage.safeParse(json);
    if (page.success) return page.data;
    // One bad listing shouldn't hide the rest.
    const items = ((json as { items?: unknown[] })?.items ?? []).flatMap((i) => {
      const one = marketplacePage.shape.items.element.safeParse(i);
      return one.success ? [one.data] : [];
    });
    return { items };
  }

  download(extensionId: string, version?: string): Promise<Uint8Array> {
    return this.get(
      `extensions/${encodeURIComponent(extensionId)}/${encodeURIComponent(version ?? "latest")}/package`,
      MAX_DOWNLOAD,
    );
  }
}

/** Hosts a space admin may not point a download at: this machine and private networks. */
function isInternalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal"))
    return true;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
}

/** Downloads a package from an address a person gave. Https only, and never an internal address. */
export async function downloadFromUrl(url: string, doFetch: Fetch = fetch): Promise<Uint8Array> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new ApiError(
      "invalid_input",
      "Only https addresses can be used to install an extension. Use a file for anything else.",
    );
  }
  if (isInternalHost(parsed.hostname)) {
    throw new ApiError(
      "invalid_input",
      "That address is on this machine or a private network. Download the package and install it from a file instead.",
    );
  }
  let res: Response;
  try {
    res = await doFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  } catch (err) {
    throw new ApiError("unavailable", `${parsed.hostname} couldn't be reached (${(err as Error).message}).`);
  }
  if (!res.ok) throw new ApiError("unavailable", `${parsed.hostname} answered ${res.status}.`);
  return readLimited(res, MAX_DOWNLOAD);
}
