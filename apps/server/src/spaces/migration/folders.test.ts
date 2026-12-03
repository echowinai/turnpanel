import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  excludedBy,
  homeExclusions,
  measureHost,
  type Observed,
  observe,
  PIECE,
  packHost,
  spaceExclusions,
  unpackHost,
} from "./folders.js";
import { padding, TAR_END, TarParser, tarHeader } from "./tar.js";

const tree = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "tp-mig-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};

async function collect(pieces: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for await (const p of pieces) out.push(p);
  return out;
}

async function* replay(pieces: Uint8Array[], size: number): AsyncGenerator<Uint8Array> {
  const all = Buffer.concat(pieces);
  for (let i = 0; i < all.length; i += size) yield all.subarray(i, i + size);
}

const names = (pieces: Uint8Array[]): string[] => {
  const out: string[] = [];
  const parser = new TarParser({ entry: (e) => out.push(e.path), data: () => {}, endEntry: () => {} });
  for (const p of pieces) parser.push(p);
  return out;
};

describe("what a migration leaves out of folders", () => {
  it("matches patterns at the top, at any depth and for folders only", () => {
    const out = excludedBy(["**/node_modules/", ".cache/", ".codex/auth.json"]);
    expect(out("node_modules", true)).toBe(true);
    expect(out("app/web/node_modules", true)).toBe(true);
    expect(out("app/node_modules", false)).toBe(false);
    expect(out(".cache", true)).toBe(true);
    expect(out("sub/.cache", true)).toBe(false);
    expect(out(".codex/auth.json", false)).toBe(true);
    expect(out(".codex/config.toml", false)).toBe(false);
  });

  it("always leaves sign-ins, login homes, session stores and caches out of homes", () => {
    const rules = homeExclusions();
    expect(rules).toEqual(expect.arrayContaining([".codex/auth.json", ".turnpanel-login/", ".cache/"]));
    expect(rules).toEqual(expect.arrayContaining([".codex/sessions/", ".claude/projects/"]));
    expect(spaceExclusions()).toEqual(expect.arrayContaining([".system/", "automations/", ".pi/sessions/"]));
  });

  it("leaves out folders that can be rebuilt, and measures what that saves", () => {
    const root = tree({
      "app/index.js": "x",
      "app/node_modules/pkg/index.js": "12345",
      "py/venv/pyvenv.cfg": "home = /usr",
      "py/venv/lib/site.py": "123",
      "rs/Cargo.toml": "[package]",
      "rs/target/debug/bin": "1234567",
      "other/target/keep.txt": "ok",
    });
    const on = measureHost(root, { exclude: [], leaveOutRebuildable: true });
    const off = measureHost(root, { exclude: [], leaveOutRebuildable: false });
    expect(on.rebuildableBytes).toBe(5 + 11 + 3 + 7);
    expect(off.rebuildableBytes).toBe(on.rebuildableBytes);
    expect(off.bytes - on.bytes).toBe(on.rebuildableBytes);
  });
});

describe("copying a folder on the host", () => {
  it("round-trips files, modes, links and empty folders in pieces of any size", async () => {
    const root = tree({ "a.txt": "alpha", "deep/er/b.sh": "#!/bin/sh\n", "node_modules/x.js": "x" });
    mkdirSync(join(root, "empty"));
    symlinkSync("../a.txt", join(root, "deep/link"));
    symlinkSync("/work/elsewhere", join(root, "abs"));
    const { chmodSync } = await import("node:fs");
    chmodSync(join(root, "deep/er/b.sh"), 0o755);
    writeFileSync(join(root, "big.bin"), Buffer.alloc(PIECE * 2 + 17, 7));

    const pieces = await collect(packHost(root, { exclude: [], leaveOutRebuildable: true }));
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(PIECE);
    expect(names(pieces)).not.toContain("node_modules");

    const seen: Observed = { worktrees: [], absoluteLinks: [] };
    const to = mkdtempSync(join(tmpdir(), "tp-mig-to-"));
    const counts = await unpackHost(to, observe(replay(pieces, 7777), seen));
    expect(counts.links).toBe(2);
    expect(readFileSync(join(to, "a.txt"), "utf8")).toBe("alpha");
    // Windows keeps no execute bit, so a mode can't round-trip there.
    if (process.platform !== "win32") expect(statSync(join(to, "deep/er/b.sh")).mode & 0o777).toBe(0o755);
    // Windows writes a relative link target with its own separator.
    expect(readlinkSync(join(to, "deep/link")).replaceAll("\\", "/")).toBe("../a.txt");
    expect(statSync(join(to, "empty")).isDirectory()).toBe(true);
    expect(statSync(join(to, "big.bin")).size).toBe(PIECE * 2 + 17);
    // Windows roots a link target such as /work/elsewhere on the current drive (C:\work\elsewhere).
    expect(seen.absoluteLinks).toEqual([{ path: "abs", target: resolve("/work/elsewhere") }]);
  });

  it("notes linked git worktrees passing through", async () => {
    const root = tree({
      "repo/.git/HEAD": "ref: refs/heads/main",
      "repo/.git/worktrees/feature/gitdir": "/old/work/feature/.git\n",
      "feature/.git": "gitdir: /old/work/repo/.git/worktrees/feature",
    });
    const seen: Observed = { worktrees: [], absoluteLinks: [] };
    await collect(
      observe(
        packHost(root, { exclude: [], leaveOutRebuildable: false }, () => "m-abc"),
        seen,
      ),
    );
    expect(seen.worktrees).toEqual([{ repo: "repo", owner: "m-abc", gitdir: "/old/work/feature/.git" }]);
  });

  it("never writes through a link, one already there or one the copy made", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tp-mig-out-"));
    const from = tree({ "x/file.txt": "data" });
    const pieces = await collect(packHost(from, { exclude: [], leaveOutRebuildable: false }));
    const to = mkdtempSync(join(tmpdir(), "tp-mig-to-"));
    symlinkSync(outside, join(to, "x"));
    await unpackHost(to, replay(pieces, 512));
    // The link was replaced by the folder; nothing reached where it pointed.
    expect(readFileSync(join(to, "x/file.txt"), "utf8")).toBe("data");
    expect(() => readFileSync(join(outside, "file.txt"))).toThrow();

    const header = (name: string, type: "file" | "symlink", linkTarget = "", size = 0) =>
      tarHeader({ path: name, type, size, mode: 0o644, mtime: new Date(), linkTarget, uname: "" });
    const evil = Buffer.concat([
      header("y", "symlink", outside),
      header("y/owned.txt", "file", "", 2),
      Buffer.from("hi"),
      padding(2),
      TAR_END,
    ]);
    await expect(unpackHost(mkdtempSync(join(tmpdir(), "tp-mig-to-")), replay([evil], 100))).rejects.toThrow(
      /link/,
    );
    expect(() => readFileSync(join(outside, "owned.txt"))).toThrow();
    await expect(
      unpackHost(
        mkdtempSync(join(tmpdir(), "tp-mig-to-")),
        replay([Buffer.concat([header("../up.txt", "file"), TAR_END])], 512),
      ),
    ).rejects.toThrow(/unsafe/);
  });
});
