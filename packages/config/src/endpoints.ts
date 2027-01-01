import type { ServerConfig } from "./load.js";

/**
 * Every call TurnPanel itself makes outside the workspace (config-and-air-gap.md §2).
 * Core holds no TurnPanel host name at all, not even here: everything that talks to TurnPanel's own services
 * goes through the TurnPanel add-on (addon.md), whose manifest address official builds set at build time.
 */

export const ENDPOINTS = {
  /**
   * Where the desktop app's release channel manifests are: `<url>/<channel>.json`. No default here: official builds
   * derive it from their releases base (`setReleasesBase`), and a build from source has no update channel.
   */
  updates: { url: undefined as string | undefined, needsAccount: false },
  /**
   * Where the Linux server's release channel manifests are: `<url>/<channel>.json`, naming a tarball per CPU with its
   * SHA-256 (distribution.md §4.2). Derived from the releases base like `updates`; none in a build from source.
   */
  serverUpdates: { url: undefined as string | undefined, needsAccount: false },
  containerRegistry: { url: "https://ghcr.io/echowinai/turnpanel", needsAccount: false },
  /**
   * Where the space base image's signed manifests are: `<url>/<version|latest>/manifest-<arch>.json`. No default
   * here: official builds derive it from their releases base, and a build from source takes images from a file.
   */
  baseImage: { url: undefined as string | undefined, needsAccount: false },
  modelCatalogue: { url: "https://huggingface.co", needsAccount: false },
  /**
   * A custom extension marketplace (the `marketplace` setting set to a URL). There is no default here: the
   * default marketplace is reached through the add-on (addon.md §8).
   */
  marketplace: { url: undefined as string | undefined, needsAccount: false },
  /**
   * Where the TurnPanel add-on's signed manifests are (addon.md §2): `<url>/<os>-<arch>.json`. Injected into
   * official builds only, through `setAddonManifest`; a build from source never downloads the add-on.
   */
  addonManifest: { url: undefined as string | undefined, needsAccount: false },
  /**
   * TurnPanel's website, for links to its pages (TurnPanel Server and Cloud, from Personal's People pages). No default
   * here: official builds set it through `setWebsiteBase`, and a build from source shows the words with no links.
   */
  website: { url: undefined as string | undefined, needsAccount: false },
  /** Default base URLs of the model providers a workspace can add keys for (models.md §1); an admin may override them per provider. */
  providerOpenAI: { url: "https://api.openai.com/v1", needsAccount: false },
  providerAnthropic: { url: "https://api.anthropic.com/v1", needsAccount: false },
  providerPollinations: { url: "https://text.pollinations.ai/v1", needsAccount: false },
  providerNvidia: { url: "https://integrate.api.nvidia.com/v1", needsAccount: false },
  providerGroq: { url: "https://api.groq.com/openai/v1", needsAccount: false },
  providerOpenRouter: { url: "https://openrouter.ai/api/v1", needsAccount: false },
  providerGoogle: { url: "https://generativelanguage.googleapis.com/v1beta/openai", needsAccount: false },
  /**
   * Claude's account usage (harnesses.md section 9): a person's Claude Code limits and their resets, read with the
   * Claude Code sign-in TurnPanel keeps for them. Undocumented by Anthropic, so a failure falls back to the CLI.
   */
  claudeUsage: { url: "https://api.anthropic.com/api/oauth/usage", needsAccount: false },
  /**
   * Claude's account profile (harnesses.md §6, "Account email"): the email of the Claude account a person's kept
   * Claude Code sign-in belongs to, for the Tools page and the Usage widget. Undocumented by Anthropic; a refusal
   * shows no email.
   */
  claudeProfile: { url: "https://api.anthropic.com/api/oauth/profile", needsAccount: false },
  /**
   * Claude Code's start-up call, which names the account a token belongs to even for a `setup-token` (inference only,
   * so the profile refuses it): the email for the Tools page and the Usage widget when the profile won't say
   * (harnesses.md §6, "Account email"). Undocumented by Anthropic; a refusal shows no email.
   */
  claudeBootstrap: { url: "https://api.anthropic.com/api/claude_cli/bootstrap", needsAccount: false },
  /**
   * Antigravity's account limits (harnesses.md section 9): Google's quota service for a person's Antigravity plan,
   * the gRPC method agy itself calls, read with the Antigravity sign-in TurnPanel keeps for them. Undocumented by
   * Google, so a failure only means no limits are shown.
   */
  antigravityQuota: {
    url: "https://aicode.googleapis.com/google.gca.aicode.v1alpha.PredictionService/FetchQuotaStatus",
    needsAccount: false,
  },
  /** Anthropic's Models API, for the Claude Code model picker with the person's kept sign-in (harnesses.md section 3). */
  claudeModels: { url: "https://api.anthropic.com/v1/models?limit=1000", needsAccount: false },
  /** Bring-your-own web search providers (web.md §2). SearXNG has no entry: its address is the admin's own. */
  searchBrave: { url: "https://api.search.brave.com/res/v1", needsAccount: false },
  searchTavily: { url: "https://api.tavily.com", needsAccount: false },
  searchExa: { url: "https://api.exa.ai", needsAccount: false },
  searchGemini: { url: "https://generativelanguage.googleapis.com/v1beta", needsAccount: false },
  /** Gemini Live, the voice agent's talker (voice.md section 4). The key is a workspace or space secret. */
  geminiLive: {
    url: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    needsAccount: false,
  },
  acme: { url: "https://acme-v02.api.letsencrypt.org/directory", needsAccount: false },
  /** GitHub's API, to learn who a person's GitHub token belongs to before keeping it (secrets.md §6). */
  githubApi: { url: "https://api.github.com", needsAccount: false },
  githubOAuth: { url: "https://github.com", needsAccount: false },
  githubAvatars: { url: "https://avatars.githubusercontent.com", needsAccount: false },
  /** DNS-01 challenges for ACME, when the domain's DNS is at Cloudflare (reaching.md §2). */
  cloudflareDns: { url: "https://api.cloudflare.com/client/v4", needsAccount: false },
  /**
   * Chrome for Testing's public downloads, for the browser of spaces on the host (Computer and local spaces,
   * browser.md section 1): `<url>/<version>/<platform>/chrome-<platform>.zip`, at the version and SHA-256 the server
   * pins. Off with `browser_download = off` or in air-gapped mode; a Chromium on the computer is used instead.
   */
  chromeForTesting: { url: "https://storage.googleapis.com/chrome-for-testing-public", needsAccount: false },
  /** Where an app's npm dependencies are installed from (apps.md §4). Off in air-gapped mode: apps then build only with what they bundle themselves. */
  npmRegistry: { url: "https://registry.npmjs.org", needsAccount: false },
  /**
   * A deployment's own telemetry collector (the `telemetry_collector` setting). There is no default here: official
   * builds deliver telemetry through the add-on (addon.md §9), and a build from source sends nothing.
   */
  telemetry: { url: undefined as string | undefined, needsAccount: false },
  /**
   * A deployment's own address for problem reports (the `support_reports` setting). There is no default here:
   * official builds send reports through the add-on (addon.md §9).
   */
  supportReports: { url: undefined as string | undefined, needsAccount: false },
} as const;

export type EndpointName = keyof typeof ENDPOINTS;

export type EndpointAnswer = { url: string } | { off: "air_gap" | "switched_off" | "not_configured" };

/** Official builds set the add-on's manifest address the same way (addon.md §2). */
let addonManifestUrl: string | undefined = ENDPOINTS.addonManifest.url;
export function setAddonManifest(url: string | undefined): void {
  addonManifestUrl = url;
}

/**
 * The releases base an official build publishes to (distribution.md section 4): the update channel manifests are at
 * `<base>/desktop/<channel>.json`, base images at `<base>/base-images`, and, unless the build names one, the add-on's
 * manifests at `<base>/addon`. Set by official builds through `setReleasesBase`; a build from source has none.
 */
let releasesBase: string | undefined;
let websiteBase: string | undefined;

/** TurnPanel's website, which official builds set (`OfficialBuild.websiteBase`). */
export function setWebsiteBase(url: string | undefined): void {
  websiteBase = url?.replace(/\/+$/, "");
}
export function setReleasesBase(url: string | undefined): void {
  releasesBase = url?.replace(/\/+$/, "");
}
export function getReleasesBase(): string | undefined {
  return releasesBase;
}

/** Whether this is an official build: one that set the add-on's manifest address. */
export function isOfficialAddonBuild(): boolean {
  return addonManifestUrl !== undefined;
}

/**
 * The public key the marketplace signs extension packages with (extensions.md §3). Keys are listed by
 * id so they can rotate; a package signed by a key not listed here shows as unsigned in the install plan.
 * Official builds set them at build time through `setMarketplacePublicKeys` (addon.md §2.1); Server Edition builds from source ship none, so only
 * file and catalogue installs work without a signature warning.
 */
export let MARKETPLACE_PUBLIC_KEYS: readonly { keyId: string; publicKey: string }[] = [];
export function setMarketplacePublicKeys(keys: readonly { keyId: string; publicKey: string }[]): void {
  MARKETPLACE_PUBLIC_KEYS = keys;
}

/**
 * The public keys the TurnPanel add-on is signed with (addon.md §2). The signature covers
 * `<version>:<sha256 of the binary>`. Listed by id so keys can rotate. Official builds set them at build time
 * through `setAddonPublicKeys`; a build from source has none, and then the add-on is never downloaded.
 */
export let ADDON_PUBLIC_KEYS: readonly { keyId: string; publicKey: string }[] = [];
export function setAddonPublicKeys(keys: readonly { keyId: string; publicKey: string }[]): void {
  ADDON_PUBLIC_KEYS = keys;
}

/**
 * The public keys base image manifests are signed with (base-image.md section 5). Same rules as the tunnel's: a
 * build from source ships none, so images come from a file (`base_image`) or `<data>/images/`.
 */
export let BASE_IMAGE_PUBLIC_KEYS: readonly { keyId: string; publicKey: string }[] = [];
export function setBaseImagePublicKeys(keys: readonly { keyId: string; publicKey: string }[]): void {
  BASE_IMAGE_PUBLIC_KEYS = keys;
}

/** Whether an outside call may be made now, and where to. Callers must not build outside URLs themselves. */
export function endpoint(name: EndpointName, config: ServerConfig): EndpointAnswer {
  const v = config.values;
  if (v.airGap) return { off: "air_gap" };
  switch (name) {
    case "githubApi":
      return {
        url:
          v.githubHost && v.githubHost !== "github.com"
            ? `https://${v.githubHost}/api/v3`
            : ENDPOINTS.githubApi.url,
      };
    case "githubAvatars":
      return {
        url:
          v.githubHost && v.githubHost !== "github.com"
            ? `https://${v.githubHost}`
            : ENDPOINTS.githubAvatars.url,
      };
    case "githubOAuth":
      return { url: `https://${v.githubHost ?? "github.com"}` };
    case "updates":
      if (v.updateChecks === false) return { off: "switched_off" };
      return releasesBase ? { url: `${releasesBase}/desktop` } : { off: "not_configured" };
    case "serverUpdates":
      if (v.updateChecks === false) return { off: "switched_off" };
      return releasesBase ? { url: `${releasesBase}/server` } : { off: "not_configured" };
    case "baseImage":
      return releasesBase ? { url: `${releasesBase}/base-images` } : { off: "not_configured" };
    case "website":
      return websiteBase ? { url: websiteBase } : { off: "not_configured" };
    case "chromeForTesting":
      return v.browserDownload === false ? { off: "switched_off" } : { url: ENDPOINTS[name].url };
    case "containerRegistry":
      return v.updateChecks === false ? { off: "switched_off" } : { url: ENDPOINTS[name].url };
    case "marketplace": {
      // "on" means the default marketplace, which only the add-on reaches: core has no address for it.
      const m = v.marketplace ?? "on";
      if (m === "off") return { off: "switched_off" };
      return m === "on" ? { off: "not_configured" } : { url: m };
    }
    case "addonManifest":
      return addonManifestUrl ? { url: addonManifestUrl } : { off: "not_configured" };
    case "supportReports": {
      // A deployment's own address; the add-on is the default destination (addon.md §9).
      const chosen = v.supportReports;
      if (chosen === "off") return { off: "switched_off" };
      return chosen ? { url: chosen } : { off: "not_configured" };
    }
    case "telemetry":
      if (!v.telemetry || config.doNotTrack) return { off: "switched_off" };
      // A deployment's own collector; the add-on is the default destination (addon.md §9).
      return v.telemetryCollector ? { url: v.telemetryCollector } : { off: "not_configured" };
    default: {
      const url = ENDPOINTS[name].url;
      return url ? { url } : { off: "not_configured" };
    }
  }
}

/** Image selected by this app release; source builds follow latest. */
export let BASE_IMAGE_VERSION: string | undefined;
export function setBaseImageVersion(version: string | undefined): void {
  BASE_IMAGE_VERSION = version;
}
