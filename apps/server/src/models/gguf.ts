import { open } from "node:fs/promises";

/**
 * Reads the metadata at the start of a GGUF file (name, context length, cache geometry, chat template),
 * so the memory planner and the picker use what the file says instead of guessing. It reads in chunks and
 * skips the tokenizer's big arrays, so a multi-gigabyte file costs a few megabytes of reading.
 */

export interface GgufInfo {
  architecture?: string;
  name?: string;
  contextLength?: number;
  /** Bytes of key-value cache per token of context, at 16-bit precision. */
  kvBytesPerToken?: number;
  chatTemplate?: string;
  embedding: boolean;
  fileType?: number;
}

const CHUNK = 1 << 20;

class Reader {
  private buf = Buffer.alloc(0);
  private bufStart = 0;
  pos = 0;

  constructor(
    private readonly fd: Awaited<ReturnType<typeof open>>,
    private readonly size: number,
  ) {}

  private async fill(length: number): Promise<void> {
    if (this.pos + length > this.size) throw new Error("The file ends inside its metadata.");
    const end = this.bufStart + this.buf.length;
    if (this.pos >= this.bufStart && this.pos + length <= end) return;
    const next = Buffer.alloc(Math.min(Math.max(length, CHUNK), this.size - this.pos));
    const { bytesRead } = await this.fd.read(next, 0, next.length, this.pos);
    this.buf = next.subarray(0, bytesRead);
    this.bufStart = this.pos;
    if (bytesRead < length) throw new Error("The file ends inside its metadata.");
  }

  async take(length: number): Promise<Buffer> {
    await this.fill(length);
    const at = this.pos - this.bufStart;
    this.pos += length;
    return this.buf.subarray(at, at + length);
  }

  skip(length: number): void {
    this.pos += length;
  }

  async u32(): Promise<number> {
    return (await this.take(4)).readUInt32LE(0);
  }

  async u64(): Promise<number> {
    return Number((await this.take(8)).readBigUInt64LE(0));
  }

  /** The string, or undefined when it is longer than `maxKeep` (it is skipped, not read). */
  async str(maxKeep = 0): Promise<string | undefined> {
    const len = await this.u64();
    if (len <= maxKeep) return (await this.take(len)).toString("utf8");
    this.skip(len);
    return undefined;
  }
}

const FIXED_SIZE: Record<number, number> = {
  0: 1,
  1: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  7: 1,
  10: 8,
  11: 8,
  12: 8,
};

async function readNumber(r: Reader, type: number): Promise<number> {
  const b = await r.take(FIXED_SIZE[type] ?? 0);
  switch (type) {
    case 0:
    case 7:
      return b.readUInt8(0);
    case 1:
      return b.readInt8(0);
    case 2:
      return b.readUInt16LE(0);
    case 3:
      return b.readInt16LE(0);
    case 4:
      return b.readUInt32LE(0);
    case 5:
      return b.readInt32LE(0);
    case 6:
      return b.readFloatLE(0);
    case 10:
      return Number(b.readBigUInt64LE(0));
    case 11:
      return Number(b.readBigInt64LE(0));
    default:
      return b.readDoubleLE(0);
  }
}

type Value = number | string | number[] | undefined;

async function readValue(r: Reader, type: number, wanted: boolean): Promise<Value> {
  if (type === 8) return r.str(wanted ? 256 * 1024 : 0);
  if (type === 9) {
    const elementType = await r.u32();
    const count = await r.u64();
    const fixed = FIXED_SIZE[elementType];
    if (fixed !== undefined) {
      if (wanted && count <= 4096) {
        const out: number[] = [];
        for (let i = 0; i < count; i++) out.push(await readNumber(r, elementType));
        return out;
      }
      r.skip(fixed * count);
      return undefined;
    }
    for (let i = 0; i < count; i++) await readValue(r, elementType, false);
    return undefined;
  }
  const fixed = FIXED_SIZE[type];
  if (fixed === undefined) {
    throw new Error(`The file has a metadata type (${type}) this reader doesn't know.`);
  }
  if (wanted) return readNumber(r, type);
  r.skip(fixed);
  return undefined;
}

/** A number, or the average of a per-layer list (some models list their head counts per layer). */
const numeric = (v: Value): number | undefined =>
  typeof v === "number"
    ? v
    : Array.isArray(v) && v.length > 0
      ? v.reduce((a, b) => a + b, 0) / v.length
      : undefined;

/** Reads the metadata, or throws a plain error when the file isn't a GGUF. */
export async function readGguf(path: string): Promise<GgufInfo> {
  const fd = await open(path, "r");
  try {
    const size = (await fd.stat()).size;
    const r = new Reader(fd, size);
    if ((await r.take(4)).toString("latin1") !== "GGUF") {
      throw new Error("That isn't a GGUF model file (it doesn't start with the GGUF marker).");
    }
    const version = await r.u32();
    if (version < 2 || version > 3) {
      throw new Error(`GGUF version ${version} isn't supported. Use a version 2 or 3 file.`);
    }
    await r.u64(); // tensor count
    const kvCount = await r.u64();

    const kv = new Map<string, Value>();
    const keep = (key: string) =>
      key.startsWith("general.") ||
      key === "tokenizer.chat_template" ||
      /\.(context_length|block_count|embedding_length|pooling_type)$/.test(key) ||
      /\.attention\.(head_count|head_count_kv|key_length|value_length)$/.test(key);
    for (let i = 0; i < kvCount; i++) {
      const key = (await r.str(512)) ?? "";
      const type = await r.u32();
      const wanted = keep(key);
      const value = await readValue(r, type, wanted);
      if (wanted && value !== undefined) kv.set(key, value);
    }

    const str = (key: string) => {
      const v = kv.get(key);
      return typeof v === "string" ? v : undefined;
    };
    const arch = str("general.architecture");
    const get = (suffix: string) => (arch ? numeric(kv.get(`${arch}.${suffix}`)) : undefined);
    const layers = get("block_count");
    const heads = get("attention.head_count");
    const kvHeads = get("attention.head_count_kv") ?? heads;
    const emb = get("embedding_length");
    const keyLen = get("attention.key_length") ?? (emb && heads ? emb / heads : undefined);
    const valLen = get("attention.value_length") ?? keyLen;
    return {
      architecture: arch,
      name: str("general.name"),
      contextLength: get("context_length"),
      kvBytesPerToken:
        layers && kvHeads && keyLen && valLen
          ? Math.round(layers * kvHeads * (keyLen + valLen) * 2)
          : undefined,
      chatTemplate: str("tokenizer.chat_template"),
      embedding: (arch ? kv.has(`${arch}.pooling_type`) : false) || arch === "bert" || arch === "nomic-bert",
      fileType: numeric(kv.get("general.file_type")),
    };
  } finally {
    await fd.close();
  }
}

/** Quantisation label from a file name (`Qwen3-8B-Q4_K_M.gguf` gives `Q4_K_M`). */
export function quantisationOf(fileName: string): string | undefined {
  return /(?:^|[-_.])((?:IQ|Q)\d(?:_[A-Z0-9]+)*|BF16|F16|F32|MXFP4)(?=[-_.]|$)/i
    .exec(fileName)?.[1]
    ?.toUpperCase();
}

/** What the chat template says about tools and reasoning, the only signal the file gives. */
export function capabilitiesFromTemplate(template: string | undefined): {
  tools: boolean;
  reasoning: boolean;
} {
  if (!template) return { tools: false, reasoning: false };
  return {
    tools: /\btools?\b/.test(template),
    reasoning: /<think>|enable_thinking|reasoning_content|<\|thinking\|>/.test(template),
  };
}
