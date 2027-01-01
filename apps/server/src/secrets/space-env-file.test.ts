import { describe, expect, it } from "vitest";
import { readApkPackages, withApkPackages } from "./space-env-file.js";

const FILE = `version = 1

[packages]
# tools the team asked for
apk = [
  "build-base",
  "ffmpeg",
]

[harnesses]
claude-code = "latest"
`;

describe("space.env.toml packages", () => {
  it("reads a multi-line list", () => {
    expect(readApkPackages(FILE)).toEqual(["build-base", "ffmpeg"]);
  });

  it("replaces the list and leaves the other sections alone", () => {
    const out = withApkPackages(FILE, ["git"]);
    expect(readApkPackages(out)).toEqual(["git"]);
    expect(out).toContain("# tools the team asked for");
    expect(out).toContain('claude-code = "latest"');
  });

  it("adds a packages section, or a whole file, when missing", () => {
    expect(readApkPackages(withApkPackages('version = 1\n[harnesses]\npi = "1"\n', ["jq"]))).toEqual(["jq"]);
    expect(withApkPackages("", ["jq"])).toBe('version = 1\n\n[packages]\napk = ["jq"]\n');
  });
});

it("keeps existing version constraints and rejects ambiguous or malformed package lists", () => {
  expect(readApkPackages('[packages]\napk=["a=1.2-r0","b~2"]')).toEqual(["a=1.2-r0", "b~2"]);
  for (const list of ['["a","a~2"]', '["--force"]', '["git"', '"tree"']) {
    expect(() => readApkPackages(`[packages]\napk=${list}`)).toThrow(/apk list/);
  }
});
