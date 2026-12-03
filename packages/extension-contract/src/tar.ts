/**
 * A small ustar reader and writer: regular files only, so a package can never hold a link or a
 * device that an unpacker might follow. Times are zero so the same package always has the same bytes.
 */
export interface TarEntry {
  path: string;
  data: Uint8Array;
  executable?: boolean;
}

const BLOCK = 512;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function putString(block: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encoder.encode(value);
  if (bytes.length > length) throw new Error(`"${value}" doesn't fit a tar header field.`);
  block.set(bytes, offset);
}

function putOctal(block: Uint8Array, offset: number, length: number, value: number): void {
  putString(block, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

/** ustar keeps a path in a 100 byte name and a 155 byte prefix, split at a slash. */
function splitPath(path: string): { prefix: string; name: string } {
  if (encoder.encode(path).length <= 100) return { prefix: "", name: path };
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100) return { prefix, name };
  }
  throw new Error(`The path ${path} is too long for a package.`);
}

export function writeTar(entries: readonly TarEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(BLOCK);
    const { prefix, name } = splitPath(entry.path);
    putString(header, 0, 100, name);
    putOctal(header, 100, 8, entry.executable ? 0o755 : 0o644);
    putOctal(header, 108, 8, 0);
    putOctal(header, 116, 8, 0);
    putOctal(header, 124, 12, entry.data.length);
    putOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156); // the checksum is computed with its own field as spaces
    header[156] = 0x30; // regular file
    putString(header, 257, 6, "ustar\0");
    putString(header, 263, 2, "00");
    putString(header, 345, 155, prefix);
    let sum = 0;
    for (const byte of header) sum += byte;
    putString(header, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    parts.push(header, entry.data, new Uint8Array((BLOCK - (entry.data.length % BLOCK)) % BLOCK));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function readString(block: Uint8Array, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return decoder.decode(end === -1 ? field : field.subarray(0, end));
}

function readOctal(block: Uint8Array, offset: number, length: number): number {
  const text = readString(block, offset, length).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error("A tar header holds a number that isn't valid.");
  return Number.parseInt(text, 8);
}

export function readTar(bytes: Uint8Array, limits: { files: number; fileBytes: number }): TarEntry[] {
  const entries: TarEntry[] = [];
  let at = 0;
  while (at + BLOCK <= bytes.length) {
    const header = bytes.subarray(at, at + BLOCK);
    if (header.every((b) => b === 0)) break;
    const stored = readOctal(header, 148, 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
    if (sum !== stored) throw new Error("A tar header's checksum is wrong, so the file is damaged.");
    const type = String.fromCharCode(header[156] ?? 0x30);
    const size = readOctal(header, 124, 12);
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    at += BLOCK;
    if (type === "5") continue; // a folder entry carries nothing
    if (type !== "0" && type !== "\0") {
      throw new Error(`${path} is a link or special file (type ${type}). Packages hold only regular files.`);
    }
    if (size > limits.fileBytes) throw new Error(`${path} is larger than ${limits.fileBytes} bytes.`);
    if (entries.length >= limits.files + 2) throw new Error("The package holds too many files.");
    if (at + size > bytes.length) throw new Error("The package ends in the middle of a file.");
    entries.push({
      path,
      data: bytes.slice(at, at + size),
      executable: (readOctal(header, 100, 8) & 0o111) !== 0,
    });
    at += Math.ceil(size / BLOCK) * BLOCK;
  }
  return entries;
}
