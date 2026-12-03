import {
  setAddonManifest,
  setAddonPublicKeys,
  setBaseImagePublicKeys,
  setBaseImageVersion,
  setMarketplacePublicKeys,
  setReleasesBase,
  setWebsiteBase,
} from "./endpoints.js";

/**
 * What an official build sets at build time (addon.md §2.1). The release workflow writes
 * `official.generated.ts` from CI secrets with `scripts/write-official-build.mjs`; the file is git-ignored and
 * never committed, so a build from source has none and sets nothing.
 */
export interface OfficialBuild {
  /**
   * Where this build's releases are published (distribution.md section 4): the update channel is
   * `<base>/desktop/<channel>.json`, base images are under `<base>/base-images`, the add-on's manifests under
   * `<base>/addon` unless `addonManifestBase` says otherwise.
   */
  releasesBase?: string;
  /** Immutable base image selected by this app release. */
  baseImageVersion?: string;
  /** Where the add-on's signed manifests are: `<base>/<os>-<arch>.json`. Defaults to `<releasesBase>/addon`. */
  addonManifestBase?: string;
  addonPublicKeys?: readonly { keyId: string; publicKey: string }[];
  /** The keys base image manifests are signed with (base-image.md section 5). */
  baseImagePublicKeys?: readonly { keyId: string; publicKey: string }[];
  marketplacePublicKeys?: readonly { keyId: string; publicKey: string }[];
  /** TurnPanel's website, for links to its pages (TurnPanel Server and Cloud from Personal's People pages). */
  websiteBase?: string;
}

/**
 * The generated module is imported by a specifier the compiler can't see, so `tsc -b` neither needs the file
 * nor fails without it. When it exists it is a normal source file and compiles to `dist/official.generated.js`
 * beside this one; when it doesn't, the import fails with "module not found" and nothing is set.
 */
async function loadGenerated(): Promise<OfficialBuild | undefined> {
  const specifier = "./official.generated.js";
  try {
    const mod = (await import(specifier)) as { default?: OfficialBuild; OFFICIAL_BUILD?: OfficialBuild };
    return mod.OFFICIAL_BUILD ?? mod.default;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string }).code;
    const notFound =
      code === "ERR_MODULE_NOT_FOUND" ||
      code === "MODULE_NOT_FOUND" ||
      /Failed to load url|Cannot find module|Failed to resolve import/.test(message);
    // Only "the file isn't there" is expected; a broken generated file must not be silently ignored.
    if (notFound && message.includes("official.generated")) return undefined;
    throw err;
  }
}

/**
 * Applies the official build's settings: the releases base, the add-on's manifest address and signing keys, the base
 * image and marketplace signing keys. Called once at server start, before anything reads the endpoints. Returns whether this is an
 * official build. `load` is for tests.
 */
export async function applyOfficialBuild(
  load: () => Promise<OfficialBuild | undefined> = loadGenerated,
): Promise<boolean> {
  const build = await load();
  if (!build) return false;
  if (build.releasesBase) setReleasesBase(build.releasesBase);
  const addonBase =
    build.addonManifestBase ??
    (build.releasesBase ? `${build.releasesBase.replace(/\/+$/, "")}/addon` : undefined);
  if (addonBase) setAddonManifest(addonBase);
  setBaseImageVersion(build.baseImageVersion);
  if (build.baseImagePublicKeys) setBaseImagePublicKeys(build.baseImagePublicKeys);
  if (build.addonPublicKeys) setAddonPublicKeys(build.addonPublicKeys);
  if (build.marketplacePublicKeys) setMarketplacePublicKeys(build.marketplacePublicKeys);
  if (build.websiteBase) setWebsiteBase(build.websiteBase);
  return addonBase !== undefined;
}
