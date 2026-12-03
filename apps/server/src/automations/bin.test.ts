import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeProgram, listBinPrograms } from "./bin.js";
import { makeExecutable } from "./runner.js";

describe("describeProgram", () => {
  it("takes the first comment line, after a shebang", () => {
    expect(
      describeProgram("#!/usr/bin/env python3\n# Sync the CRM export into /work/exports\nprint(1)"),
    ).toBe("Sync the CRM export into /work/exports");
    expect(describeProgram("// Rebuild the index\nconsole.log(1)")).toBe("Rebuild the index");
    expect(describeProgram("#!/bin/sh\n\n#\n# Back up notes\nls")).toBe("Back up notes");
  });
  it("has none when the file starts with code", () => {
    expect(describeProgram("#!/bin/sh\nls")).toBeNull();
    expect(describeProgram("import os\n# late comment")).toBeNull();
  });
});

describe("listBinPrograms", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("lists programs with their descriptions, in order, skipping hidden files and folders", () => {
    dir = mkdtempSync(join(tmpdir(), "tp-bin-"));
    writeFileSync(join(dir, "sync-notes"), "#!/bin/sh\n# Sync notes\n");
    chmodSync(join(dir, "sync-notes"), 0o755);
    writeFileSync(join(dir, "report.py"), "# Weekly report\n");
    writeFileSync(join(dir, ".hidden"), "# no\n");
    mkdirSync(join(dir, "lib"));
    expect(listBinPrograms(dir)).toEqual([
      { name: "report.py", description: "Weekly report", executable: false },
      // Windows has no executable bit, so nothing there reads as executable.
      { name: "sync-notes", description: "Sync notes", executable: process.platform !== "win32" },
    ]);
  });

  it("is empty when there is no bin folder yet", () => {
    dir = mkdtempSync(join(tmpdir(), "tp-bin-"));
    expect(listBinPrograms(join(dir, "missing"))).toEqual([]);
  });
});

// Windows has no execute bits: the scripts run in a Linux sandbox, which Windows doesn't have (distribution.md section 3).
describe.skipIf(process.platform === "win32")("makeExecutable", () => {
  it("makes the script executable and writable by everyone in the sandbox, so a script an agent just wrote can run", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-bin-x-"));
    try {
      const file = join(dir, "monarch-sync");
      writeFileSync(file, "#!/bin/sh\necho hi\n");
      const modeOf = () => statSync(file).mode & 0o777;
      chmodSync(file, 0o644);
      makeExecutable(file);
      expect(modeOf()).toBe(0o777);
      chmodSync(file, 0o600);
      makeExecutable(file);
      expect(modeOf()).toBe(0o777);
      makeExecutable(file);
      expect(modeOf()).toBe(0o777);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
