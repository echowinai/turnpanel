import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { Catalogue } from "./catalogue.js";
import { DownloadService } from "./downloads.js";
import { ModelStore } from "./store.js";
import {
  type FakeHub,
  fakeHuggingFace,
  ggufBytes,
  redirectFetch,
  seedNode,
  testConfig,
} from "./testing/fakes.js";
import type { ModelsEvent } from "./types.js";

const NODE = "node_studio";
const REPO = "example-org/tiny-chat-GGUF";
const TEMPLATE = "{% for tool in tools %}{{ tool }}{% endfor %}";

let dir: string;
let hub: FakeHub;
let db: Database;
let store: ModelStore;
let events: ModelsEvent[];
let changed: number;
let finished: { outcome: string; how: string; error?: string }[];
let service: DownloadService;

const model = ggufBytes({ context: 16384, template: TEMPLATE, padBytes: 20_000 });

function build(): DownloadService {
  const bus = new Hub();
  bus.subscribe("models", (e) => events.push(e as ModelsEvent));
  return new DownloadService({
    catalogue: new Catalogue({ config: () => testConfig(), fetch: redirectFetch(hub.url) }),
    store,
    hub: bus,
    nodeId: NODE,
    modelsDir: join(dir, "models"),
    fetch: redirectFetch(hub.url),
    retryDelayMs: 5,
    progressIntervalMs: 0,
    onChanged: async () => {
      changed += 1;
    },
    onFinished: (e) => finished.push({ outcome: e.outcome, how: e.how, error: e.error }),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tp-dl-"));
  hub = await fakeHuggingFace({
    [REPO]: [
      { path: "tiny-chat-Q4_K_M.gguf", content: model },
      { path: "tiny-chat-Q8_0.gguf", content: ggufBytes({ padBytes: 5000 }), wrongSha: true },
      { path: "tiny-chat-IQ2_XS.gguf", content: ggufBytes({ padBytes: 3000 }), noSha: true },
    ],
  });
  db = Database.openMemory("cluster");
  seedNode(db, NODE, "studio-mac");
  store = new ModelStore(db);
  events = [];
  changed = 0;
  finished = [];
  service = build();
});
afterEach(async () => {
  await service.idle();
  await hub.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const start = (files: string[], o: Record<string, unknown> = {}) =>
  service.start({ repo: REPO, files, embedding: false, keepLoaded: false, by: "usr_sam", ...o });

describe("downloads", () => {
  it("downloads, verifies the checksum, reads the file's metadata and marks the model ready", async () => {
    const row = await start(["tiny-chat-Q4_K_M.gguf"]);
    expect(row).toMatchObject({ name: "tiny-chat-Q4_K_M", state: "downloading", source: `hf:${REPO}` });
    await service.idle();

    const ready = store.getModel(row.id);
    expect(ready).toMatchObject({ state: "ready", contextLength: 16384, bytes: model.length });
    expect(ready?.capabilities.tools).toBe(true);
    expect(ready?.details).toMatchObject({
      files: ["tiny-chat-Q4_K_M.gguf"],
      quantisation: "Q4_K_M",
      repo: REPO,
      architecture: "llama",
    });
    expect(ready?.details.sha256?.["tiny-chat-Q4_K_M.gguf"]).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, "models", "tiny-chat-Q4_K_M", "tiny-chat-Q4_K_M.gguf")).equals(model)).toBe(
      true,
    );
    expect(readdirSync(join(dir, "models", "tiny-chat-Q4_K_M"))).toEqual(["tiny-chat-Q4_K_M.gguf"]);
    expect(changed).toBe(1);
    expect(finished).toEqual([{ outcome: "success", how: "download", error: undefined }]);
  });

  it("publishes progress on the models stream, ending ready", async () => {
    await start(["tiny-chat-Q4_K_M.gguf"]);
    await service.idle();
    const progress = events.filter((e) => e.type === "download.progress");
    expect(progress.length).toBeGreaterThan(1);
    const states = progress.map((e) => (e as { state: string }).state);
    expect(states).toContain("downloading");
    expect(states).toContain("verifying");
    expect(states.at(-1)).toBe("ready");
    const last = progress.at(-1) as { receivedBytes: number; totalBytes: number };
    expect(last.receivedBytes).toBe(last.totalBytes);
  });

  it("resumes from the partial file after the connection drops", async () => {
    hub.breakOnce.set("tiny-chat-Q4_K_M.gguf", 6000);
    const row = await start(["tiny-chat-Q4_K_M.gguf"]);
    await service.idle();
    expect(store.getModel(row.id)?.state).toBe("ready");
    const ranges = hub.requests.filter((r) => r.url.includes("/resolve/")).map((r) => r.range);
    expect(ranges[0]).toBeUndefined();
    expect(ranges[1]).toMatch(/^bytes=\d+-$/);
    expect(Number(/\d+/.exec(ranges[1] ?? "")?.[0])).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "models", "tiny-chat-Q4_K_M", "tiny-chat-Q4_K_M.gguf")).equals(model)).toBe(
      true,
    );
  });

  it("picks up an interrupted download after a restart without starting over", async () => {
    const row = await start(["tiny-chat-Q4_K_M.gguf"]);
    await service.idle();
    // Fake the state a crash leaves: a row still downloading, half the file as .part.
    store.updateModel(row.id, {
      state: "downloading",
      capabilities: { ...row.capabilities, embedding: true },
    });
    const folder = join(dir, "models", "tiny-chat-Q4_K_M");
    rmSync(join(folder, "tiny-chat-Q4_K_M.gguf"));
    writeFileSync(join(folder, "tiny-chat-Q4_K_M.gguf.part"), model.subarray(0, 9000));
    hub.requests.length = 0;

    service = build();
    await service.resumeInterrupted();
    await service.idle();
    expect(store.getModel(row.id)?.state).toBe("ready");
    expect(hub.requests.find((r) => r.url.includes("/resolve/"))?.range).toBe("bytes=9000-");
    expect(readFileSync(join(folder, "tiny-chat-Q4_K_M.gguf")).equals(model)).toBe(true);
  });

  it("rejects a file that doesn't match the repository's checksum, and deletes it", async () => {
    const row = await start(["tiny-chat-Q8_0.gguf"]);
    await service.idle();
    expect(store.getModel(row.id)?.state).toBe("failed");
    expect(existsSync(join(dir, "models", "tiny-chat-Q8_0", "tiny-chat-Q8_0.gguf"))).toBe(false);
    expect(finished[0]).toMatchObject({ outcome: "failure" });
    expect(finished[0]?.error).toMatch(/didn't match the checksum/);
    const failedEvent = events.filter((e) => e.type === "download.progress").at(-1) as {
      state: string;
      error?: string;
    };
    expect(failedEvent.state).toBe("failed");
  });

  it("downloads a file the repository gives no checksum for", async () => {
    const row = await start(["tiny-chat-IQ2_XS.gguf"]);
    await service.idle();
    expect(store.getModel(row.id)?.state).toBe("ready");
  });

  it("lets a failed download be started again", async () => {
    const row = await start(["tiny-chat-Q8_0.gguf"]);
    await service.idle();
    expect(store.getModel(row.id)?.state).toBe("failed");
    const again = await start(["tiny-chat-Q8_0.gguf"]);
    expect(again.id).toBe(row.id);
    await service.idle();
  });

  it("refuses a second copy of a model the node already has", async () => {
    await start(["tiny-chat-Q4_K_M.gguf"]);
    await service.idle();
    await expect(start(["tiny-chat-Q4_K_M.gguf"])).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses files the repository doesn't list as one model", async () => {
    await expect(start(["nothing.gguf"])).rejects.toMatchObject({ code: "not_found" });
  });

  it("says how much space it needs against what is free", async () => {
    vi.spyOn(service, "freeBytes").mockResolvedValue(1024);
    await expect(start(["tiny-chat-Q4_K_M.gguf"])).rejects.toMatchObject({
      code: "quota_exceeded",
      message: expect.stringMatching(/needs .* more disk space; 1 MB is free/),
    });
    expect(store.listModels()).toEqual([]);
  });

  it("cancels a download and deletes what was fetched", async () => {
    hub.breakOnce.set("tiny-chat-Q4_K_M.gguf", 6000);
    const row = await start(["tiny-chat-Q4_K_M.gguf"]);
    await service.cancel(row.id);
    expect(store.getModel(row.id)).toBeUndefined();
    expect(existsSync(join(dir, "models", "tiny-chat-Q4_K_M"))).toBe(false);
    expect(
      events.filter((e) => e.type === "download.progress").map((e) => (e as { state: string }).state),
    ).toContain("cancelled");
  });

  it("is switched off in air-gapped mode", async () => {
    const offline = new DownloadService({
      catalogue: new Catalogue({
        config: () => testConfig({ TURNPANEL_AIR_GAP: "on" }),
        fetch: redirectFetch(hub.url),
      }),
      store,
      hub: new Hub(),
      nodeId: NODE,
      modelsDir: join(dir, "models"),
      onChanged: async () => {},
    });
    await expect(
      offline.start({
        repo: REPO,
        files: ["tiny-chat-Q4_K_M.gguf"],
        embedding: false,
        keepLoaded: false,
        by: null,
      }),
    ).rejects.toMatchObject({
      code: "unavailable_in_air_gap",
    });
    expect(hub.requests).toEqual([]);
  });
});

describe("importing a file from the node", () => {
  const source = () => join(dir, "incoming", "my-model-Q5_K_M.gguf");
  beforeEach(() => {
    mkdirSync(join(dir, "incoming"), { recursive: true });
    writeFileSync(source(), model);
  });

  it("copies it into the models folder and reads its metadata", async () => {
    const row = await service.importPath({
      path: source(),
      move: false,
      embedding: false,
      keepLoaded: false,
      by: "usr_sam",
    });
    await service.idle();
    expect(store.getModel(row.id)).toMatchObject({
      name: "my-model-Q5_K_M",
      state: "ready",
      contextLength: 16384,
      source: `file:${source()}`,
    });
    expect(existsSync(source())).toBe(true);
    expect(statSync(join(dir, "models", "my-model-Q5_K_M", "my-model-Q5_K_M.gguf")).size).toBe(model.length);
    expect(finished).toEqual([{ outcome: "success", how: "import", error: undefined }]);
    expect(hub.requests).toEqual([]);
  });

  it("can move the file instead", async () => {
    await service.importPath({
      path: source(),
      name: "My Model",
      move: true,
      embedding: false,
      keepLoaded: false,
      by: null,
    });
    await service.idle();
    expect(existsSync(source())).toBe(false);
    expect(store.findModel(NODE, "My-Model")?.state).toBe("ready");
  });

  it("marks an embedding model and keeps it loaded", async () => {
    const e = join(dir, "incoming", "mini-embed.gguf");
    writeFileSync(e, ggufBytes({ arch: "bert", pooling: true, embedding: 384, heads: 12, kvHeads: 12 }));
    const row = await service.importPath({
      path: e,
      move: false,
      embedding: false,
      keepLoaded: false,
      by: null,
    });
    await service.idle();
    expect(store.getModel(row.id)).toMatchObject({ keepLoaded: true, capabilities: { embedding: true } });
  });

  it("explains a file that isn't a model, and a path that doesn't exist", async () => {
    const junk = join(dir, "incoming", "junk.gguf");
    writeFileSync(junk, "hello");
    await expect(
      service.importPath({ path: junk, move: false, embedding: false, keepLoaded: false, by: null }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("isn't a GGUF"),
    });
    await expect(
      service.importPath({
        path: join(dir, "nope.gguf"),
        move: false,
        embedding: false,
        keepLoaded: false,
        by: null,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a name the node already uses", async () => {
    await service.importPath({ path: source(), move: false, embedding: false, keepLoaded: false, by: null });
    await service.idle();
    await expect(
      service.importPath({ path: source(), move: false, embedding: false, keepLoaded: false, by: null }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("removes a model's files and row", async () => {
    const row = await service.importPath({
      path: source(),
      move: false,
      embedding: false,
      keepLoaded: false,
      by: null,
    });
    await service.idle();
    await service.remove(row.id);
    expect(store.getModel(row.id)).toBeUndefined();
    expect(existsSync(join(dir, "models", "my-model-Q5_K_M"))).toBe(false);
  });
});
