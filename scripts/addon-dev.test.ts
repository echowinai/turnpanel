import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script with no types
import { addonBinaryPath, findAddonRepo } from "./addon-dev.mjs";

const root = "/work/turnpanel";
const has =
  (...dirs: string[]) =>
  (path: string) =>
    dirs.some((d) => path === resolve(d, "Cargo.toml"));

describe("findAddonRepo", () => {
  it("finds the private repository's addon folder beside this repository, before an older turnpanel-addon", () => {
    expect(
      findAddonRepo({ root, env: {}, exists: has("/work/turnpanel-private/addon", "/work/turnpanel-addon") }),
    ).toBe(resolve("/work/turnpanel-private/addon"));
  });

  it("falls back to turnpanel-addon beside this repository", () => {
    expect(findAddonRepo({ root, env: {}, exists: has("/work/turnpanel-addon") })).toBe(
      resolve("/work/turnpanel-addon"),
    );
  });

  it("prefers the folder in TURNPANEL_ADDON_REPO, absolute or relative to this repository", () => {
    const env = { TURNPANEL_ADDON_REPO: "/src/addon" };
    expect(findAddonRepo({ root, env, exists: has("/src/addon", "/work/turnpanel-addon") })).toBe(
      resolve("/src/addon"),
    );
    expect(findAddonRepo({ root, env: { TURNPANEL_ADDON_REPO: "../mine" }, exists: has("/work/mine") })).toBe(
      resolve(root, "../mine"),
    );
  });

  it("is undefined when there is no repository, or the folder has no Cargo.toml", () => {
    expect(findAddonRepo({ root, env: {}, exists: has() })).toBeUndefined();
    expect(
      findAddonRepo({ root, env: { TURNPANEL_ADDON_REPO: "/src/addon" }, exists: has() }),
    ).toBeUndefined();
  });

  it("leaves a binary the developer already chose alone", () => {
    expect(
      findAddonRepo({
        root,
        env: { TURNPANEL_ADDON_PATH: "/bin/addon" },
        exists: has("/work/turnpanel-addon"),
      }),
    ).toBeUndefined();
  });
});

describe("addonBinaryPath", () => {
  it("is the debug build, with .exe on Windows", () => {
    expect(addonBinaryPath("/r", "linux")).toBe(join("/r", "target", "debug", "turnpanel-addon"));
    expect(addonBinaryPath("/r", "win32")).toBe(join("/r", "target", "debug", "turnpanel-addon.exe"));
  });
});
