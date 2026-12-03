import { lstat, mkdir, readlink, realpath, rename, rm, rmdir, symlink } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Link native loading to the shared skills folder. HarnessSync imports first, with secret checks, revisions and
 * conflict copies. Linking never imports raw files: a replaced folder is preserved beside the link.
 */
export interface SkillsLink {
  user: string;
  /** The space's skills folder as the harness sees it (`/space/skills` in a VM). */
  target: string;
  link: string;
}

/**
 * The same steps as `linkSkillsOnDisk`, for a launcher that can only run a program as the user (a space VM). Run as
 * `sh -c <script> sh <target> <link>`. Native imports belong to HarnessSync.
 */
export const LINK_SKILLS_SCRIPT = `set -eu
target=$1 link=$2
mkdir -p "$target"
if [ -d "$link" ] && [ ! -L "$link" ]; then
  rmdir "$link" 2>/dev/null || mv "$link" "$link.old-$(date +%s)"
fi
if [ "$(readlink "$link" 2>/dev/null || true)" != "$target" ]; then
  rm -f "$link"
  mkdir -p "$(dirname "$link")"
  ln -s "$target" "$link"
fi
`;

/** `LINK_SKILLS_SCRIPT` with Node's file system, for a launcher on the host (macOS, Linux and Windows). */
export async function linkSkillsOnDisk(opts: SkillsLink): Promise<string[]> {
  const { target, link } = opts;
  await mkdir(target, { recursive: true });
  const moved: string[] = [];
  const at = await lstat(link).catch(() => undefined);
  if (at?.isDirectory()) {
    await rmdir(link).catch(() => rename(link, `${link}.old-${Math.floor(Date.now() / 1000)}`));
  } else if (at?.isSymbolicLink()) {
    if (await sameFolder(link, target)) return moved;
    await rm(link, { force: true });
  } else if (at) {
    await rm(link, { force: true });
  }
  await mkdir(dirname(link), { recursive: true });
  // A junction on Windows: a folder link that needs no administrator.
  await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
  return moved;
}

async function sameFolder(link: string, target: string): Promise<boolean> {
  try {
    return (await realpath(link)) === (await realpath(target)) || (await readlink(link)) === target;
  } catch {
    return false;
  }
}

/** A job's notice for skills moved into the space's skills, or undefined when none were. */
export function skillsMovedNotice(
  harness: string,
  from: string,
  names: readonly string[],
): { level: "info"; code: string; text: string } | undefined {
  if (names.length === 0) return undefined;
  const list = names.join(", ");
  return {
    level: "info",
    code: "skills_moved",
    text: `${harness} had saved ${names.length === 1 ? "the skill" : "the skills"} ${list} in ${from}. ${names.length === 1 ? "It is" : "They are"} now in the space's skills, where every job and harness can use ${names.length === 1 ? "it" : "them"}.`,
  };
}
