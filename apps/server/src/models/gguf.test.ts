import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capabilitiesFromTemplate, quantisationOf, readGguf } from "./gguf.js";
import { ggufBytes, writeTinyGguf } from "./testing/fakes.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-gguf-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("GGUF metadata", () => {
  it("reads context length and the cache geometry, skipping the vocabulary", async () => {
    const path = join(dir, "m.gguf");
    writeTinyGguf(path, {
      context: 32768,
      layers: 36,
      heads: 32,
      kvHeads: 8,
      embedding: 4096,
      template: "{% if tools %}x{% endif %}<think>",
    });
    const info = await readGguf(path);
    expect(info).toMatchObject({ architecture: "llama", contextLength: 32768, embedding: false });
    // 36 layers x 8 kv heads x (128 + 128) x 2 bytes.
    expect(info.kvBytesPerToken).toBe(36 * 8 * 256 * 2);
    expect(capabilitiesFromTemplate(info.chatTemplate)).toEqual({ tools: true, reasoning: true });
  });

  it("recognises an embedding model by its pooling type", async () => {
    const path = join(dir, "e.gguf");
    writeTinyGguf(path, { arch: "bert", pooling: true, embedding: 384, heads: 12, kvHeads: 12 });
    expect((await readGguf(path)).embedding).toBe(true);
  });

  it("explains a file that isn't a GGUF", async () => {
    const path = join(dir, "x.gguf");
    writeFileSync(path, "not a model at all");
    await expect(readGguf(path)).rejects.toThrow(/isn't a GGUF/);
  });

  it("explains a file cut short", async () => {
    const path = join(dir, "short.gguf");
    writeFileSync(path, ggufBytes().subarray(0, 60));
    await expect(readGguf(path)).rejects.toThrow(/ends inside/);
  });

  it("finds the quantisation in a file name", () => {
    expect(quantisationOf("Qwen3-8B-Q4_K_M.gguf")).toBe("Q4_K_M");
    expect(quantisationOf("model-IQ3_XS.gguf")).toBe("IQ3_XS");
    expect(quantisationOf("model-bf16.gguf")).toBe("BF16");
    expect(quantisationOf("plain.gguf")).toBeUndefined();
  });
});
