import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { treeRemover } from "./backups.js";

/**
 * Removing what restores leave (backups.md section 7.3): a plain remove first, then `turnpanel-sandbox remove` when
 * the folder holds members' subordinate-uid files. The helper here is a script that records its call and removes
 * the folder as namespace root would.
 */

function helper(dir: string): { path: string; calls: () => string } {
  const log = join(dir, "helper.log");
  const path = join(dir, "turnpanel-sandbox");
  writeFileSync(path, `#!/bin/sh\necho "$@" >> "${log}"\nchmod -R u+w "$2" && rm -rf "$2"\n`, {
    mode: 0o755,
  });
  return { path, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

function stuck(dir: string): string {
  const staging = join(dir, "restore-rst_cut");
  const locked = join(staging, "spaces", "spc_harbour", "disks", "data");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "a.txt"), "a member's file\n");
  chmodSync(locked, 0o555);
  return staging;
}

const config = (sandboxBinary: string) => ({ values: { sandboxBinary } }) as never;

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("treeRemover", () => {
  it("removes a folder itself when it can, without the helper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-remover-"));
    const h = helper(dir);
    mkdirSync(join(dir, "restore-rst_ok", "spaces"), { recursive: true });
    await treeRemover(config(h.path), { userNamespace: true } as never, {})(join(dir, "restore-rst_ok"));
    expect(existsSync(join(dir, "restore-rst_ok"))).toBe(false);
    expect(h.calls()).toBe("");
  });

  it("goes through the helper's user namespace when the service account is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-remover-"));
    const h = helper(dir);
    const staging = stuck(dir);
    await treeRemover(config(h.path), { userNamespace: true } as never, {})(staging);
    expect(existsSync(staging)).toBe(false);
    expect(h.calls()).toBe(`remove ${staging}\n`);
  });

  it("says it couldn't without a user namespace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-remover-"));
    const h = helper(dir);
    const staging = stuck(dir);
    await expect(treeRemover(config(h.path), { userNamespace: false } as never, {})(staging)).rejects.toThrow(
      /EACCES|permission denied|ENOTEMPTY/i,
    );
    expect(h.calls()).toBe("");
    chmodSync(join(staging, "spaces", "spc_harbour", "disks", "data"), 0o755);
  });
});
