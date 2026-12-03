import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChangedPath, holdDir, removeTree } from "./beneath.js";
import { swapper } from "./test-kit.js";

function tree() {
  const root = mkdtempSync(join(tmpdir(), "tp-beneath-"));
  mkdirSync(join(root, "in/a/b"), { recursive: true });
  mkdirSync(join(root, "out"));
  return { inside: join(root, "in"), outside: join(root, "out") };
}

describe("holdDir", () => {
  it("refuses a link on the way instead of following it", () => {
    const { inside, outside } = tree();
    symlinkSync(outside, join(inside, "link"));
    expect(() => holdDir(inside, join(inside, "link"))).toThrow(ChangedPath);
    expect(() => holdDir(inside, join(inside, "link/new"), { create: true })).toThrow(ChangedPath);
    expect(readdirSync(outside)).toEqual([]);
    expect(() => holdDir(inside, outside)).toThrow(ChangedPath);
  });

  it("makes missing folders inside and reports each one", () => {
    const { inside } = tree();
    const made: string[] = [];
    const dir = holdDir(inside, join(inside, "a/x/y"), { create: true, created: (p) => made.push(p) });
    writeFileSync(dir.path("f.txt"), "here");
    dir.close();
    expect(made).toHaveLength(2);
    expect(readFileSync(join(inside, "a/x/y/f.txt"), "utf8")).toBe("here");
  });

  it.runIf(process.platform === "linux")(
    "keeps reaching the folder it opened after the path is swapped for a link",
    () => {
      const { inside, outside } = tree();
      const dir = holdDir(inside, join(inside, "a/b"));
      renameSync(join(inside, "a"), join(inside, "moved"));
      symlinkSync(outside, join(inside, "a"));
      writeFileSync(dir.path("tmp"), "kept", { flag: "wx" });
      renameSync(dir.path("tmp"), dir.path("f.txt"));
      dir.close();
      expect(readdirSync(outside)).toEqual([]);
      expect(readFileSync(join(inside, "moved/b/f.txt"), "utf8")).toBe("kept");
    },
  );

  it("deletes a tree and only removes a link inside it, not what it leads to", () => {
    const { inside, outside } = tree();
    writeFileSync(join(outside, "keep.txt"), "outside");
    writeFileSync(join(inside, "a/b/f.txt"), "inside");
    symlinkSync(outside, join(inside, "a/b/link"));
    const dir = holdDir(inside, inside);
    removeTree(dir, "a");
    dir.close();
    expect(existsSync(join(inside, "a"))).toBe(false);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
  });

  it.runIf(process.platform === "linux")(
    "doesn't delete outside the folder while a sub-folder is swapped for a link",
    async () => {
      const { inside, outside } = tree();
      const kept = Array.from({ length: 20 }, (_, i) => `keep-${i}.txt`);
      for (const name of kept) writeFileSync(join(outside, name), "outside");
      const sub = join(inside, "t/sub");
      const swapping = swapper(sub, outside, 600);
      const end = Date.now() + 500;
      let removed = 0;
      while (Date.now() < end) {
        try {
          mkdirSync(sub, { recursive: true });
          for (const name of kept) writeFileSync(join(sub, name), "inside", { flag: "wx" });
        } catch {
          // The swapper got there first; delete whatever is there now.
        }
        const dir = holdDir(inside, inside);
        try {
          removeTree(dir, "t");
          removed++;
        } catch {
          // Refused (ChangedPath) or raced (ENOENT, ENOTEMPTY): either way nothing outside may be gone.
        } finally {
          dir.close();
        }
      }
      await swapping;
      expect(removed).toBeGreaterThan(0);
      expect(readdirSync(outside).sort()).toEqual([...kept].sort());
    },
  );
});
