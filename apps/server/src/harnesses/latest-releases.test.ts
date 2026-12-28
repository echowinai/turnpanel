import { loadServerConfig } from "@turnpanel/config";
import { describe, expect, it } from "vitest";
import { LatestReleases, npmLatestLookup } from "./latest-releases.js";

const config = (env: Record<string, string> = {}) =>
  loadServerConfig({ env, platform: "linux", home: "/home/sam-example" });

describe("npmLatestLookup", () => {
  it("asks the registry for a scoped package's latest dist-tag", async () => {
    const asked: string[] = [];
    const lookup = npmLatestLookup({
      config: config(),
      fetch: async (url) => {
        asked.push(String(url));
        return new Response(JSON.stringify({ name: "@openai/codex", version: "0.180.0" }));
      },
    });
    expect(await lookup("@openai/codex")).toBe("0.180.0");
    expect(asked).toEqual(["https://registry.npmjs.org/@openai%2fcodex/latest"]);
  });

  it("makes no call in air-gapped mode", async () => {
    let called = false;
    const lookup = npmLatestLookup({
      config: config({ TURNPANEL_AIR_GAP: "true" }),
      fetch: async () => {
        called = true;
        return new Response("{}");
      },
    });
    expect(await lookup("@openai/codex")).toBeUndefined();
    expect(called).toBe(false);
  });

  it("knows nothing from a registry that refuses", async () => {
    const lookup = npmLatestLookup({
      config: config(),
      fetch: async () => new Response("not found", { status: 404 }),
    });
    expect(await lookup("@openai/codex")).toBeUndefined();
  });
});

describe("LatestReleases", () => {
  it("keeps an answer for its time, shares a lookup in flight, and keeps a failure as unknown", async () => {
    let now = 0;
    let calls = 0;
    let answer: () => Promise<string | undefined> = async () => "1.2.3";
    const releases = new LatestReleases(
      () => {
        calls++;
        return answer();
      },
      1000,
      () => now,
    );
    expect(await Promise.all([releases.get("a"), releases.get("a")])).toEqual(["1.2.3", "1.2.3"]);
    expect(calls).toBe(1);
    now = 2000;
    answer = async () => {
      throw new Error("offline");
    };
    expect(await releases.get("a")).toBeUndefined();
    expect(await releases.get("a")).toBeUndefined();
    expect(calls).toBe(2);
    expect(releases.peek("a")).toBeUndefined();
  });

  it("never takes a version an install recipe wouldn't", async () => {
    const releases = new LatestReleases(async () => "latest; rm -rf /");
    expect(await releases.get("a")).toBeUndefined();
  });
});
