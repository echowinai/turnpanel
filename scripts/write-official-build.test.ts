import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script with no types
import { renderOfficialBuild } from "./write-official-build.mjs";

const env = {
  TURNPANEL_ADDON_MANIFEST_BASE: "https://addon.example.org/manifests/",
  TURNPANEL_ADDON_PUBLIC_KEYS: JSON.stringify([{ keyId: "a1", publicKey: "AAAA" }]),
};

describe("write-official-build", () => {
  it("renders a module with the manifest base (no trailing slash) and the keys", () => {
    const source = renderOfficialBuild({
      ...env,
      TURNPANEL_MARKETPLACE_PUBLIC_KEYS: JSON.stringify([{ keyId: "m1", publicKey: "BBBB" }]),
    });
    expect(source).toContain('"addonManifestBase": "https://addon.example.org/manifests"');
    expect(source).toContain('"keyId": "a1"');
    expect(source).toContain('"keyId": "m1"');
    expect(source).toContain("export const OFFICIAL_BUILD");
  });

  it("derives the add-on base from the releases base and carries base image keys", () => {
    const source = renderOfficialBuild({
      TURNPANEL_RELEASES_BASE: "https://releases.example.org/v2/",
      TURNPANEL_ADDON_PUBLIC_KEYS: env.TURNPANEL_ADDON_PUBLIC_KEYS,
      TURNPANEL_BASE_IMAGE_PUBLIC_KEYS: env.TURNPANEL_ADDON_PUBLIC_KEYS,
    });
    expect(source).toContain('"releasesBase": "https://releases.example.org/v2"');
    expect(source).toContain('"addonManifestBase": "https://releases.example.org/v2/addon"');
    expect(source).toMatch(/"baseImagePublicKeys": \[\s*\{\s*"keyId": "a1"/);
    expect(() => renderOfficialBuild({ ...env, TURNPANEL_RELEASES_BASE: "http://x.example.org" })).toThrow(
      /https/,
    );
  });

  it("carries and validates the immutable base image pin", () => {
    expect(renderOfficialBuild({ ...env, TURNPANEL_BASE_IMAGE_VERSION: "base-2026.11.5" })).toContain(
      '"baseImageVersion": "base-2026.11.5"',
    );
    expect(() => renderOfficialBuild({ ...env, TURNPANEL_BASE_IMAGE_VERSION: "latest" })).toThrow(
      /base image version/,
    );
  });

  it("fails loudly on a missing base, a non-https base, or missing or malformed keys", () => {
    expect(() => renderOfficialBuild({})).toThrow(/MANIFEST_BASE is not set/);
    expect(() =>
      renderOfficialBuild({ ...env, TURNPANEL_ADDON_MANIFEST_BASE: "http://x.example.org" }),
    ).toThrow(/https/);
    expect(() => renderOfficialBuild({ ...env, TURNPANEL_ADDON_PUBLIC_KEYS: undefined })).toThrow(/not set/);
    expect(() => renderOfficialBuild({ ...env, TURNPANEL_ADDON_PUBLIC_KEYS: "[]" })).toThrow(/at least one/);
    expect(() => renderOfficialBuild({ ...env, TURNPANEL_ADDON_PUBLIC_KEYS: "nope" })).toThrow(/valid JSON/);
    expect(() =>
      renderOfficialBuild({ ...env, TURNPANEL_ADDON_PUBLIC_KEYS: JSON.stringify([{ keyId: "a" }]) }),
    ).toThrow(/needs a keyId and a publicKey/);
  });
});
