import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error a plain script with no types
import { buildDevImage, devImageInputs } from "./dev-base-image.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "dev-image-"));
  roots.push(root);
  function put(path: string, data: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  }
  return { root, put };
}

it("refreshes components but rebuilds for a new recipe, patch, GitHub CLI pin or architecture", () => {
  const { root, put } = workspace();
  const inputs = () => devImageInputs(root, "arm64");
  const original = inputs();
  put("packages/pi-extension/src/skip.test.ts", "test");
  expect(inputs()).toEqual(original);
  for (const file of [
    "apps/guest-agent/dist/tp-guest-linux-arm64",
    "apps/cli/dist/turnpanel.mjs",
    "packages/pi-extension/package.json",
    "packages/pi-extension/src/index.ts",
  ]) {
    const before = inputs();
    put(file, "changed");
    expect(inputs().recipe).toBe(original.recipe);
    expect(inputs().fingerprint).not.toBe(before.fingerprint);
  }
  const beforeRemoval = inputs();
  rmSync(join(root, "packages/pi-extension/src/index.ts"));
  expect(inputs().fingerprint).not.toBe(beforeRemoval.fingerprint);
  for (const file of [
    "images/base/recipe.env",
    "images/base/guest/driver.patch",
    "packaging/github-cli.lock.json",
  ]) {
    const before = inputs();
    put(file, "changed");
    expect(inputs().recipe).not.toBe(before.recipe);
    expect(inputs().fingerprint).not.toBe(before.fingerprint);
  }
  expect(devImageInputs(root, "amd64").recipe).not.toBe(inputs().recipe);
});

function fixture() {
  const { root, put } = workspace();
  const image = join(root, "base.img");
  const warn = vi.fn();
  const build = vi.fn((flag?: string) => {
    if (flag) {
      const copy = join(root, "cache/dev-aarch64/refresh.img");
      expect(readFileSync(copy, "utf8")).toBe("pristine");
      writeFileSync(copy, "patched");
    } else {
      put("base.img", "pristine");
      put("base.json", JSON.stringify({ sha256: createHash("sha256").update("pristine").digest("hex") }));
    }
    return true;
  });
  const run = (recipe = "one") => buildDevImage({ image, arch: "aarch64", recipe, warn, build });
  expect(run()).toBe(true);
  expect(build.mock.calls).toEqual([[]]);
  build.mockClear();
  return { run, build, put, warn };
}

it("always starts from the pristine template and replaces it after a recipe change", () => {
  const { run, build, warn } = fixture();
  run();
  run();
  run("two");
  expect(build.mock.calls).toEqual([["--refresh-dev"], ["--refresh-dev"], []]);
  expect(warn).not.toHaveBeenCalled();
});

it("rejects corrupt bytes before booting and never reuses a failed refresh", () => {
  const { run, build, put, warn } = fixture();
  put("cache/dev-aarch64/template.img", "damaged");
  expect(run()).toBe(true);
  expect(build.mock.calls).toEqual([[]]);
  build.mockReturnValueOnce(false).mockReturnValueOnce(false);
  expect(run()).toBe(false);
  expect(build.mock.calls).toEqual([[], ["--refresh-dev"], []]);
  expect(warn).toHaveBeenCalledTimes(2);
});
