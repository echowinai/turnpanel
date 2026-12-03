import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { ModelManager } from "./manager.js";
import { ModelStore } from "./store.js";
import { FakeEngine, GiB, readyModel, seedNode } from "./testing/fakes.js";

const NODE = "node_studio";

let db: Database;
let store: ModelStore;
let engine: FakeEngine;
let manager: ModelManager;

beforeEach(() => {
  db = Database.openMemory("cluster");
  seedNode(db, NODE, "studio-mac");
  store = new ModelStore(db);
  engine = new FakeEngine();
  manager = new ModelManager({
    engine,
    store,
    hub: new Hub(),
    nodeId: NODE,
    nodeName: "studio-mac",
    memory: { physicalBytes: () => 64 * GiB, vmReservedBytes: () => 0 },
    pollMs: 2,
  });
});
afterEach(async () => {
  await manager.stop();
  db.close();
});

describe("the embedding engine", () => {
  it("configures and loads embedding models, ignoring old installed chat models", async () => {
    readyModel(store, NODE, "old-chat", 5, { keepLoaded: true });
    const embedding = readyModel(store, NODE, "memory", 1, { embedding: true });
    await manager.start();
    await manager.maintain();
    expect(engine.log).toContain("load memory");
    expect(engine.log).not.toContain("load old-chat");
    expect(manager.state(embedding.id).state).toBe("loaded");
  });

  it("refuses to load a non-embedding row even if requested directly", async () => {
    const chat = readyModel(store, NODE, "old-chat", 1);
    await manager.sync();
    await expect(manager.acquire(chat, { spaceId: "spc_alpha" })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(engine.log).not.toContain("load old-chat");
  });
});
