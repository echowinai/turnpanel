import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildVmmConfig, type VmLayout } from "./libkrun-config.js";

// The real turnpanel-vmm judges every share by its real path before it starts a VM
// (space-runtime.md section 5). This asks the built binary, with `--check`, which needs no hypervisor.

const vmm = resolve(import.meta.dirname, "../../../../apps/vmm/dist/turnpanel-vmm");
const have = existsSync(vmm);
if (!have) console.warn("Skipping the turnpanel-vmm share checks: build it with apps/vmm/build.sh.");

describe.skipIf(!have)("turnpanel-vmm --check", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tpsh-"));
    writeFileSync(join(dir, "base.img"), "");
    writeFileSync(join(dir, "data.img"), "");
    mkdirSync(join(dir, "folder"), { recursive: true });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function check(hostPath: string, readOnly = false) {
    const layout: VmLayout = {
      spaceId: "spc_shares",
      spec: {
        spaceId: "spc_shares",
        vcpus: 1,
        memoryMiB: 512,
        diskGiB: 1,
        imageVersion: "base-test",
        folders: [{ hostPath, mountName: "docs", readOnly }],
        network: { mode: "offline" },
        folder: join(dir, "folder"),
      },
      dataDir: join(dir, "data"),
      baseImage: join(dir, "base.img"),
      socketDir: dir,
      consoleLog: join(dir, "console.log"),
      internalPort: 4000,
    };
    const config = buildVmmConfig({
      layout,
      home: homedir(),
      netSocket: join(dir, "n.sock"),
      guestSocket: join(dir, "g.sock"),
    });
    // Point the data disk at a file that exists; the share checks are what is under test.
    config.disks[1] = { id: "data", path: join(dir, "data.img") };
    const file = join(dir, "vm.json");
    writeFileSync(file, JSON.stringify(config));
    const run = spawnSync(vmm, ["--check", file], { encoding: "utf8" });
    return { code: run.status, message: run.stderr.trim() };
  }

  it("accepts a folder inside the home folder", () => {
    const ok = join(dir, "projects");
    mkdirSync(ok);
    expect(check(ok)).toMatchObject({ code: 0 });
  });

  it("refuses the root folder and system folders, and leaves the home and data folders to the server", () => {
    mkdirSync(join(dir, "data"), { recursive: true });
    expect(check("/")).toMatchObject({
      code: 3,
      message: expect.stringContaining("root of the file system"),
    });
    expect(check("/etc")).toMatchObject({ code: 3, message: expect.stringContaining("system folder") });
    // Risky, not refused (decided 2026-10-31): an organization admin shares them after confirming, and the server
    // checks that before it writes the share, so turnpanel-vmm lets them through.
    expect(check(homedir())).toMatchObject({ code: 0 });
    expect(check(join(dir, "data"))).toMatchObject({ code: 0 });
  });

  it("looks through symbolic links before judging", () => {
    const link = join(dir, "innocent");
    symlinkSync("/etc", link);
    expect(check(link)).toMatchObject({ code: 3, message: expect.stringContaining("system folder") });
    const toRoot = join(dir, "to-root");
    symlinkSync("/", toRoot);
    expect(check(toRoot)).toMatchObject({ code: 3 });
  });
});
