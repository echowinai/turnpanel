import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, open, symlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";

interface Entry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  /** The Unix mode, when the archive was made on Unix. */
  mode: number | undefined;
  localOffset: number;
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Unpacks a zip archive (stored and deflated entries, Unix modes and symbolic links, which a macOS app bundle
 * needs) into `dest`. Every entry's CRC is checked; a name or link that points outside `dest` is refused. Enough
 * for Chrome for Testing's archives without a system `unzip`, which minimal Linux servers and Windows lack.
 */
export async function unzip(archive: string, dest: string): Promise<void> {
  const root = resolve(dest);
  const file = await open(archive, "r");
  let entries: Entry[];
  try {
    entries = await readDirectory(file);
    await mkdir(root, { recursive: true });
    for (const e of entries) {
      const target = resolve(root, e.name);
      if (!inside(root, target) || isAbsolute(e.name))
        throw new Error(`The archive names a path outside it: ${e.name}`);
      const type = e.mode !== undefined ? e.mode & S_IFMT : 0;
      if (e.name.endsWith("/") || type === S_IFDIR) {
        await mkdir(target, { recursive: true });
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      const header = Buffer.alloc(30);
      await file.read(header, 0, 30, e.localOffset);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`The archive is damaged at ${e.name}.`);
      const start = e.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (type === S_IFLNK) {
        const linkTarget = Buffer.alloc(e.compressedSize);
        if (e.method !== 0)
          throw new Error(`The archive's link ${e.name} is compressed, which isn't supported.`);
        await file.read(linkTarget, 0, e.compressedSize, start);
        const to = linkTarget.toString("utf8");
        if (isAbsolute(to) || !inside(root, resolve(dirname(target), to)))
          throw new Error(`The archive's link ${e.name} points outside it.`);
        await symlink(to, target);
        continue;
      }
      if (e.method !== 0 && e.method !== 8)
        throw new Error(`The archive's entry ${e.name} uses a compression this can't read (${e.method}).`);
      let crc = 0;
      let size = 0;
      const check = new Transform({
        transform(chunk: Buffer, _enc, done) {
          crc = crc32(chunk, crc);
          size += chunk.length;
          done(null, chunk);
        },
      });
      // createReadStream's end is inclusive, so an empty entry has no range to read.
      const source: Readable =
        e.compressedSize === 0
          ? Readable.from([])
          : createReadStream(archive, { start, end: start + e.compressedSize - 1 });
      const out = createWriteStream(target, { mode: 0o644 });
      if (e.method === 8) await pipeline(source, createInflateRaw(), check, out);
      else await pipeline(source, check, out);
      if (size !== e.size || crc >>> 0 !== e.crc >>> 0)
        throw new Error(`The archive's entry ${e.name} is damaged.`);
      if (e.mode !== undefined && (e.mode & 0o777) !== 0) await chmod(target, e.mode & 0o777);
    }
  } finally {
    await file.close();
  }
}

async function readDirectory(file: Awaited<ReturnType<typeof open>>): Promise<Entry[]> {
  const { size } = await file.stat();
  const tailLength = Math.min(size, 22 + 0xffff);
  const tail = Buffer.alloc(tailLength);
  await file.read(tail, 0, tailLength, size - tailLength);
  let eocd = -1;
  for (let i = tailLength - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This isn't a zip archive.");
  const count = tail.readUInt16LE(eocd + 10);
  const dirSize = tail.readUInt32LE(eocd + 12);
  const dirOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new Error("Zip64 archives aren't supported.");
  const dir = Buffer.alloc(dirSize);
  await file.read(dir, 0, dirSize, dirOffset);
  const entries: Entry[] = [];
  let at = 0;
  for (let n = 0; n < count; n++) {
    if (dir.readUInt32LE(at) !== 0x02014b50) throw new Error("The archive's directory is damaged.");
    const madeBy = dir.readUInt16LE(at + 4) >> 8;
    const nameLength = dir.readUInt16LE(at + 28);
    const extraLength = dir.readUInt16LE(at + 30);
    const commentLength = dir.readUInt16LE(at + 32);
    const external = dir.readUInt32LE(at + 38);
    entries.push({
      method: dir.readUInt16LE(at + 10),
      crc: dir.readUInt32LE(at + 16),
      compressedSize: dir.readUInt32LE(at + 20),
      size: dir.readUInt32LE(at + 24),
      name: dir.toString("utf8", at + 46, at + 46 + nameLength),
      // Made on Unix (3) or macOS (19): the high half of the external attributes is the file's mode.
      mode: madeBy === 3 || madeBy === 19 ? external >>> 16 : undefined,
      localOffset: dir.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
