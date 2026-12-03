import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import { WebFetcher } from "./fetch.js";
import { createSafeFetch, type SafeFetchOptions } from "./safe-fetch.js";
import { type WebAccount, WebSearch } from "./search.js";
import { WebSettingsStore } from "./settings.js";
import type { WebToolsDeps } from "./tools.js";

export { isSpecialAddress } from "./addresses.js";
export { WebFetcher } from "./fetch.js";
export { createSafeFetch, type Resolver, type SafeFetchOptions, systemResolver } from "./safe-fetch.js";
export { type WebAccount, WebSearch, type WebSearchReadout } from "./search.js";
export { WebSettingsStore } from "./settings.js";
export { registerWebTools, type WebToolsDeps } from "./tools.js";

export interface CreateWebOptions {
  config: () => ServerConfig;
  account: WebAccount;
  addon: AddonClient;
  settings: ConstructorParameters<typeof WebSettingsStore>[0];
  /** Hosts a space's network policy lets web.fetch reach although they are private. Default: none. */
  allowPrivateHost?: (host: string) => boolean;
  /** Tests: DNS, address rewriting and the provider fetch. */
  safeFetch?: SafeFetchOptions;
  fetch?: typeof fetch;
}

/** Builds the pieces of web.search and web.fetch; `registerWebTools` puts them in the registry. */
export function createWeb(
  o: CreateWebOptions,
): WebToolsDeps & { safeFetch: ReturnType<typeof createSafeFetch> } {
  const settings = new WebSettingsStore(o.settings);
  const safeFetch = createSafeFetch({ allowHost: o.allowPrivateHost, ...o.safeFetch });
  return {
    settings,
    account: o.account,
    safeFetch,
    fetcher: new WebFetcher({ fetch: safeFetch }),
    search: new WebSearch({
      config: o.config,
      account: o.account,
      addon: o.addon,
      settings,
      fetch: o.fetch,
    }),
  };
}
