import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fstatSync,
  openSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ApiError } from "@turnpanel/api";
import { shareInSpace } from "../spaces/shared-files.js";
import { type HeldDir, holdDir, NOFOLLOW } from "./beneath.js";

/** Copy a regular file between held roots, never following links or replacing a target. */
export async function copyTransferFile(
  sourceRoot: string,
  targetRoot: string,
  relative: string,
  options: { shared?: boolean; reuseIdentical?: boolean } = {},
): Promise<() => void> {
  let source: HeldDir;
  try {
    source = holdDir(sourceRoot, dirname(join(sourceRoot, relative)));
  } catch {
    throw new ApiError(
      "conflict",
      "A source folder is missing or is a link. Restore the source file before trying the transfer again.",
    );
  }
  let target: HeldDir | undefined;
  const name = basename(relative);
  let input: number | undefined;
  let output: number | undefined;
  const created: string[] = [];
  const cleanupDirs = () => {
    for (const path of [...created].reverse()) {
      try {
        const dir = holdDir(targetRoot, dirname(path));
        try {
          rmdirSync(dir.path(basename(path)));
        } finally {
          dir.close();
        }
      } catch {
        /* Keep pre-existing or nonempty folders. */
      }
    }
  };
  try {
    target = holdDir(targetRoot, dirname(join(targetRoot, relative)), {
      create: true,
      created: (path) => {
        created.push(realpathSync(path));
        if (options.shared) shareInSpace(path);
      },
    });
    input = openSync(source.path(name), constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(input);
    if (!stat.isFile()) throw new ApiError("conflict", "Only regular files can be transferred.");
    try {
      output = openSync(
        target.path(name),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        stat.mode & 0o777,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!options.reuseIdentical)
        throw new ApiError("conflict", "A file already exists in the target. Nothing was overwritten.");
      let existing: number | undefined;
      try {
        existing = openSync(target.path(name), constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
        const before = fstatSync(existing);
        const hash = async (fd: number) => {
          const digest = createHash("sha256");
          for await (const piece of createReadStream("", { fd, autoClose: false, start: 0 }))
            digest.update(piece);
          return digest.digest("hex");
        };
        if (!before.isFile() || before.size !== stat.size || (await hash(input)) !== (await hash(existing)))
          throw new ApiError(
            "conflict",
            "The target contains a different file at this attachment or output path. Nothing was overwritten.",
          );
        const current = fstatSync(existing);
        const sourceNow = fstatSync(input);
        if (
          current.size !== before.size ||
          current.mtimeMs !== before.mtimeMs ||
          sourceNow.size !== stat.size ||
          sourceNow.mtimeMs !== stat.mtimeMs
        )
          throw new ApiError("conflict", "A file changed while it was checked. Try the move again.");
        if (options.shared) shareInSpace(target.path(name));
        return () => {}; // An existing identical file belongs to the target, including on rollback.
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(
          "conflict",
          "The target attachment or output must be a regular file, never a link. Nothing was overwritten.",
        );
      } finally {
        if (existing !== undefined) closeSync(existing);
      }
    }
    await pipeline(
      createReadStream("", { fd: input, autoClose: false }),
      createWriteStream("", { fd: output, autoClose: false }),
    );
    const after = fstatSync(input);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
      throw new ApiError("conflict", "A file changed while it was copied. Try again.");
    if (options.shared) shareInSpace(target.path(name));
    return () => {
      const dir = holdDir(targetRoot, dirname(join(targetRoot, relative)));
      try {
        unlinkSync(dir.path(name));
      } finally {
        dir.close();
        cleanupDirs();
      }
    };
  } catch (error) {
    if (output !== undefined && target) unlinkSync(target.path(name));
    cleanupDirs();
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new ApiError(
        "conflict",
        "A source file is missing. Restore it in the source space before trying the transfer again.",
      );
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw new ApiError("conflict", "Files must be regular files, never links. Nothing was overwritten.");
    throw error;
  } finally {
    if (input !== undefined) closeSync(input);
    if (output !== undefined) closeSync(output);
    source.close();
    target?.close();
  }
}
