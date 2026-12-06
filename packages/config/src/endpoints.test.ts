import { afterEach, describe, expect, it } from "vitest";
import {
  ADDON_PUBLIC_KEYS,
  ENDPOINTS,
  endpoint,
  isOfficialAddonBuild,
  MARKETPLACE_PUBLIC_KEYS,
  setAddonManifest,
  setAddonPublicKeys,
} from "./endpoints.js";
import { loadServerConfig } from "./load.js";

const config = (env: Record<string, string> = {}) =>
  loadServerConfig({ env, platform: "linux", home: "/home/sam-example" });

afterEach(() => {
  setAddonManifest(undefined);
  setAddonPublicKeys([]);
});

describe("the marketplace endpoint", () => {
  it("has no address of its own by default (the add-on reaches it), can be switched off, can be a custom catalogue, and is off in air-gapped mode", () => {
    expect(endpoint("marketplace", config())).toEqual({ off: "not_configured" });
    expect(endpoint("marketplace", config({ TURNPANEL_MARKETPLACE: "off" }))).toEqual({
      off: "switched_off",
    });
    expect(
      endpoint("marketplace", config({ TURNPANEL_MARKETPLACE: "https://catalogue.example.org/v2" })),
    ).toEqual({
      url: "https://catalogue.example.org/v2",
    });
    expect(endpoint("marketplace", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });

  it("lists the keys marketplace packages are verified with, by id", () => {
    for (const key of MARKETPLACE_PUBLIC_KEYS) expect(key.keyId.length).toBeGreaterThan(0);
  });
});

describe("the support reports endpoint", () => {
  it("is off unless a deployment names a URL (official builds send through the add-on)", () => {
    expect(endpoint("supportReports", config())).toEqual({ off: "not_configured" });
    expect(
      endpoint("supportReports", config({ TURNPANEL_SUPPORT_REPORTS: "https://support.example.org/in" })),
    ).toEqual({
      url: "https://support.example.org/in",
    });
  });

  it("can be switched off, and never answers in air-gapped mode", () => {
    expect(endpoint("supportReports", config({ TURNPANEL_SUPPORT_REPORTS: "off" }))).toEqual({
      off: "switched_off",
    });
    expect(endpoint("supportReports", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });
});

describe("the telemetry endpoint", () => {
  it("is a deployment's own collector, or none (official builds deliver through the add-on)", () => {
    expect(endpoint("telemetry", config({ TURNPANEL_TELEMETRY: "on" }))).toEqual({ off: "not_configured" });
    expect(
      endpoint(
        "telemetry",
        config({ TURNPANEL_TELEMETRY: "on", TURNPANEL_TELEMETRY_COLLECTOR: "https://events.example.org/in" }),
      ),
    ).toEqual({ url: "https://events.example.org/in" });
    expect(
      endpoint("telemetry", config({ TURNPANEL_TELEMETRY_COLLECTOR: "https://events.example.org/in" })),
    ).toEqual({ off: "switched_off" });
  });
});

describe("the add-on's build-time hooks", () => {
  it("are unset in a build from source, so nothing is downloaded", () => {
    expect(endpoint("addonManifest", config())).toEqual({ off: "not_configured" });
    expect(ADDON_PUBLIC_KEYS).toEqual([]);
    expect(isOfficialAddonBuild()).toBe(false);
  });

  it("take the manifest address and keys an official build sets, and are off in air-gapped mode", () => {
    setAddonManifest("https://addon.example.org/manifests");
    setAddonPublicKeys([{ keyId: "k1", publicKey: "AAAA" }]);
    expect(endpoint("addonManifest", config())).toEqual({ url: "https://addon.example.org/manifests" });
    expect(ADDON_PUBLIC_KEYS).toEqual([{ keyId: "k1", publicKey: "AAAA" }]);
    expect(isOfficialAddonBuild()).toBe(true);
    expect(endpoint("addonManifest", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });

  it("leave no TurnPanel host in the endpoint table", () => {
    expect(JSON.stringify(ENDPOINTS)).not.toMatch(/turnpanel\.com|trnp\.nl|echo\.win/);
  });
});

describe("GitHub's API", () => {
  it("is reachable unless air-gapped", () => {
    expect(endpoint("githubApi", config())).toEqual({ url: "https://api.github.com" });
    expect(endpoint("githubApi", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });
});

describe("Claude's account usage", () => {
  it("is reachable unless air-gapped", () => {
    expect(endpoint("claudeUsage", config())).toEqual({ url: "https://api.anthropic.com/api/oauth/usage" });
    expect(endpoint("claudeUsage", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
    expect(endpoint("antigravityQuota", config())).toEqual({
      url: "https://aicode.googleapis.com/google.gca.aicode.v1alpha.PredictionService/FetchQuotaStatus",
    });
    expect(endpoint("antigravityQuota", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });

  it("asks who a sign-in belongs to from the profile, or Claude Code's start-up call, unless air-gapped", () => {
    expect(endpoint("claudeProfile", config())).toEqual({
      url: "https://api.anthropic.com/api/oauth/profile",
    });
    expect(endpoint("claudeBootstrap", config())).toEqual({
      url: "https://api.anthropic.com/api/claude_cli/bootstrap",
    });
    expect(endpoint("claudeBootstrap", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });

  it("asks Anthropic's Models API for Claude Code's models, unless air-gapped", () => {
    expect(endpoint("claudeModels", config())).toEqual({
      url: "https://api.anthropic.com/v1/models?limit=1000",
    });
    expect(endpoint("claudeModels", config({ TURNPANEL_AIR_GAP: "on" }))).toEqual({ off: "air_gap" });
  });
});
