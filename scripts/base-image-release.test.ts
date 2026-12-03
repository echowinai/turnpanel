import { describe, expect, it } from "vitest";
// @ts-expect-error release script is plain JavaScript
import { imagePaths, planRelease, verifyImages } from "./base-image-release.mjs";

const previous = { version: "base-2026.11.4", commit: "old", notes: "Previous changes" };
const input = {
  commit: "new",
  previous,
  paths: ["apps/cli/src/main.ts"],
  tags: [previous.version],
  now: new Date("2026-11-09T00:00:00Z"),
};
describe("image release planning", () => {
  it("compares all baked inputs, including CLI dependencies and lockfile", () => {
    expect(
      imagePaths([
        "apps/cli/src/main.ts",
        "packages/api/src/tools.ts",
        "packages/config/src/load.ts",
        "pnpm-lock.yaml",
        "apps/ui/src/app.tsx",
        "apps/cli-other/a.ts",
      ]),
    ).toEqual([
      "apps/cli/src/main.ts",
      "packages/api/src/tools.ts",
      "packages/config/src/load.ts",
      "pnpm-lock.yaml",
    ]);
    expect(planRelease(input)).toMatchObject({
      rebuild: true,
      version: "base-2026.11.5",
      commit: "new",
      changedPaths: input.paths,
    });
  });
  it("pins the existing image when only app code changed", () => {
    expect(planRelease({ ...input, paths: ["apps/ui/src/app.tsx"] })).toMatchObject({
      rebuild: false,
      version: previous.version,
      commit: previous.commit,
    });
  });
  it("numbers past versions published before tagging began", () => {
    expect(
      planRelease({
        ...input,
        previous: null,
        tags: ["base-2026.11.1"],
        published: ["base-2026.10.9", "base-2026.11.1", "base-2026.11.4"],
      }).version,
    ).toBe("base-2026.11.5");
  });
  it("supports force, first publication, monthly rollover and commit reuse even when forced", () => {
    expect(planRelease({ ...input, paths: [], force: true }).rebuild).toBe(true);
    expect(planRelease({ ...input, previous: null, paths: [] }).rebuild).toBe(true);
    expect(planRelease({ ...input, now: new Date("2026-12-01") }).version).toBe("base-2026.12.1");
    expect(
      planRelease({ ...input, force: true, existing: { version: "base-2026.11.5", commit: "new" } }),
    ).toMatchObject({ rebuild: false, version: "base-2026.11.5" });
    expect(() => planRelease({ ...input, existing: previous })).toThrow(/commit/);
  });
  it("blocks completion when either architecture is missing, mismatched or unavailable", async () => {
    const plan = planRelease(input);
    const checked: string[] = [];
    await verifyImages(plan, {
      getManifest: async (arch: string) => ({ ...plan, arch }),
      checkAsset: async (m: { arch: string }) => {
        checked.push(m.arch);
      },
    });
    expect(checked).toEqual(["arm64", "amd64"]);
    for (const bad of [null, { version: plan.version, commit: "wrong" }]) {
      await expect(
        verifyImages(plan, { getManifest: async () => bad, checkAsset: async () => {} }),
      ).rejects.toThrow(/Missing or mismatched/);
    }
    await expect(
      verifyImages(plan, {
        getManifest: async (arch: string) => ({ ...plan, arch }),
        checkAsset: async () => {
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow("unreachable");
  });
});
