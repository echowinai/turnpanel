import { afterEach, describe, expect, it } from "vitest";
import {
  ADDON_PUBLIC_KEYS,
  BASE_IMAGE_PUBLIC_KEYS,
  endpoint,
  isOfficialAddonBuild,
  MARKETPLACE_PUBLIC_KEYS,
  setAddonManifest,
  setAddonPublicKeys,
  setBaseImagePublicKeys,
  setMarketplacePublicKeys,
  setReleasesBase,
} from "./endpoints.js";
import { loadServerConfig } from "./load.js";
import { applyOfficialBuild } from "./official.js";

const config = () => loadServerConfig({ env: {}, platform: "linux", home: "/home/sam-example" });

afterEach(() => {
  setAddonManifest(undefined);
  setAddonPublicKeys([]);
  setMarketplacePublicKeys([]);
  setBaseImagePublicKeys([]);
  setReleasesBase(undefined);
});

describe("applyOfficialBuild", () => {
  it("sets nothing in a build from source, where no generated module exists", async () => {
    expect(await applyOfficialBuild()).toBe(false);
    expect(isOfficialAddonBuild()).toBe(false);
    expect(ADDON_PUBLIC_KEYS).toEqual([]);
  });

  it("sets the manifest address and both key lists from a generated module", async () => {
    const official = await applyOfficialBuild(async () => ({
      addonManifestBase: "https://addon.example.org/manifests",
      addonPublicKeys: [{ keyId: "a1", publicKey: "AAAA" }],
      marketplacePublicKeys: [{ keyId: "m1", publicKey: "BBBB" }],
    }));
    expect(official).toBe(true);
    expect(endpoint("addonManifest", config())).toEqual({ url: "https://addon.example.org/manifests" });
    expect(ADDON_PUBLIC_KEYS).toEqual([{ keyId: "a1", publicKey: "AAAA" }]);
    expect(MARKETPLACE_PUBLIC_KEYS).toEqual([{ keyId: "m1", publicKey: "BBBB" }]);
  });

  it("derives the update channel, base image and add-on addresses from the releases base", async () => {
    expect(endpoint("updates", config())).toEqual({ off: "not_configured" });
    expect(endpoint("baseImage", config())).toEqual({ off: "not_configured" });
    const official = await applyOfficialBuild(async () => ({
      releasesBase: "https://releases.example.org/v2/",
      baseImagePublicKeys: [{ keyId: "r1", publicKey: "CCCC" }],
    }));
    expect(official).toBe(true);
    expect(endpoint("updates", config())).toEqual({ url: "https://releases.example.org/v2/desktop" });
    expect(endpoint("serverUpdates", config())).toEqual({ url: "https://releases.example.org/v2/server" });
    expect(endpoint("baseImage", config())).toEqual({ url: "https://releases.example.org/v2/base-images" });
    expect(endpoint("addonManifest", config())).toEqual({ url: "https://releases.example.org/v2/addon" });
    expect(BASE_IMAGE_PUBLIC_KEYS).toEqual([{ keyId: "r1", publicKey: "CCCC" }]);
  });

  it("lets an explicit add-on base win over the releases base", async () => {
    await applyOfficialBuild(async () => ({
      releasesBase: "https://releases.example.org/v2",
      addonManifestBase: "https://addon.example.org/m",
    }));
    expect(endpoint("addonManifest", config())).toEqual({ url: "https://addon.example.org/m" });
  });

  it("keeps update checks off when switched off, even with a releases base", async () => {
    await applyOfficialBuild(async () => ({ releasesBase: "https://releases.example.org/v2" }));
    const off = loadServerConfig({
      env: { TURNPANEL_UPDATE_CHECKS: "off" },
      platform: "linux",
      home: "/home/sam-example",
    });
    expect(endpoint("updates", off)).toEqual({ off: "switched_off" });
    expect(endpoint("serverUpdates", off)).toEqual({ off: "switched_off" });
  });

  it("knows a Linux install from its systemd unit, and nothing else", () => {
    const at = (install?: string) =>
      loadServerConfig({
        env: install ? { TURNPANEL_INSTALL: install } : {},
        platform: "linux",
        home: "/home/sam-example",
      }).install;
    expect(at("system")).toBe("system");
    expect(at("user")).toBe("user");
    expect(at("sysext")).toBe("sysext");
    expect(at("root")).toBeUndefined();
    expect(at()).toBeUndefined();
  });
});
