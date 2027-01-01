import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ApiError } from "@turnpanel/api";

const run = promisify(execFile);

// GNU tar in the C locale reports leftover Unix sockets even after a clean VM shutdown.
// Their endpoints belong to dead processes. Reject every other diagnostic and any nonzero exit.
export function checkArchiveWarnings(stderr: string) {
  const unexpected = stderr
    .split("\n")
    .find((line) => line.trim() && !/^tar: \.\/.+: socket ignored$/.test(line));
  if (unexpected) throw new Error(unexpected.slice(0, 256));
}

// Work only on the checked, received copy. Never mount a guest file system in the host kernel.
// The service account reads the FUSE view. Namespace root restores the original numeric IDs.
export async function importVmDisk(staging: string, helper: string) {
  const disks = join(staging, "disks");
  const disk = join(disks, "data.img");
  const data = join(disks, "data");
  if (process.platform !== "linux" || !helper || existsSync(data) || !(await lstat(disk)).isFile()) {
    throw new ApiError("conflict", "A container import needs a Linux node and a VM data disk.");
  }
  const work = await mkdtemp(join(disks, ".import-"));
  const mount = join(work, "source");
  const archive = join(work, "data.tar");
  const restored = join(work, "restored");
  const opts = { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" } };
  let mounted = false;
  try {
    await run("mkdir", [mount, restored], opts);
    // Replay only the journal on a private sparse copy, then refuse any remaining damage.
    const copy = join(work, "disk");
    await run("cp", ["--sparse=always", "--reflink=auto", disk, copy], opts);
    await run("e2fsck", ["-E", "journal_only", "-p", copy], opts);
    await run("e2fsck", ["-fn", copy], opts);
    await run("fuse2fs", ["-o", "ro,norecovery,fakeroot", copy, mount], opts);
    await run("mountpoint", ["-q", mount], opts);
    mounted = true;
    for (const name of ["home", "work", "opt"]) {
      if (!(await lstat(join(mount, name))).isDirectory()) throw new Error("Missing VM data folder.");
    }
    // The guest regenerates system overlays for the new base. Never import device nodes from them.
    const metadata = ["--numeric-owner", "--acls", "--xattrs", "--xattrs-include=user.*"];
    const result = await run(
      "tar",
      [
        ...metadata,
        "--sparse",
        "--exclude=./system-upper",
        "--exclude=./lost+found",
        "-cf",
        archive,
        "-C",
        mount,
        ".",
      ],
      opts,
    );
    checkArchiveWarnings(result.stderr);
    // FUSE can synthesize a different inode for every directory entry. Consult ext4 for repeated links.
    const links = new Map<string, string>();
    const pairs: Array<[string, string]> = [];
    const candidates = await run(
      "find",
      [
        ".",
        "-path",
        "./system-upper",
        "-prune",
        "-o",
        "-path",
        "./lost+found",
        "-prune",
        "-o",
        "-type",
        "f",
        "-links",
        "+1",
        "-print0",
      ],
      { ...opts, cwd: mount, maxBuffer: 16 * 1024 * 1024 },
    );
    for (const entry of candidates.stdout.split("\0").filter(Boolean)) {
      if (/["\\\r\n]/.test(entry) || entry.includes("�")) throw new Error("Unrepresentable hard link name");
      const result = await run("debugfs", ["-R", `stat "${entry.slice(1)}"`, copy], opts);
      const inode = /^Inode:\s+(\d+)\s+Type: regular/m.exec(result.stdout)?.[1];
      if (!inode) throw new Error("Could not verify the original hard link.");
      const prior = links.get(inode);
      if (prior) pairs.push([prior, entry]);
      else links.set(inode, entry);
    }
    await run("fusermount", ["-u", mount], opts);
    mounted = false;
    for (const action of ["-xpf", "-df"]) {
      await run(helper, ["userns", "--", "tar", ...metadata, action, archive, "-C", restored], opts);
    }
    for (const [first, next] of pairs) {
      const a = join(restored, first),
        b = join(restored, next);
      await run(helper, ["userns", "--", "cmp", a, b], opts);
      await run(helper, ["userns", "--", "ln", "-fT", a, b], opts);
    }
    await rename(restored, data);
    await rm(disk);
  } finally {
    if (mounted) await run("fusermount", ["-u", mount], opts);
    if (existsSync(restored)) await run(helper, ["remove", restored], opts);
    await rm(work, { recursive: true, force: true });
  }
}
