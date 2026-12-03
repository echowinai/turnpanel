import { ApiError } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import { quantisationOf } from "./gguf.js";

/**
 * The model catalogue: Hugging Face search and GGUF file listing (config-and-air-gap.md §2). Every call goes
 * through `endpoint("modelCatalogue")`, so air-gapped mode and the off switch apply in one place.
 */

export interface CatalogueEntry {
  repo: string;
  downloads?: number;
  likes?: number;
  updatedAt?: string;
  tags: string[];
}

export interface RepoFile {
  path: string;
  bytes: number;
  /** SHA-256 the repository gives for the file (Hugging Face's LFS object id), when it gives one. */
  sha256?: string;
}

/** One downloadable model in a repository: a file, or the shards of a split model, plus a vision projector. */
export interface CatalogueModel {
  name: string;
  files: RepoFile[];
  mmproj?: RepoFile;
  bytes: number;
  quantisation?: string;
  /** True when every file has a checksum, so the download can be verified. */
  verifiable: boolean;
}

export interface CatalogueOptions {
  config: () => ServerConfig;
  fetch?: typeof fetch;
  /** A Hugging Face access token for gated repositories; not needed for public ones. */
  token?: () => Promise<string | undefined>;
}

const SHARD = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

export class Catalogue {
  private readonly fetcher: typeof fetch;

  constructor(private readonly o: CatalogueOptions) {
    this.fetcher = o.fetch ?? fetch;
  }

  /** The base address, or the plain reason it is off. */
  base(): string {
    const answer = endpoint("modelCatalogue", this.o.config());
    if ("url" in answer) return answer.url.replace(/\/+$/, "");
    if (answer.off === "air_gap") {
      throw new ApiError(
        "unavailable_in_air_gap",
        "The model catalogue needs the internet, and this organization is air-gapped. Import a model file from the node instead.",
      );
    }
    throw new ApiError(
      "unavailable",
      "The model catalogue is switched off. Import a model file from the node instead.",
    );
  }

  async headers(): Promise<Record<string, string>> {
    const token = await this.o.token?.();
    return {
      accept: "application/json",
      "user-agent": "turnpanel-model-manager",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private async json(url: string): Promise<{ body: unknown; next?: string }> {
    let res: Response;
    try {
      res = await this.fetcher(url, { headers: await this.headers(), signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new ApiError(
        "unavailable",
        `Couldn't reach the model catalogue: ${(err as Error).message}. Check the connection and try again.`,
      );
    }
    if (res.status === 404)
      throw new ApiError("not_found", "The catalogue has no such repository. Check the name (owner/name).");
    if (res.status === 401 || res.status === 403) {
      throw new ApiError(
        "forbidden",
        "That repository needs a Hugging Face access token, which isn't set up on this organization.",
      );
    }
    if (!res.ok)
      throw new ApiError("unavailable", `The model catalogue answered ${res.status}. Try again in a moment.`);
    const link = res.headers.get("link");
    const next = link ? /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] : undefined;
    return { body: await res.json(), next };
  }

  async search(query: string, limit = 20): Promise<CatalogueEntry[]> {
    const url = `${this.base()}/api/models?search=${encodeURIComponent(query)}&filter=gguf&sort=downloads&direction=-1&limit=${limit}`;
    const { body } = await this.json(url);
    if (!Array.isArray(body)) return [];
    return body.flatMap((m: Record<string, unknown>) => {
      const repo = typeof m.id === "string" ? m.id : typeof m.modelId === "string" ? m.modelId : undefined;
      if (!repo) return [];
      return [
        {
          repo,
          downloads: typeof m.downloads === "number" ? m.downloads : undefined,
          likes: typeof m.likes === "number" ? m.likes : undefined,
          updatedAt: typeof m.lastModified === "string" ? m.lastModified : undefined,
          tags: Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === "string") : [],
        },
      ];
    });
  }

  /** Every file in the repository's main branch. */
  async tree(repo: string): Promise<RepoFile[]> {
    let url: string | undefined = `${this.base()}/api/models/${repo}/tree/main?recursive=true`;
    const files: RepoFile[] = [];
    for (let page = 0; url && page < 20; page++) {
      const { body, next } = await this.json(url);
      if (Array.isArray(body)) {
        for (const e of body as Record<string, unknown>[]) {
          if (e.type !== "file" || typeof e.path !== "string") continue;
          const lfs = e.lfs as { oid?: string; size?: number } | undefined;
          files.push({
            path: e.path,
            bytes: typeof lfs?.size === "number" ? lfs.size : typeof e.size === "number" ? e.size : 0,
            sha256:
              typeof lfs?.oid === "string" && /^[0-9a-f]{64}$/i.test(lfs.oid)
                ? lfs.oid.toLowerCase()
                : undefined,
          });
        }
      }
      url = next;
    }
    return files;
  }

  /** The GGUF models in a repository, with split models grouped and vision projectors attached. */
  async models(repo: string): Promise<CatalogueModel[]> {
    return groupModels(await this.tree(repo));
  }

  /** The address a file is fetched from; resumable with a Range header. */
  fileUrl(repo: string, path: string): string {
    return `${this.base()}/${repo}/resolve/main/${path.split("/").map(encodeURIComponent).join("/")}?download=true`;
  }
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Pure grouping so it can be tested against listings without a network. */
export function groupModels(files: RepoFile[]): CatalogueModel[] {
  const ggufs = files.filter((f) => f.path.toLowerCase().endsWith(".gguf"));
  const projectors = ggufs.filter((f) => baseOf(f.path).toLowerCase().includes("mmproj"));
  const weights = ggufs.filter((f) => !baseOf(f.path).toLowerCase().includes("mmproj"));

  const groups = new Map<string, RepoFile[]>();
  for (const f of weights) {
    const m = SHARD.exec(baseOf(f.path));
    const key = m ? `${dirOf(f.path)}/${m[1]}` : f.path;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }

  const models: CatalogueModel[] = [];
  for (const [key, parts] of groups) {
    parts.sort((a, b) => a.path.localeCompare(b.path));
    const first = parts[0] as RepoFile;
    const shard = SHARD.exec(baseOf(first.path));
    const name = shard ? (shard[1] as string) : baseOf(key).replace(/\.gguf$/i, "");
    const dir = dirOf(first.path);
    // Prefer a projector in the same folder, then F16 or BF16 over smaller ones, then anything.
    const near = projectors.filter((p) => dirOf(p.path) === dir);
    const pool = near.length > 0 ? near : projectors;
    const mmproj = pool.find((p) => /bf16|f16/i.test(baseOf(p.path))) ?? pool[0];
    models.push({
      name,
      files: parts,
      mmproj,
      bytes: parts.reduce((s, p) => s + p.bytes, 0) + (mmproj?.bytes ?? 0),
      quantisation: quantisationOf(name),
      verifiable: parts.every((p) => p.sha256) && (!mmproj || Boolean(mmproj.sha256)),
    });
  }
  return models.sort((a, b) => a.bytes - b.bytes);
}

/** A model name safe to use as a folder and as the engine's model id. */
export function safeModelName(raw: string): string {
  const cleaned = raw
    .replace(/\.gguf$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned.slice(0, 120) || "model";
}
