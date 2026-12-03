/**
 * Reading and inverting SQLite changesets (the binary row-operation format the session extension
 * produces). `node:sqlite` can make and apply a changeset but cannot invert one, and the cluster
 * needs that to undo a write the primary refused (docs/specs/cluster.md section 3).
 *
 * Format: a changeset is a series of table blocks. A block is 0x54 ("T"), the column count as a
 * varint, one primary-key flag byte per column, and the table name ending in a zero byte; then
 * records: an operation byte (insert 18, delete 9, update 23), an "indirect" byte, and the values.
 * An insert has the new row, a delete the old row, an update the old row and then the new one, where
 * a column that did not change is "undefined" in both. A value is a type byte (0 undefined,
 * 1 integer, 2 float, 3 text, 4 blob, 5 null) followed by 8 bytes, or a varint length and the bytes.
 */

const INSERT = 18;
const DELETE = 9;
const UPDATE = 23;

export type ChangeOperation = "insert" | "update" | "delete";

export interface ChangedRow {
  table: string;
  operation: ChangeOperation;
  /** The row before (delete, update); undefined entries are columns that did not change. */
  old?: (string | number | bigint | Uint8Array | null | undefined)[];
  /** The row after (insert, update). */
  new?: (string | number | bigint | Uint8Array | null | undefined)[];
}

interface RawBlock {
  columns: number;
  pk: Buffer;
  name: Buffer;
  records: { op: number; indirect: number; old?: Buffer[]; new?: Buffer[] }[];
}

function readVarint(buf: Buffer, at: number): { value: number; next: number } {
  let value = 0;
  for (let i = 0; i < 9; i += 1) {
    const byte = buf[at + i];
    if (byte === undefined) throw new Error("The changeset ends in the middle of a number.");
    if (i === 8) return { value: value * 256 + byte, next: at + 9 };
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: at + i + 1 };
  }
  throw new Error("The changeset has a number that is too long.");
}

function writeVarint(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff) {
    throw new Error("A changeset length is out of range.");
  }
  const bytes = [value & 0x7f];
  let rest = Math.floor(value / 128);
  while (rest > 0) {
    bytes.unshift((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  return Buffer.from(bytes);
}

function readValue(buf: Buffer, at: number): { raw: Buffer; next: number } {
  const type = buf[at];
  if (type === undefined) throw new Error("The changeset ends in the middle of a value.");
  if (type === 0 || type === 5) return { raw: buf.subarray(at, at + 1), next: at + 1 };
  if (type === 1 || type === 2) {
    if (at + 9 > buf.length) throw new Error("The changeset ends in the middle of a value.");
    return { raw: buf.subarray(at, at + 9), next: at + 9 };
  }
  if (type === 3 || type === 4) {
    const len = readVarint(buf, at + 1);
    const end = len.next + len.value;
    if (end > buf.length) throw new Error("The changeset ends in the middle of a value.");
    return { raw: buf.subarray(at, end), next: end };
  }
  throw new Error(`The changeset has an unknown value type ${type}.`);
}

function parseBlocks(buf: Buffer): RawBlock[] {
  const blocks: RawBlock[] = [];
  let at = 0;
  let block: RawBlock | undefined;
  while (at < buf.length) {
    const lead = buf[at];
    if (lead === 0x54) {
      const cols = readVarint(buf, at + 1);
      const pkEnd = cols.next + cols.value;
      const nameEnd = buf.indexOf(0, pkEnd);
      if (nameEnd < 0) throw new Error("The changeset has a table name with no end.");
      block = {
        columns: cols.value,
        pk: buf.subarray(cols.next, pkEnd),
        name: buf.subarray(pkEnd, nameEnd),
        records: [],
      };
      blocks.push(block);
      at = nameEnd + 1;
      continue;
    }
    if (!block || (lead !== INSERT && lead !== DELETE && lead !== UPDATE)) {
      throw new Error("The changeset is not in the expected format.");
    }
    const indirect = buf[at + 1] ?? 0;
    at += 2;
    const current: RawBlock = block;
    const read = (): Buffer[] => {
      const values: Buffer[] = [];
      for (let i = 0; i < current.columns; i += 1) {
        const v = readValue(buf, at);
        values.push(v.raw);
        at = v.next;
      }
      return values;
    };
    if (lead === INSERT) block.records.push({ op: lead, indirect, new: read() });
    else if (lead === DELETE) block.records.push({ op: lead, indirect, old: read() });
    else {
      const old = read();
      block.records.push({ op: lead, indirect, old, new: read() });
    }
  }
  return blocks;
}

function decode(raw: Buffer): string | number | bigint | Uint8Array | null | undefined {
  switch (raw[0]) {
    case 0:
      return undefined;
    case 1:
      return raw.readBigInt64BE(1) <= BigInt(Number.MAX_SAFE_INTEGER) &&
        raw.readBigInt64BE(1) >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(raw.readBigInt64BE(1))
        : raw.readBigInt64BE(1);
    case 2:
      return raw.readDoubleBE(1);
    case 3: {
      const len = readVarint(raw, 1);
      return raw.subarray(len.next, len.next + len.value).toString("utf8");
    }
    case 4: {
      const len = readVarint(raw, 1);
      return new Uint8Array(raw.subarray(len.next, len.next + len.value));
    }
    default:
      return null;
  }
}

/** The row operations in a changeset, for validation and tests. */
export function readChangeset(changes: Uint8Array): ChangedRow[] {
  const out: ChangedRow[] = [];
  for (const block of parseBlocks(Buffer.from(changes))) {
    const table = block.name.toString("utf8");
    for (const r of block.records) {
      out.push({
        table,
        operation: r.op === INSERT ? "insert" : r.op === DELETE ? "delete" : "update",
        ...(r.old ? { old: r.old.map(decode) } : {}),
        ...(r.new ? { new: r.new.map(decode) } : {}),
      });
    }
  }
  return out;
}

/** The table names a changeset touches, in order of first appearance. */
export function changesetTables(changes: Uint8Array): string[] {
  return [...new Set(parseBlocks(Buffer.from(changes)).map((b) => b.name.toString("utf8")))];
}

/**
 * The changeset that undoes `changes`: inserts become deletes and the reverse, and an update swaps its
 * old and new values (a primary-key column that did not change stays as it is).
 */
export function invertChangeset(changes: Uint8Array): Buffer {
  const parts: Buffer[] = [];
  const blocks = parseBlocks(Buffer.from(changes));
  for (const block of blocks) {
    parts.push(Buffer.from([0x54]), writeVarint(block.columns), block.pk, block.name, Buffer.from([0]));
    // Undoing in reverse order keeps a delete of a parent after the delete of its children.
    for (const r of [...block.records].reverse()) {
      if (r.op === INSERT) parts.push(Buffer.from([DELETE, r.indirect]), ...(r.new as Buffer[]));
      else if (r.op === DELETE) parts.push(Buffer.from([INSERT, r.indirect]), ...(r.old as Buffer[]));
      else {
        const old = r.old as Buffer[];
        const next = r.new as Buffer[];
        const undefinedValue = Buffer.from([0]);
        const before: Buffer[] = [];
        const after: Buffer[] = [];
        for (let i = 0; i < block.columns; i += 1) {
          const isPk = (block.pk[i] ?? 0) !== 0;
          const o = old[i] as Buffer;
          const n = next[i] as Buffer;
          if (isPk && n[0] === 0) {
            before.push(o);
            after.push(undefinedValue);
          } else {
            before.push(n);
            after.push(o);
          }
        }
        parts.push(Buffer.from([UPDATE, r.indirect]), ...before, ...after);
      }
    }
  }
  return Buffer.concat(parts);
}
