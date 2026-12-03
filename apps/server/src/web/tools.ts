import { ApiError, webTools } from "@turnpanel/api";
import type { z } from "zod";
import type { ToolRegistry } from "../registry/registry.js";
import type { WebFetcher } from "./fetch.js";
import { PROVIDER_LABELS, type WebAccount, type WebSearch } from "./search.js";
import type { WebSettingsStore } from "./settings.js";

export interface WebToolsDeps {
  search: WebSearch;
  fetcher: WebFetcher;
  settings: WebSettingsStore;
  account: WebAccount;
}

function spaceOf(spaceId: string | undefined): string {
  if (!spaceId) throw new ApiError("invalid_input", "This tool works on a space. Say which one.");
  return spaceId;
}

export function registerWebTools(registry: ToolRegistry, deps: WebToolsDeps): void {
  const { search, fetcher, settings, account } = deps;

  const view = (spaceId: string): z.infer<typeof webTools.webSettingsGet.output> => {
    const own = settings.space(spaceId);
    const ws = settings.workspace();
    const readout = account.webSearch();
    return {
      effective: { provider: search.resolve(spaceId).provider, source: own ? "space" : "workspace" },
      space: own
        ? { provider: own.provider, hasCredential: settings.spaceHasCredential(spaceId, own.secretId) }
        : null,
      workspace: {
        provider: ws.provider,
        hasCredential: settings.workspaceHasCredential(ws.provider),
        allowedSpaces: ws.allowedSpaces,
      },
      turnpanel: readout.available ? { available: true } : { available: false, reason: readout.reason },
      providers: [
        { id: "turnpanel", label: PROVIDER_LABELS.turnpanel, needsCredential: false },
        ...webTools.BYOK_SEARCH_PROVIDERS.map((p) => ({
          id: `byok:${p}`,
          label: PROVIDER_LABELS[p],
          needsCredential: true,
        })),
        { id: "none", label: "None", needsCredential: false },
      ],
    };
  };

  // With no provider the tool isn't listed at all, so no agent tries it (web.md §2). Without a space
  // (the workspace-wide MCP listing) it stays listed: whether it works depends on the space.
  registry.implement(webTools.webSearch, (input, ctx) => search.search(spaceOf(ctx.spaceId), input), {
    listedWhen: (_p, spaceId) => (spaceId ? search.available(spaceId) : true),
  });

  registry.implement(webTools.webFetch, (input) => fetcher.fetchPage(input));

  registry.implement(webTools.webSettingsGet, (_input, ctx) => view(spaceOf(ctx.spaceId)));

  registry.implement(webTools.webSettingsSet, (input, ctx) => {
    const spaceId = spaceOf(ctx.spaceId);
    settings.setSpace(spaceId, input.provider, input.credential, ctx.principal.personId ?? "unknown");
    return view(spaceId);
  });

  registry.implement(webTools.webDefaultsSet, (input, ctx) => {
    settings.setWorkspace({
      provider: input.provider,
      allowedSpaces: input.allowedSpaces,
      credential: input.credential,
      by: ctx.principal.personId ?? "unknown",
    });
    return {
      provider: input.provider,
      hasCredential: settings.workspaceHasCredential(input.provider),
      allowedSpaces: input.allowedSpaces,
    };
  });
}
