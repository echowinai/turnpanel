import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { swapper } from "../files/test-kit.js";
import { mkdirShared, shareInSpace, shareTree } from "./shared-files.js";

const posix = process.platform === "win32" ? describe.skip : describe;
const modeOf = (path: string) => statSync(path).mode & 0o777;

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));
const tmp = () => {
  root = mkdtempSync(join(tmpdir(), "tp-share-"));
  return root;
};

posix("what the server creates in a space's folder", () => {
  it("opens a file to everyone, and a folder too", () => {
    const dir = tmp();
    const file = join(dir, "snapshot.json");
    writeFileSync(file, "{}", { mode: 0o644 });
    shareInSpace(file);
    expect(modeOf(file)).toBe(0o666);
    const sub = join(dir, "data");
    mkdirSync(sub, { mode: 0o755 });
    shareInSpace(sub);
    expect(modeOf(sub)).toBe(0o777);
  });

  it("keeps a file executable and makes it 777", () => {
    const dir = tmp();
    const file = join(dir, "run.sh");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o700);
    shareInSpace(file);
    expect(modeOf(file)).toBe(0o777);
  });

  it("leaves a link alone and does not change what it points at", () => {
    const dir = tmp();
    const target = join(dir, "target.txt");
    writeFileSync(target, "x");
    chmodSync(target, 0o600);
    const link = join(dir, "link");
    symlinkSync(target, link);
    shareInSpace(link);
    shareTree(link);
    expect(modeOf(target)).toBe(0o600);
  });

  it("leaves .system closed", () => {
    const dir = tmp();
    const closed = join(dir, ".system", "quarantine");
    mkdirSync(closed, { recursive: true, mode: 0o700 });
    const file = join(closed, "leak.txt");
    writeFileSync(file, "x");
    chmodSync(file, 0o600);
    shareInSpace(file);
    shareTree(join(dir, ".system"));
    expect(modeOf(file)).toBe(0o600);
    expect(modeOf(closed)).toBe(0o700);
    expect(modeOf(join(dir, ".system"))).not.toBe(0o777);
  });

  it("opens a whole copied tree, skipping .system inside it", () => {
    const dir = tmp();
    mkdirSync(join(dir, "skills", "deep", ".system"), { recursive: true });
    writeFileSync(join(dir, "skills", "deep", "SKILL.md"), "x");
    writeFileSync(join(dir, "skills", "deep", ".system", "kept"), "x");
    chmodSync(join(dir, "skills", "deep", ".system", "kept"), 0o600);
    shareTree(join(dir, "skills"));
    expect(modeOf(join(dir, "skills"))).toBe(0o777);
    expect(modeOf(join(dir, "skills", "deep"))).toBe(0o777);
    expect(modeOf(join(dir, "skills", "deep", "SKILL.md"))).toBe(0o666);
    expect(modeOf(join(dir, "skills", "deep", ".system", "kept"))).toBe(0o600);
  });

  it("opens the folders it makes but not the ones above them or ones that were already there", () => {
    const dir = tmp();
    mkdirSync(join(dir, "folder", "existing"), { recursive: true });
    chmodSync(join(dir, "folder", "existing"), 0o755);
    mkdirShared(join(dir, "folder", "existing", "a", "b"), join(dir, "folder"));
    expect(modeOf(join(dir, "folder", "existing", "a"))).toBe(0o777);
    expect(modeOf(join(dir, "folder", "existing", "a", "b"))).toBe(0o777);
    expect(modeOf(join(dir, "folder", "existing"))).toBe(0o755);
  });

  it("does not fail when the entry is gone", () => {
    const dir = tmp();
    expect(() => shareInSpace(join(dir, "missing"))).not.toThrow();
    expect(() => shareTree(join(dir, "missing"))).not.toThrow();
  });

  it.runIf(process.platform === "linux")(
    "doesn't open a file outside while the entry is swapped for a link to it",
    async () => {
      const dir = tmp();
      const secret = join(dir, "outside.key");
      writeFileSync(secret, "key");
      chmodSync(secret, 0o600);
      const outsideDir = join(dir, "outside");
      mkdirSync(outsideDir, { mode: 0o700 });
      chmodSync(outsideDir, 0o700);
      const file = join(dir, "space", "written.txt");
      const folder = join(dir, "space", "copied");
      mkdirSync(folder, { recursive: true });
      writeFileSync(file, "x");
      const swapping = Promise.all([swapper(file, secret, 600), swapper(folder, outsideDir, 600)]);
      const end = Date.now() + 500;
      // Close each entry again first, through a descriptor so this never follows a link, so there is a change to make.
      const close = (path: string, mode: number) => {
        try {
          const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          fchmodSync(fd, mode);
          closeSync(fd);
        } catch {
          // Swapped out at this moment.
        }
      };
      while (Date.now() < end) {
        close(file, 0o644);
        close(folder, 0o755);
        shareInSpace(file);
        shareTree(folder);
      }
      await swapping;
      expect(modeOf(secret)).toBe(0o600);
      expect(modeOf(outsideDir)).toBe(0o700);
    },
  );
});
