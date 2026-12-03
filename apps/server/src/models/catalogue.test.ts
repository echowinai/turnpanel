import { afterEach, describe, expect, it } from "vitest";
import { Catalogue, groupModels, safeModelName } from "./catalogue.js";
import { type FakeHub, fakeHuggingFace, redirectFetch, testConfig } from "./testing/fakes.js";

let hub: FakeHub | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

const bytes = (n: number) => Buffer.alloc(n, 1);

async function catalogueFor(
  files: Record<string, { path: string; content: Buffer; noSha?: boolean }[]>,
  env = {},
) {
  hub = await fakeHuggingFace(files);
  return new Catalogue({ config: () => testConfig(env), fetch: redirectFetch(hub.url) });
}

describe("the model catalogue", () => {
  it("searches for GGUF repositories", async () => {
    const c = await catalogueFor({ "example-org/tiny-chat-GGUF": [], "example-org/other-GGUF": [] });
    const found = await c.search("tiny");
    expect(found).toEqual([
      {
        repo: "example-org/tiny-chat-GGUF",
        downloads: 1200,
        likes: 30,
        updatedAt: "2026-09-01T00:00:00Z",
        tags: ["gguf"],
      },
    ]);
  });

  it("lists models with sizes and checksums, grouping shards and attaching a projector", async () => {
    const c = await catalogueFor({
      "example-org/vision-GGUF": [
        { path: "vision-Q4_K_M.gguf", content: bytes(100) },
        { path: "vision-Q8_0.gguf", content: bytes(200) },
        { path: "mmproj-F16.gguf", content: bytes(30) },
        { path: "README.md", content: bytes(5) },
      ],
      "example-org/big-GGUF": [
        { path: "big-Q4_K_M-00001-of-00002.gguf", content: bytes(60) },
        { path: "big-Q4_K_M-00002-of-00002.gguf", content: bytes(50), noSha: true },
      ],
    });
    const vision = await c.models("example-org/vision-GGUF");
    expect(vision.map((m) => [m.name, m.bytes, m.quantisation, m.verifiable, m.mmproj?.path])).toEqual([
      ["vision-Q4_K_M", 130, "Q4_K_M", true, "mmproj-F16.gguf"],
      ["vision-Q8_0", 230, "Q8_0", true, "mmproj-F16.gguf"],
    ]);
    const big = await c.models("example-org/big-GGUF");
    expect(big).toHaveLength(1);
    expect(big[0]).toMatchObject({ name: "big-Q4_K_M", bytes: 110, verifiable: false });
    expect(big[0]?.files.map((f) => f.path)).toEqual([
      "big-Q4_K_M-00001-of-00002.gguf",
      "big-Q4_K_M-00002-of-00002.gguf",
    ]);
  });

  it("says plainly when a repository doesn't exist", async () => {
    const c = await catalogueFor({});
    await expect(c.models("example-org/missing")).rejects.toMatchObject({ code: "not_found" });
  });

  it("is off in air-gapped mode, without making a request", async () => {
    const c = await catalogueFor({}, { TURNPANEL_AIR_GAP: "on" });
    await expect(c.search("x")).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    expect(hub?.requests).toHaveLength(0);
  });

  it("makes safe names", () => {
    expect(safeModelName("Qwen3 8B/Instruct.gguf")).toBe("Qwen3-8B-Instruct");
    expect(groupModels([])).toEqual([]);
  });
});
