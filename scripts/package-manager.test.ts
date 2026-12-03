import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("rejects npm install before resolving dependencies in a pnpm workspace", () => {
  const cwd = mkdtempSync(join(tmpdir(), "turnpanel-package-manager-"));
  try {
    copyFileSync(new URL("../package.json", import.meta.url), join(cwd, "package.json"));
    const virtualStore = join(cwd, "node_modules", ".pnpm");
    mkdirSync(virtualStore, { recursive: true });
    const marker = join(virtualStore, "keep");
    writeFileSync(marker, "");
    const result = spawnSync("npm", ["i", "--offline", "--ignore-scripts"], {
      cwd,
      encoding: "utf8",
      shell: process.platform === "win32",
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("EBADDEVENGINES");
    expect(result.stderr).toMatch(/pnpm/);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(cwd, "package-lock.json"))).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
