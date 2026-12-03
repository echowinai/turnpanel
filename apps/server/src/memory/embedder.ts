/**
 * What turns text into vectors for memory search (memory-and-skills.md §3).
 *
 * The model manager plugs in here: once a memory embedding model is placed on the node
 * (models.md §2) it provides an `Embedder` with a distinct `id` and the same dimension, and
 * the memory store is given it through `MemoryStoreDeps.embedder`. When the id changes, the
 * store re-embeds every memory. Until then `HashingEmbedder` is used.
 */
export const EMBEDDING_DIMENSION = 384;

export interface Embedder {
  /** Names the model and version. A different id means stored vectors are stale. */
  readonly id: string;
  /** Must equal EMBEDDING_DIMENSION: the memory_vectors table is created at that size. */
  readonly dimension: typeof EMBEDDING_DIMENSION;
  /** One unit-length vector per text, in order. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

function fnv1a(text: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Deterministic local fallback: feature hashing of words, word prefixes and word pairs into 384
 * signed buckets. It captures shared vocabulary, not meaning, which is enough to rank memories
 * that talk about the same things and needs no model download.
 */
export class HashingEmbedder implements Embedder {
  readonly id = "hashing-v1";
  readonly dimension = EMBEDDING_DIMENSION;

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vector(t));
  }

  private vector(text: string): Float32Array {
    const v = new Float32Array(EMBEDDING_DIMENSION);
    const add = (feature: string, weight: number) => {
      const slot = fnv1a(feature, 0) % EMBEDDING_DIMENSION;
      const sign = fnv1a(feature, 0x9e3779b9) & 1 ? 1 : -1;
      v[slot] = (v[slot] ?? 0) + sign * weight;
    };
    const words = tokens(text);
    for (const [i, w] of words.entries()) {
      add(`w:${w}`, 1);
      // A shared prefix stands in for stemming: release, releases, releasing.
      if (w.length > 5) add(`p:${w.slice(0, 5)}`, 0.5);
      const next = words[i + 1];
      if (next) add(`b:${w} ${next}`, 0.5);
    }
    let norm = 0;
    for (const x of v) norm += x * x;
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < v.length; i++) v[i] = (v[i] ?? 0) / norm;
    return v;
  }
}
