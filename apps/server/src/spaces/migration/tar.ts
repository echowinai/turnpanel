/**
 * The tar a migration moves folders in (space-migration.md §4): what the guest agent's `fs.pack` makes and
 * `fs.unpack` takes, written and read here for the folders the server reaches on the host. POSIX ustar with PAX
 * records for what doesn't fit; GNU long names are read too.
 */

export type TarType = "file" | "dir" | "symlink" | "other";

export interface TarEntry {
  /** Relative to the packed folder, with `/` separators; a directory's has no trailing slash here. */
  path: string;
  type: TarType;
  size: number;
  /** Permission and set-id bits. */
  mode: number;
  mtime: Date;
  linkTarget: string;
  /** The owner's Linux user name, or "" for the space (space-migration.md §4, "Ownership"). */
  uname: string;
}

const BLOCK = 512;

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function put(header: Buffer, offset: number, width: number, text: string): void {
  header.write(text.slice(0, width), offset, width, "utf8");
}

function fitsUstar(text: string, width: number): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ustar fields must be plain ASCII
  return Buffer.byteLength(text) <= width && /^[\x01-\x7f]*$/.test(text);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body);
  // The record's length counts its own digits.
  for (;;) {
    const total = Buffer.byteLength(String(length)) + Buffer.byteLength(body);
    if (total === length) break;
    length = total;
  }
  return `${length}${body}`;
}

function rawHeader(fields: {
  name: string;
  mode: number;
  size: number;
  mtime: number;
  typeflag: string;
  linkname: string;
  uname: string;
}): Buffer {
  const h = Buffer.alloc(BLOCK);
  put(h, 0, 100, fields.name);
  put(h, 100, 8, octal(fields.mode & 0o7777, 8));
  put(h, 108, 8, octal(0, 8));
  put(h, 116, 8, octal(0, 8));
  put(h, 124, 12, octal(Math.min(fields.size, 0o77777777777), 12));
  put(h, 136, 12, octal(Math.max(0, Math.min(fields.mtime, 0o77777777777)), 12));
  h.write("        ", 148, 8, "ascii");
  put(h, 156, 1, fields.typeflag);
  put(h, 157, 100, fields.linkname);
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  put(h, 265, 32, fields.uname);
  let sum = 0;
  for (const byte of h) sum += byte;
  put(h, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

/** The header blocks of one entry, with a PAX record ahead of it when a field doesn't fit ustar. */
export function tarHeader(entry: TarEntry): Buffer {
  const name = entry.type === "dir" ? `${entry.path}/` : entry.path;
  const pax: string[] = [];
  if (!fitsUstar(name, 100)) pax.push(paxRecord("path", name));
  if (!fitsUstar(entry.linkTarget, 100)) pax.push(paxRecord("linkpath", entry.linkTarget));
  if (!fitsUstar(entry.uname, 32)) pax.push(paxRecord("uname", entry.uname));
  if (entry.size > 0o77777777777) pax.push(paxRecord("size", String(entry.size)));
  const mtime = Math.floor(entry.mtime.getTime() / 1000);
  const typeflag = entry.type === "dir" ? "5" : entry.type === "symlink" ? "2" : "0";
  const header = rawHeader({
    // The PAX record holds the real name; this one is only for readers without PAX.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ustar fields must be plain ASCII
    name: fitsUstar(name, 100) ? name : name.slice(-99).replace(/[^\x01-\x7f]/g, "_"),
    mode: entry.mode,
    size: entry.type === "file" ? entry.size : 0,
    mtime,
    typeflag,
    linkname: fitsUstar(entry.linkTarget, 100) ? entry.linkTarget : "",
    uname: fitsUstar(entry.uname, 32) ? entry.uname : "",
  });
  if (pax.length === 0) return header;
  const body = Buffer.from(pax.join(""), "utf8");
  const paxHeader = rawHeader({
    name: "PaxHeader",
    mode: 0o644,
    size: body.length,
    mtime,
    typeflag: "x",
    linkname: "",
    uname: "",
  });
  return Buffer.concat([paxHeader, body, padding(body.length), header]);
}

/** Zeros that bring `size` bytes up to a whole block. */
export function padding(size: number): Buffer {
  const rest = size % BLOCK;
  return Buffer.alloc(rest === 0 ? 0 : BLOCK - rest);
}

/** The two zero blocks that end an archive. */
export const TAR_END = Buffer.alloc(BLOCK * 2);

function readString(block: Buffer, offset: number, width: number): string {
  const slice = block.subarray(offset, offset + width);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? width : end).toString("utf8");
}

function readNumber(block: Buffer, offset: number, width: number): number {
  const first = block[offset] ?? 0;
  if (first & 0x80) {
    // Base-256, for values octal can't hold.
    let value = first & 0x7f;
    for (let i = 1; i < width; i++) value = value * 256 + (block[offset + i] ?? 0);
    return value;
  }
  const text = readString(block, offset, width).trim();
  return text ? Number.parseInt(text, 8) : 0;
}

function parsePax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    const space = body.indexOf(0x20, i);
    if (space === -1) break;
    const length = Number(body.subarray(i, space).toString("ascii"));
    if (!Number.isFinite(length) || length <= 0) break;
    const record = body.subarray(space + 1, i + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += length;
  }
  return out;
}

export interface TarSink {
  /** A new entry; its bytes follow in `data` calls. */
  entry(entry: TarEntry): void;
  data(bytes: Buffer): void;
  /** The entry's last byte has come. */
  endEntry(): void;
}

/**
 * Reads a tar pushed in pieces of any size. Entries and their bytes go to the sink as they complete, so a large
 * archive is never held whole.
 */
export class TarParser {
  private pending = Buffer.alloc(0);
  private remaining = 0;
  private skip = 0;
  private extended: Record<string, string> = {};
  private longName: string | undefined;
  private longLink: string | undefined;
  private collecting: { kind: "x" | "L" | "K" | "g"; size: number; parts: Buffer[] } | undefined;
  private inEntry = false;
  private done = false;

  constructor(private readonly sink: TarSink) {}

  push(chunk: Uint8Array): void {
    this.pending = this.pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.pending, chunk]);
    for (;;) {
      if (this.done) {
        this.pending = Buffer.alloc(0);
        return;
      }
      if (this.remaining > 0) {
        if (this.pending.length === 0) return;
        const take = this.pending.subarray(0, Math.min(this.remaining, this.pending.length));
        this.pending = this.pending.subarray(take.length);
        this.remaining -= take.length;
        if (this.collecting) this.collecting.parts.push(Buffer.from(take));
        else this.sink.data(take);
        if (this.remaining > 0) return;
        continue;
      }
      if (this.skip > 0) {
        const take = Math.min(this.skip, this.pending.length);
        this.pending = this.pending.subarray(take);
        this.skip -= take;
        if (this.skip > 0) return;
        this.finishBody();
        continue;
      }
      if (this.collecting || this.inEntry) {
        this.finishBody();
        continue;
      }
      if (this.pending.length < BLOCK) return;
      const block = this.pending.subarray(0, BLOCK);
      this.pending = this.pending.subarray(BLOCK);
      if (block.every((b) => b === 0)) {
        this.done = true;
        continue;
      }
      this.header(Buffer.from(block));
    }
  }

  /** Whether the end-of-archive blocks have come. */
  get finished(): boolean {
    return this.done;
  }

  private header(block: Buffer): void {
    const typeflag = String.fromCharCode(block[156] ?? 0);
    const size = readNumber(block, 124, 12);
    if (typeflag === "x" || typeflag === "L" || typeflag === "K" || typeflag === "g") {
      this.collecting = { kind: typeflag, size, parts: [] };
      this.remaining = size;
      this.skip = padding(size).length;
      if (size === 0 && this.skip === 0) this.finishBody();
      return;
    }
    const prefix = readString(block, 345, 155);
    let path = readString(block, 0, 100);
    if (prefix && block.subarray(257, 262).toString("ascii") === "ustar") path = `${prefix}/${path}`;
    path = this.extended.path ?? this.longName ?? path;
    const linkTarget = this.extended.linkpath ?? this.longLink ?? readString(block, 157, 100);
    const uname = this.extended.uname ?? readString(block, 265, 32);
    const realSize = this.extended.size ? Number(this.extended.size) : size;
    const mtime = this.extended.mtime
      ? new Date(Number(this.extended.mtime) * 1000)
      : new Date(readNumber(block, 136, 12) * 1000);
    this.extended = {};
    this.longName = undefined;
    this.longLink = undefined;
    const type: TarType =
      typeflag === "5"
        ? "dir"
        : typeflag === "2"
          ? "symlink"
          : typeflag === "0" || typeflag === "\0" || typeflag === "7"
            ? "file"
            : "other";
    const clean = path.replace(/\/+$/, "");
    this.sink.entry({
      path: clean,
      type,
      size: type === "file" ? realSize : 0,
      mode: readNumber(block, 100, 8) & 0o7777,
      mtime,
      linkTarget,
      uname,
    });
    // Only regular files (and links' nothing) carry bytes we pass on; anything else's are skipped.
    const bodySize = type === "file" ? realSize : size;
    if (type === "file") this.remaining = bodySize;
    else this.skip = bodySize;
    this.skip += padding(bodySize).length;
    this.inEntry = true;
    if (this.remaining === 0 && this.skip === 0) this.finishBody();
  }

  private finishBody(): void {
    if (this.collecting) {
      const body = Buffer.concat(this.collecting.parts);
      if (this.collecting.kind === "x") this.extended = { ...this.extended, ...parsePax(body) };
      else if (this.collecting.kind === "L") this.longName = body.toString("utf8").replace(/\0+$/, "");
      else if (this.collecting.kind === "K") this.longLink = body.toString("utf8").replace(/\0+$/, "");
      this.collecting = undefined;
      return;
    }
    if (this.inEntry) {
      this.inEntry = false;
      this.sink.endEntry();
    }
  }
}
