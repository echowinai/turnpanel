import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VENDOR_INSTALL_SCRIPT } from "./tools.js";

describe.skipIf(process.platform === "win32")("VENDOR_INSTALL_SCRIPT", () => {
  // Antigravity's installer exits without installing when its program is already there.
  const installer = `set -e
bin="$HOME/.local/bin/agy"
if [ -f "$bin" ]; then echo "already installed"; exit 0; fi
[ "$FAIL_INSTALL" != 1 ] || { mkdir -p "$HOME/partial"; exit 3; }
mkdir -p "\${bin%/*}"
echo new > "$bin"
`;

  it("updates from an empty folder and keeps the previous install when the update fails", () => {
    const root = mkdtempSync(join(tmpdir(), "tp-vendor-"));
    try {
      const target = join(root, "antigravity");
      const bin = join(target, ".local", "bin", "agy");
      mkdirSync(join(target, ".local", "bin"), { recursive: true });
      writeFileSync(bin, "old");
      writeFileSync(join(root, "installer"), installer);
      writeFileSync(
        join(root, "curl"),
        '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ncp "$INSTALLER" "$2"\n',
        {
          mode: 0o755,
        },
      );
      const run = (fail: string) =>
        spawnSync("bash", ["-c", VENDOR_INSTALL_SCRIPT, "bash", target, "https://example.org/install.sh"], {
          env: {
            PATH: `${root}:/usr/bin:/bin`,
            HOME: target,
            INSTALLER: join(root, "installer"),
            FAIL_INSTALL: fail,
          },
        }).status;
      expect(run("1")).toBe(3);
      expect(readFileSync(bin, "utf8")).toBe("old");
      expect(existsSync(join(target, "partial"))).toBe(false);
      expect(run("0")).toBe(0);
      expect(readFileSync(bin, "utf8")).toBe("new\n");
      expect(readdirSync(root).filter((name) => name.includes(".install."))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
