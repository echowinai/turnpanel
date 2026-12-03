import { endpoint, type ServerConfig } from "@turnpanel/config";

/** Publishes the TXT record an ACME DNS-01 challenge asks for. Other DNS hosts add an implementation of this. */
export interface DnsProvider {
  setTxt(name: string, value: string): Promise<void>;
  removeTxt(name: string, value: string): Promise<void>;
}

export interface CloudflareDnsOptions {
  config: ServerConfig;
  /** A token with DNS edit rights on the zone only. */
  apiToken: string;
  fetch?: typeof fetch;
}

interface CloudflareReply<T> {
  success: boolean;
  errors?: { message: string }[];
  result: T;
}

export function createCloudflareDns(opts: CloudflareDnsOptions): DnsProvider {
  const doFetch = opts.fetch ?? fetch;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    // Resolved on every call so switching on air-gapped mode takes effect at once.
    const base = endpoint("cloudflareDns", opts.config);
    if (!("url" in base)) {
      throw new Error(
        "Cloudflare DNS is switched off because the server is air-gapped. Use HTTP-01, or provide the certificate yourself.",
      );
    }
    const res = await doFetch(`${base.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${opts.apiToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => undefined)) as CloudflareReply<T> | undefined;
    if (!res.ok || !json?.success) {
      const why = json?.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new Error(
        `Cloudflare refused the DNS request (${why}). Check that the API token can edit DNS for this domain.`,
      );
    }
    return json.result;
  }

  /** The zone is the longest suffix of the name that Cloudflare hosts. */
  async function zoneFor(name: string): Promise<string> {
    const labels = name.split(".");
    for (let i = 0; i <= labels.length - 2; i++) {
      const candidate = labels.slice(i).join(".");
      const zones = await call<{ id: string }[]>("GET", `/zones?name=${encodeURIComponent(candidate)}`);
      if (zones[0]) return zones[0].id;
    }
    throw new Error(
      `Cloudflare has no zone for ${name} that this token can see. Check the token's zone access.`,
    );
  }

  return {
    async setTxt(name, value) {
      const zone = await zoneFor(name);
      await call("POST", `/zones/${zone}/dns_records`, { type: "TXT", name, content: value, ttl: 60 });
    },
    async removeTxt(name, value) {
      const zone = await zoneFor(name);
      const records = await call<{ id: string }[]>(
        "GET",
        `/zones/${zone}/dns_records?type=TXT&name=${encodeURIComponent(name)}&content=${encodeURIComponent(value)}`,
      );
      for (const r of records) await call("DELETE", `/zones/${zone}/dns_records/${r.id}`);
    },
  };
}
