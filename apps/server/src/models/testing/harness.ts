import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@turnpanel/api";
import { Hono } from "hono";
import { type FakeAddon, fakeAddonClient } from "../../addon/testing/fake-addon.js";
import type { AppEnv } from "../../http/app.js";
import { Database } from "../../storage/database.js";
import { Hub } from "../../stream/hub.js";
import { MemoryAudit } from "../../testing/fakes.js";
import { type CreateModelsOptions, createModels, type Models } from "../create-models.js";
import { mountModelEndpoint } from "../endpoint.js";
import type { GatewayCaller } from "../gateway.js";
import type { ClusterModels } from "../service.js";
import type { LocalEngine, ModelsEvent } from "../types.js";
import { FakeAccount, FakeSecrets, GiB, readyModel, seedNode, testConfig } from "./fakes.js";

export const FAKE_SERVER = join(import.meta.dirname, "fake-llama-server.mjs");
export const NODE = "node_studio";

export interface Harness {
  dir: string;
  db: Database;
  hub: Hub;
  events: ModelsEvent[];
  audit: MemoryAudit;
  secrets: FakeSecrets;
  account: FakeAccount;
  models: Models;
  app: Hono<AppEnv>;
  loading: { caller: GatewayCaller; model: string; queuePosition?: number }[];
  vmReserved: { bytes: number };
  /** Adds a ready local model: a row, a folder the fake engine can see, and tells the engine. */
  install(
    name: string,
    gib: number,
    o?: Parameters<typeof readyModel>[4],
  ): Promise<ReturnType<typeof readyModel>>;
  close(): Promise<void>;
}

/** Principals the endpoint's middleware understands: `Bearer job:<space>` and so on. */
export function principalFromHeader(header: string | undefined): Principal | null {
  const m = /^Bearer (job|run|session):?(.*)$/.exec(header ?? "");
  if (!m) return null;
  if (m[1] === "session") return { caller: "session", personId: "usr_sam", spaces: "all", origin: "local" };
  const spaceId = m[2] || "spc_alpha";
  return m[1] === "job"
    ? { caller: "job", personId: "usr_sam", spaces: [spaceId], jobId: "job_one", origin: "internal" }
    : { caller: "run", personId: "usr_sam", spaces: [spaceId], runId: "run_one", origin: "internal" };
}

export async function harness(
  options: Omit<Partial<CreateModelsOptions>, "config"> & {
    engine?: LocalEngine;
    config?: Record<string, string>;
    /** The fake add-on hosted models go through; none plays a build without the add-on. */
    fakeAddon?: FakeAddon;
  } = {},
): Promise<Harness> {
  const { config: configEnv, fakeAddon, ...o } = options;
  const dir = mkdtempSync(join(tmpdir(), "tp-models-"));
  const db = Database.openMemory("cluster");
  seedNode(db, NODE, "studio-mac");
  const hub = new Hub();
  const events: ModelsEvent[] = [];
  hub.subscribe("models", (e) => events.push(e as ModelsEvent));
  const audit = new MemoryAudit();
  const secrets = new FakeSecrets();
  const account = new FakeAccount();
  const loading: Harness["loading"] = [];
  const vmReserved = { bytes: 0 };
  const config = testConfig(configEnv);
  const models = createModels({
    db,
    hub,
    config: () => config,
    dataDir: dir,
    nodeId: NODE,
    nodeName: "studio-mac",
    llamaServer: { binary: process.execPath, args: [FAKE_SERVER, "--fake-load-ms", "20"], env: {} },
    vmReservedBytes: () => vmReserved.bytes,
    physicalBytes: () => 64 * GiB,
    secrets,
    account,
    addon: fakeAddonClient(fakeAddon),
    audit,
    hostedAllowedForSpace: (s) => s === "spc_alpha",
    onLoading: (caller, e) => loading.push({ caller, model: e.model, queuePosition: e.queuePosition }),
    tuning: { pollMs: 5, roomTimeoutMs: 200, downloadRetryDelayMs: 5 },
    ...o,
  });
  await models.start();
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", principalFromHeader(c.req.header("authorization")));
    await next();
  });
  mountModelEndpoint(app, models.endpoint);
  return {
    dir,
    db,
    hub,
    events,
    audit,
    secrets,
    account,
    models,
    app,
    loading,
    vmReserved,
    async install(name, gib, opts) {
      mkdirSync(join(dir, "models", name), { recursive: true });
      const row = readyModel(models.store, NODE, name, gib, opts);
      await models.manager.sync();
      return row;
    },
    async close() {
      await models.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const JOB = { authorization: "Bearer job:spc_alpha", "content-type": "application/json" };

export const clusterOf = (nodes: { id: string; name: string; online: boolean }[]): ClusterModels => ({
  nodes: () => nodes,
  state: () => undefined,
  forward: async () => new Response("{}"),
  move: async () => {},
  download: async () => ({ modelId: "x", name: "x" }),
});
