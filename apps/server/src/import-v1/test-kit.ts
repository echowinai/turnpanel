import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AppProjects } from "../apps/project.js";
import { ProgramState } from "../automations/state.js";
import { Harness } from "../identity/harness.js";
import { HashingEmbedder } from "../memory/embedder.js";
import { MemoryStore } from "../memory/memory-store.js";
import { ModelStore } from "../models/store.js";
import { testConfig, writeTinyGguf } from "../models/testing/fakes.js";
import { SpaceSecrets } from "../secrets/store.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { SkillStore } from "../skills/skill-store.js";
import { SpaceStore } from "../spaces/space-store.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import type { ImportDeps, ImportHooks, SpaceHandle } from "./deps.js";
import { V1Importer } from "./importer.js";
import { osKeySource } from "./v1-secrets.js";

/** Test doubles and a fictional v1 install for the importer's tests. Fictional people, example.org addresses. */

export const FIXTURE_ROOT = fileURLToPath(new URL("./fixtures/v1-install", import.meta.url));

/** Copies the fixture install to a temp folder, pointing attachment paths at the copy, and adds the model file. */
export function copyFixtureInstall(opts: { dropAccount?: boolean } = {}): {
  dir: string;
  home: string;
  appData: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "tp-v1-"));
  cpSync(FIXTURE_ROOT, dir, { recursive: true });
  const home = join(dir, "home");
  const appData = join(home, ".config", "TurnPanel");
  const rewrite = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const p = join(folder, name);
      if (statSync(p).isDirectory()) rewrite(p);
      else if (name.endsWith(".json")) {
        const text = readFileSync(p, "utf8");
        if (text.includes("__APPDATA__"))
          writeFileSync(p, text.replaceAll("__APPDATA__", JSON.stringify(appData).slice(1, -1))); // escaped: Windows paths hold backslashes
      }
    }
  };
  rewrite(join(home, ".turnpanel"));
  writeTinyGguf(join(appData, "models", "tiny-chat", "tiny-chat-Q4_K_M.gguf"), {
    context: 4096,
    padBytes: 2048,
  });
  if (opts.dropAccount) {
    const f = join(appData, "settings.json");
    const s = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
    s.account = {};
    writeFileSync(f, JSON.stringify(s));
  }
  return { dir, home, appData };
}

/** Every file under a folder with its hash: two snapshots equal means nothing in it changed. */
export function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const info = statSync(p);
      if (info.isDirectory()) {
        out[`${relative(root, p).split(sep).join("/")}/`] = "dir";
        walk(p);
      } else
        out[relative(root, p).split(sep).join("/")] = createHash("sha256")
          .update(readFileSync(p))
          .digest("hex");
    }
  };
  walk(root);
  return out;
}

export interface ImportRig {
  v1: { dir: string; home: string; appData: string };
  dataDir: string;
  h: Harness;
  deps: ImportDeps;
  importer: V1Importer;
  superSpaceId: string;
  handles: Map<string, SpaceHandle>;
  kv: Map<string, Map<string, unknown>>;
  providerCalls: { name: string; kind: string; apiKey?: string | undefined }[];
  events: {
    state: string;
    step: { id: string; status: string; done: number; total: number };
    error: string | null;
  }[];
  consent: { id: string; personId: string }[];
  /** A second importer over the same folders and databases, as after a restart. */
  again(hooks?: ImportHooks): V1Importer;
  close(): void;
}

export function makeRig(
  o: {
    hooks?: ImportHooks;
    canRunSpaces?: boolean;
    dropAccount?: boolean;
    apps?: boolean;
    keyFile?: boolean;
  } = {},
): ImportRig {
  const v1 = copyFixtureInstall(o.dropAccount ? { dropAccount: true } : {});
  const dataDir = mkdtempSync(join(tmpdir(), "tp-v2-data-"));
  const h = new Harness();
  const cluster = h.db;
  const t = "2030-01-01T00:00:00Z";
  const superSpaceId = "spc_super";
  cluster.run(
    "insert into spaces (id, name, kind, home_node_id, resources, network_policy, created_at) values (?, 'Super Space', 'super', 'node_a', ?, ?, ?)",
    [
      superSpaceId,
      JSON.stringify({ vcpus: 1, memoryMiB: 1024, diskGiB: 20 }),
      JSON.stringify({ mode: "open", extraPorts: [] }),
      t,
    ],
  );
  // The identity harness seeds two spaces with empty settings; the importer's tests want only their own.
  cluster.run("delete from spaces where kind = 'regular'");
  cluster.run("insert into workspace (id, name, created_at) values ('wsp_test', 'Test', ?)", [t]);
  const spaces = new SpaceStore(cluster);
  const hub = new Hub();
  const handles = new Map<string, SpaceHandle>();
  const dbs = new Map<string, Database>();
  const kv = new Map<string, Map<string, unknown>>();
  const consent: { id: string; personId: string }[] = [];
  const embedder = new HashingEmbedder();
  const dbFor = (spaceId: string): Database => {
    let db = dbs.get(spaceId);
    if (!db) {
      db = Database.openMemory("space");
      dbs.set(spaceId, db);
    }
    return db;
  };
  const folderOf = (spaceId: string): string => {
    const f = join(dataDir, "spaces", spaceId, "folder");
    mkdirSync(f, { recursive: true });
    return f;
  };
  const handle = (spaceId: string): SpaceHandle => {
    const existing = handles.get(spaceId);
    if (existing) return existing;
    const db = dbFor(spaceId);
    const folder = folderOf(spaceId);
    const memory = new MemoryStore({ spaceId, folder, db, embedder: () => embedder, debounceMs: 10 });
    const skills = new SkillStore({ spaceId, folder, db });
    const registered = new Map<string, string>();
    const made: SpaceHandle = {
      spaceId,
      folder,
      db,
      state: new ProgramState(db),
      syncMemory: () => memory.sync({ silent: true }),
      syncSkills: () => skills.sync(),
      automations: {
        sync: () => {
          for (const f of readdirSync(join(folder, "automations"))) registered.set(f, `aut_${f}`);
        },
        list: () => [...registered].map(([file, id]) => ({ id, file })),
        consent: (id, personId) => {
          if (!consent.some((c) => c.id === id && c.personId === personId)) consent.push({ id, personId });
        },
      },
    };
    handles.set(spaceId, made);
    return made;
  };
  const projects = new AppProjects(folderOf);
  const modelsDir = join(dataDir, "models");
  const providerCalls: ImportRig["providerCalls"] = [];
  const events: ImportRig["events"] = [];
  hub.subscribe("workspace:import", (e) => events.push(e as ImportRig["events"][number]));
  const workspaceKey = randomBytes(32);
  const nodeKey = randomBytes(32);
  const build = (hooks?: ImportHooks): ImportDeps => ({
    dataDir,
    cluster,
    identity: h.ctx,
    spaces,
    hub,
    config: () => testConfig(),
    nodeId: "node_a",
    superSpaceId,
    canRunSpaces: o.canRunSpaces ?? true,
    detect: { platform: "linux", home: v1.home },
    v1Key: osKeySource({ platform: "linux", appData: v1.appData }),
    space: handle,
    workspaceSecrets: rig.workspaceSecrets,
    spaceSecrets: rig.spaceSecrets,
    ...(o.apps === false
      ? {}
      : {
          apps: {
            write: (spaceId, appId, files, deletions) => projects.write(spaceId, appId, files, deletions),
            appDatabase: (spaceId, appId) => ({
              kvSet: async (key, value) => {
                const m = kv.get(`${spaceId}/${appId}`) ?? new Map<string, unknown>();
                kv.set(`${spaceId}/${appId}`, m);
                m.set(key, value);
              },
            }),
          },
        }),
    models: { store: new ModelStore(cluster), modelsDir, changed: async () => {} },
    providers: {
      set: async (input) => {
        providerCalls.push({ name: input.name, kind: input.kind, apiKey: input.apiKey });
      },
    },
    passwordLink: (personId) => `https://panel.example.org/set-password/${personId}`,
    ...((hooks ?? o.hooks) ? { hooks: (hooks ?? o.hooks) as ImportHooks } : {}),
  });
  const rig = {
    v1,
    dataDir,
    h,
    superSpaceId,
    handles,
    kv,
    providerCalls,
    events,
    consent,
    workspaceSecrets: new WorkspaceSecrets(cluster, workspaceKey),
    spaceSecrets: new SpaceSecrets(dbFor, nodeKey),
    deps: undefined as unknown as ImportDeps,
    importer: undefined as unknown as V1Importer,
    again: (hooks?: ImportHooks) => new V1Importer(build(hooks)),
    close() {
      for (const db of dbs.values()) db.close();
      h.close();
      rmSync(v1.dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  rig.deps = build();
  rig.importer = new V1Importer(rig.deps);
  return rig as ImportRig & { workspaceSecrets: WorkspaceSecrets; spaceSecrets: SpaceSecrets };
}
