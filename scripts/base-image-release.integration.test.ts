import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Exercise the real CLI with a local git remote and authenticated-storage substitute. No network calls.
describe.skipIf(process.platform === "win32")("image planner CLI", () => {
  it("reserves once, resumes partial builds, skips unchanged inputs, reuses completed commits and fails closed on storage errors", () => {
    const root = mkdtempSync(join(tmpdir(), "tp-release-plan-"));
    const cwd = join(root, "repo");
    const bin = join(root, "bin");
    mkdirSync(bin);
    mkdirSync(cwd);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const state = join(root, "state.json");
    const output = join(root, "output");
    const script = resolve("scripts/base-image-release.mjs");
    writeFileSync(state, "{}");
    writeFileSync(
      join(bin, "aws"),
      `#!/usr/bin/env node
const fs = require('fs'); const a=process.argv.slice(2); const db=JSON.parse(fs.readFileSync(process.env.TEST_STORE));
if (process.env.STORAGE_FAIL) { console.error('sensitive-error-must-not-escape'); process.exit(1); }
if (a[0]==='s3api') { const key=a[a.indexOf('--prefix')+1]; console.log(JSON.stringify(Object.keys(db).filter(k=>k.startsWith(key)))); }
else { const key=a[2].split('/').slice(3).join('/'); fs.writeFileSync(a[3], JSON.stringify(db[key])); }
`,
    );
    chmodSync(join(bin, "aws"), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TEST_STORE: state,
      R2_ACCOUNT_ID: "example",
      R2_BUCKET: "test",
      AWS_ACCESS_KEY_ID: "fictional",
      AWS_SECRET_ACCESS_KEY: "fictional",
      GITHUB_OUTPUT: output,
    };
    const run = (extra = {}) => {
      execFileSync(process.execPath, [script, "plan"], { cwd, env: { ...env, ...extra }, stdio: "pipe" });
      return JSON.parse(readFileSync(join(cwd, "image-release.json"), "utf8"));
    };
    const commit = (file: string) => {
      writeFileSync(join(cwd, file), String(Date.now()));
      git("add", file);
      git("commit", "-m", "Test change");
      return git("rev-parse", "HEAD");
    };
    try {
      git("init");
      git("config", "user.name", "Test Maintainer");
      git("config", "user.email", "maintainer@example.org");
      execFileSync("git", ["init", "--bare", join(root, "origin")], { stdio: "ignore" });
      git("remote", "add", "origin", join(root, "origin"));
      mkdirSync(join(cwd, "images/base"), { recursive: true });
      const sha = commit("images/base/recipe.env");
      const first = run();
      expect(first.rebuild).toBe(true);
      expect(first.commit).toBe(sha);
      expect(run().version).toBe(first.version);
      expect(git("tag", "--list").split("\n")).toHaveLength(1);
      writeFileSync(
        state,
        JSON.stringify({
          "v2/base-images/latest/release.json": first,
          [`v2/base-images/commits/${sha}.json`]: first,
        }),
      );
      expect(run({ FORCE_IMAGE: "true" })).toMatchObject({ rebuild: false, version: first.version });
      commit("app.txt");
      expect(run()).toMatchObject({
        rebuild: false,
        version: first.version,
        reason: "no image inputs changed",
      });
      const forced = run({ FORCE_IMAGE: "true" });
      expect(forced.version).not.toBe(first.version);
      expect(() => run({ STORAGE_FAIL: "true" })).toThrow();
      try {
        run({ STORAGE_FAIL: "true" });
      } catch (err) {
        expect(String((err as { stderr: Buffer }).stderr)).not.toContain("sensitive-error-must-not-escape");
      }
      // Images published by hand before #149 have no tag and no commit in their manifests.
      writeFileSync(state, "{}");
      const legacyCommit = commit("images/base/legacy.env");
      const month = `base-${new Date().getUTCFullYear()}.${new Date().getUTCMonth() + 1}.`;
      for (const tag of git("tag", "--list").split("\n")) git("tag", "-d", tag);
      git("tag", `${month}1`, legacyCommit);
      const legacy: Record<string, unknown> = {};
      for (const n of [1, 2, 3, 4])
        for (const arch of ["arm64", "amd64"])
          legacy[`v2/base-images/${month}${n}/manifest-${arch}.json`] = { version: `${month}${n}`, arch };
      writeFileSync(state, JSON.stringify(legacy));
      const fresh = run();
      expect(fresh).toMatchObject({ rebuild: true, version: `${month}5`, commit: legacyCommit });
      expect(git("tag", "--points-at", legacyCommit).split("\n")).toContain(`${month}5`);
      expect(run().version).toBe(`${month}5`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
