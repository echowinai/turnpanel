import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const installer = fileURLToPath(new URL("./guest/install-pi-extension.sh", import.meta.url));

it("installs a private staging tree for read-only access by job users", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-install-"));
  try {
    const stage = join(root, "stage");
    const target = join(root, "pi-extension");
    mkdirSync(join(stage, "src"), { recursive: true });
    for (const dir of [stage, join(stage, "src")]) chmodSync(dir, 0o700);
    const install = () => execFileSync("sh", ["-c", 'umask 077 && sh "$@"', "sh", installer, stage, target]);
    expect(install).toThrow();
    for (const file of ["package.json", "src/index.ts", "src/helper.ts"]) {
      writeFileSync(join(stage, file), file, { mode: 0o600 });
    }
    install();
    for (const dir of [target, join(target, "src")]) expect(statSync(dir).mode & 0o7777).toBe(0o755);
    for (const file of ["package.json", "src/index.ts", "src/helper.ts"]) {
      expect(statSync(join(target, file)).mode & 0o7777).toBe(0o644);
      expect(readFileSync(join(target, file), "utf8")).toBe(file);
    }
    expect(statSync(stage).mode & 0o777).toBe(0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
