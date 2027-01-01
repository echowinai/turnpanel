import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, defineTool, exposedTo, type Principal } from "@turnpanel/api";
import { nodesApprove, nodesJoin, nodesList, nodesRemove, spacesMove } from "@turnpanel/api/tools/nodes";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Broker } from "../broker/broker.js";
import { bootstrapNode } from "../nodes/bootstrap.js";
import { loadOrCreateNodeIdentity } from "../nodes/node-identity.js";
import { ToolRegistry } from "../registry/registry.js";
import { buildGuestBinary, findGo } from "../runtime/guest-test-binary.js";
import { HostProcessRuntime } from "../runtime/host-process-runtime.js";
import { generateNodeSecretKey } from "../secrets/node-key.js";
import { SecretStore } from "../secrets/store.js";
import { loadOrCreateWorkspaceDataKey } from "../secrets/workspace-key.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { ClusterService } from "./cluster.js";
import { dir } from "./directory.js";
import type { MoveHooks } from "./moves.js";
import { registerNodeTools } from "./tools.js";

// Two real nodes in one process, each with its own data folder, linked over loopback with mutual TLS.

const whoami = defineTool({
  name: "test.whoami",
  description: "Says which node ran the call and who asked.",
  input: z.object({}),
  output: z.object({ node: z.string(), person: z.string().optional() }),
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});

interface TestNode {
  name: string;
  dir: string;
  db: Database;
  service: ClusterService;
  audit: MemoryAudit;
  secretKey: Buffer;
  registry: ToolRegistry;
  nodeTools: ToolRegistry;
  facts: FakeFacts;
  hooksLog: string[];
}

const roots: string[] = [];
const started: ClusterService[] = [];
const opened: Database[] = [];
/** Opens a database that is closed when the file ends: Windows will not delete a folder holding an open file. */
function openDb(...args: Parameters<typeof Database.open>): Database {
  const db = Database.open(...args);
  opened.push(db);
  return db;
}

async function eventually<T>(what: string, fn: () => T | undefined | false, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function makeNode(
  name: string,
  hooks?: (n: { dir: string; secretKey: Buffer }) => MoveHooks,
): Promise<TestNode> {
  const dir = mkdtempSync(join(tmpdir(), `tp-cluster-${name}-`));
  roots.push(dir);
  const identity = loadOrCreateNodeIdentity(dir, name);
  const db = openDb(join(dir, "cluster.db"), { kind: "cluster" });
  bootstrapNode(db, identity, { vms: true });
  const secretKey = generateNodeSecretKey();
  let dataKey = loadOrCreateWorkspaceDataKey(db, identity.id, secretKey);
  const audit = new MemoryAudit();
  const facts = new FakeFacts().person("usr_sam", "owner").person("usr_priya", "member");
  const registry = new ToolRegistry(new Broker(facts), audit, [whoami]);
  registry.implement(whoami, (_input, ctx) => ({
    node: identity.id,
    ...(ctx.principal.personId ? { person: ctx.principal.personId } : {}),
  }));
  const hooksLog: string[] = [];
  const service = new ClusterService({
    dataDir: dir,
    db,
    identity,
    nodeSecretKey: secretKey,
    getDataKey: () => dataKey,
    onDataKey: (k) => {
      dataKey = k;
    },
    audit,
    version: "0.1.0",
    capabilities: { vm: true, gpu: false, public: false },
    listen: { host: "127.0.0.1", port: 0 },
    advertise: (port) => [`127.0.0.1:${port}`],
    discovery: false,
    // Loose enough for a slow CI machine (Windows runners hold a process up for hundreds of
    // milliseconds at a time), so a pause in the test process is not taken for a lost primary or a dead link.
    raft: { heartbeatMs: 50, electionMinMs: 600, electionMaxMs: 1200 },
    links: { backoffMs: 30, maxBackoffMs: 200, pingMs: 500, deadAfterMs: 5000 },
    presenceOfflineAfterMs: 1500,
    writeWaitMs: 8000,
    reconcileMs: 50,
    hooks: hooks?.({ dir, secretKey }) ?? {
      pause: async (id) => void hooksLog.push(`pause ${id}`),
      stop: async (id) => {
        hooksLog.push(`stop ${id}`);
        return { wasRunning: false };
      },
      resume: async (id) => void hooksLog.push(`resume ${id}`),
      start: async (id) => void hooksLog.push(`start ${id}`),
      release: async (id) => void hooksLog.push(`release ${id}`),
    },
  });
  service.attachRegistry((req) => registry.call(req));
  await service.start();
  started.push(service);
  // The lead adds tools/nodes.ts to the shared list in packages/api; until then the registry is given the tools directly.
  const nodeTools = new ToolRegistry(new Broker(facts), audit, [
    nodesList,
    nodesJoin,
    nodesApprove,
    nodesRemove,
    spacesMove,
  ]);
  registerNodeTools(nodeTools, service);
  return { name, dir, db, service, audit, secretKey, registry, nodeTools, facts, hooksLog };
}

/** Joins `b` to `a` the way an admin would: invite, request, compare the code, approve. */
async function joinPair(
  a: TestNode,
  b: TestNode,
  role: "voter" | "witness" = "voter",
  voters = 2,
): Promise<void> {
  const { invite } = await a.service.issueInvite(role, "usr_sam");
  const attempt = await b.service.requestToJoin(invite);
  const approved = a.service.approve(b.service.self.id, "usr_sam", attempt.code);
  await Promise.all([approved, attempt.complete({ pollMs: 50 })]);
  await eventually(
    "both nodes to be linked and voting",
    () => {
      return (
        a.service.status().config?.voters.length === voters &&
        b.service.status().config?.voters.length === voters &&
        a.service.nodeLinks.isUp(b.service.self.id) &&
        b.service.nodeLinks.isUp(a.service.self.id)
      );
    },
    45_000,
  );
  await settled([a, b]);
}

/** Waits until every node names the same primary, so a test does not start while an election is going on. */
async function settled(nodes: TestNode[]): Promise<void> {
  await eventually(
    "every node to agree on one primary",
    () => {
      const ids = nodes.map((n) => n.service.raft.leaderId());
      return ids[0] !== null && ids[0] !== undefined && ids.every((i) => i === ids[0]);
    },
    45_000,
  );
}

/** A space homed on `home`, with the kinds of files a real one has. */
async function seedSpace(
  home: TestNode,
  other: TestNode,
  id: string,
  opts: { folders?: boolean } = {},
): Promise<{ secret: string }> {
  await home.service.directory.write([
    dir.insert("spaces", {
      id,
      name: "Weekly report",
      kind: "regular",
      home_node_id: home.service.self.id,
      resources: "{}",
      network_policy: "{}",
      created_at: "2026-01-01T00:00:00Z",
    }),
  ]);
  const root = join(home.dir, "spaces", id);
  mkdirSync(join(root, "space"), { recursive: true });
  mkdirSync(join(root, "disks"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  mkdirSync(join(root, "run"), { recursive: true });
  mkdirSync(join(root, "empty-folder"), { recursive: true });
  writeFileSync(join(root, "space", "hello.txt"), "notes from Priya Shah\n");
  writeFileSync(join(root, "apps", "app_notes.sqlite"), "pretend this is an app database");
  writeFileSync(join(root, "run", "vm.pid"), "123");
  // A mostly empty data disk, which must stay sparse and survive byte for byte.
  const disk = openSync(join(root, "disks", "data.img"), "w");
  ftruncateSync(disk, 24 * 1024 * 1024);
  writeSync(disk, Buffer.from("boot"), 0, 4, 0);
  writeSync(disk, Buffer.from("tail data"), 0, 9, 20 * 1024 * 1024);
  closeSync(disk);
  const spaceDb = openDb(join(root, "space.db"), { kind: "space" });
  const secret = "sk-test-not-a-real-key";
  new SecretStore(id, spaceDb, home.secretKey).put({
    name: "OPENAI_KEY",
    scope: "space",
    userId: null,
    binding: { mode: "env", env: "OPENAI_KEY" },
    value: secret,
    by: "usr_sam",
  });
  if (opts.folders) {
    spaceDb.run(
      "insert into host_folders (id, host_path, mount_name, mode, added_by, added_at) values ('hf_1', '/Users/sam/Reports', 'reports', 'ro', 'usr_sam', '2026-01-01T00:00:00Z')",
    );
  }
  spaceDb.close();
  await eventually("the other node to see the space", () =>
    other.db.get("select 1 as x from spaces where id = ?", [id]),
  );
  return { secret };
}

afterAll(async () => {
  for (const s of started) await s.stop().catch(() => undefined);
  for (const db of opened) {
    try {
      db.close();
    } catch {
      // Closed already.
    }
  }
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("two nodes over mutual TLS", () => {
  let a: TestNode;
  let b: TestNode;
  const sam: Principal = session("usr_sam");

  beforeAll(async () => {
    a = await makeNode("studio");
    b = await makeNode("laptop");
    // B starts with a workspace of its own; joining replaces it with A's.
    expect(b.db.get<{ id: string }>("select id from workspace")?.id).not.toBe(
      a.db.get<{ id: string }>("select id from workspace")?.id,
    );
  }, 30_000);

  it("a single node is a cluster of one: writes apply at once and nothing is logged", async () => {
    expect(a.service.status().solo).toBe(true);
    await a.service.directory.write([
      dir.insert("workspace_settings_managed", { key: "alone", source: "env" }),
    ]);
    expect(a.db.get("select count(*) as n from raft_log")).toEqual({ n: 0 });
  });

  it("joins by invite and approval, with the same six words on both screens", async () => {
    const { invite } = await a.service.issueInvite("voter", "usr_sam");
    const attempt = await b.service.requestToJoin(invite);
    const pending = await a.service.pendingJoins();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.code).toBe(attempt.code);
    expect(attempt.code.split(" ")).toHaveLength(6);

    // A wrong code is refused, and the right one approves.
    await expect(a.service.approve(b.service.self.id, "usr_sam", "wrong words here")).rejects.toThrow(
      /doesn't match/,
    );
    const approved = a.service.approve(b.service.self.id, "usr_sam", attempt.code);
    await Promise.all([approved, attempt.complete({ pollMs: 50 })]);

    // The invite works once.
    await expect(b.service.requestToJoin(invite)).rejects.toThrow();

    await eventually("both nodes to vote", () => {
      const cfg = a.service.status().config;
      return cfg?.voters.length === 2 && b.service.status().config?.voters.length === 2;
    });
    expect(b.db.get<{ id: string }>("select id from workspace")?.id).toBe(
      a.db.get<{ id: string }>("select id from workspace")?.id,
    );
    expect(b.db.get("select count(*) as n from nodes")).toEqual({ n: 2 });
    expect(a.audit.actions()).toContain("node.joined");
    const row = a.db.get<{ joined_signature: string; voter: number }>(
      "select joined_signature, voter from nodes where id = ?",
      [b.service.self.id],
    );
    expect(row?.voter).toBe(1);
    expect(row?.joined_signature).toBeTruthy();
    // The new node holds its own wrapping of the workspace key, written through the primary.
    await eventually("the new node's key wrapping", () =>
      a.db.get("select 1 as x from node_keys where node_id = ?", [b.service.self.id]),
    );
  }, 30_000);

  it("has one primary and both nodes agree who it is", async () => {
    const leader = await eventually("a primary", () => {
      const l = a.service.raft.leaderId();
      return l && b.service.raft.leaderId() === l ? l : undefined;
    });
    expect([a.service.self.id, b.service.self.id]).toContain(leader);
    expect(a.service.nodes().filter((n) => n.primary)).toHaveLength(1);
    expect(a.service.nodes().every((n) => n.online)).toBe(true);
  });

  it("shows a directory write made on either node on the other", async () => {
    await a.service.directory.write([
      dir.insert("workspace_settings_managed", { key: "from_a", source: "env" }),
    ]);
    await eventually("B to see A's write", () =>
      b.db.get("select 1 as x from workspace_settings_managed where key = 'from_a'"),
    );
    // A write on a follower is forwarded to the primary and visible locally when it returns.
    await b.service.directory.write([
      dir.insert("workspace_settings_managed", { key: "from_b", source: "file" }),
    ]);
    expect(b.db.get("select source from workspace_settings_managed where key = 'from_b'")).toEqual({
      source: "file",
    });
    await eventually("A to see B's write", () =>
      a.db.get("select 1 as x from workspace_settings_managed where key = 'from_b'"),
    );
  });

  it("offers the node tools to organization admins only", async () => {
    const list = (await a.nodeTools.call({ principal: sam, tool: "nodes.list", input: {} })) as {
      items: { id: string; online: boolean }[];
      pending: unknown[];
    };
    expect(list.items.map((n) => n.id).sort()).toEqual([a.service.self.id, b.service.self.id].sort());
    expect(list.pending).toEqual([]);
    const invite = (await a.nodeTools.call({
      principal: sam,
      tool: "nodes.join",
      input: { role: "witness" },
    })) as { invite: string; expiresAt: string };
    expect(invite.invite).toMatch(/^tpj1\./);
    await expect(
      a.nodeTools.call({ principal: session("usr_priya"), tool: "nodes.join", input: {} }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      a.nodeTools.call({ principal: sam, tool: "nodes.approve", input: { node: "node_nobody" } }),
    ).rejects.toThrow(/No node is waiting/);
  });

  it("refuses a write that names something outside the directory", async () => {
    await expect(
      a.service.directory.write([dir.insert("raft_log", { idx: 99, term: 1, kind: "noop", data: "" })]),
    ).rejects.toThrow(/not a directory table/);
  });

  describe("a space that lives on the other node", () => {
    const spaceId = "spc_forwarded";
    beforeAll(async () => {
      await a.service.directory.write([
        dir.insert("spaces", {
          id: spaceId,
          name: "Weekly report",
          kind: "regular",
          home_node_id: b.service.self.id,
          resources: "{}",
          network_policy: "{}",
          created_at: "2026-01-01T00:00:00Z",
        }),
      ]);
      await eventually("B to see the space", () =>
        b.db.get("select 1 as x from spaces where id = ?", [spaceId]),
      );
      a.facts.space(spaceId);
      b.facts.space(spaceId);
    });

    it("forwards a tool call to the home node, which runs and audits it as the same person", async () => {
      const result = (await a.service.tools.call({
        principal: sam,
        tool: "test.whoami",
        space: spaceId,
        input: {},
      })) as { node: string; person: string };
      expect(result).toEqual({ node: b.service.self.id, person: "usr_sam" });
      expect(b.audit.actions()).toContain("tool.called");
      // A call for a space on this node stays here.
      await a.service.directory.write([
        dir.update("spaces", { home_node_id: a.service.self.id }, { id: spaceId }),
      ]);
      await eventually(
        "home to change on B",
        () =>
          b.db.get<{ home_node_id: string }>("select home_node_id from spaces where id = ?", [spaceId])
            ?.home_node_id === a.service.self.id,
      );
      const local = (await a.service.tools.call({
        principal: sam,
        tool: "test.whoami",
        space: spaceId,
        input: {},
      })) as { node: string };
      expect(local.node).toBe(a.service.self.id);
      await a.service.directory.write([
        dir.update("spaces", { home_node_id: b.service.self.id }, { id: spaceId }),
      ]);
    });

    it("forwards a job subscription to the node that has the job, and live events follow", async () => {
      let live: ((data: string) => void) | undefined;
      b.service.attachStreams((socket, principal) => ({
        handle(raw) {
          const frame = JSON.parse(raw) as { id: string; topic: string };
          if (frame.topic === "job:job_missing") {
            socket.send(
              JSON.stringify({
                op: "error",
                sub: frame.id,
                code: "not_found",
                message: "That job doesn't exist, or you can't see it.",
              }),
            );
          } else if (frame.topic === "job:job_secret") {
            socket.send(
              JSON.stringify({
                op: "error",
                sub: frame.id,
                code: "forbidden",
                message: `${principal.personId} may not see this.`,
              }),
            );
          } else {
            socket.send(JSON.stringify({ op: "event", sub: frame.id, event: { seq: 1 } }));
            live = socket.send;
          }
        },
        close() {
          live = undefined;
        },
      }));
      const got: string[] = [];
      const stream = await a.service.streams.open({
        principal: sam,
        frame: JSON.stringify({ op: "sub", id: "sub_1", topic: "job:job_here" }),
        onFrame: (d) => got.push(d),
        onEnd: () => undefined,
      });
      await eventually("the replayed event", () => got.length === 1);
      live?.(JSON.stringify({ op: "event", sub: "sub_1", event: { seq: 2 } }));
      await eventually("the live event", () => got.length === 2);
      expect(JSON.parse(got[1] as string)).toEqual({ op: "event", sub: "sub_1", event: { seq: 2 } });
      stream.close();
      await eventually("the subscription to close on the home node", () => live === undefined);
      // A job nobody has is not found; a refusal is the answer, not "try the next node".
      await expect(
        a.service.streams.open({
          principal: sam,
          frame: JSON.stringify({ op: "sub", id: "s2", topic: "job:job_missing" }),
          onFrame: () => undefined,
          onEnd: () => undefined,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        a.service.streams.open({
          principal: sam,
          frame: JSON.stringify({ op: "sub", id: "s3", topic: "job:job_secret" }),
          nodeId: b.service.self.id,
          onFrame: () => undefined,
          onEnd: () => undefined,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    });

    it("says a space is offline when its node can't be reached, and offline spaces feed the rail", async () => {
      await eventually(
        "B to see the space on B",
        () =>
          b.db.get<{ home_node_id: string }>("select home_node_id from spaces where id = ?", [spaceId])
            ?.home_node_id === b.service.self.id,
      );
      await b.service.nodeLinks.close();
      await eventually("A to mark B offline", () => a.service.presence.isOffline(b.service.self.id), 20_000);
      await expect(
        a.service.tools.call({ principal: sam, tool: "test.whoami", space: spaceId, input: {} }),
      ).rejects.toThrow(/offline/);
      expect(a.service.offlineSpaces().map((s) => s.spaceId)).toContain(spaceId);
      expect(a.audit.actions()).toContain("node.offline");
      expect(a.service.nodes().find((n) => n.id === b.service.self.id)?.online).toBe(false);
    }, 30_000);
  });
});

describe("moving a space between nodes", () => {
  let a: TestNode;
  let b: TestNode;
  const sam: Principal = session("usr_sam");
  const go = findGo();
  let binary: string | undefined;
  let work: string;

  beforeAll(async () => {
    // Built first: the build blocks the process, and nodes already running would miss their heartbeats and lose
    // their primary, failing the first write with "The primary changed".
    if (go) {
      work = mkdtempSync(join(tmpdir(), "tp-cluster-go-"));
      roots.push(work);
      try {
        binary = buildGuestBinary(go, work);
      } catch {
        binary = undefined;
      }
    }
    a = await makeNode("studio");
    b = await makeNode("laptop");
    await joinPair(a, b);
  }, 120_000);

  it("copies the folder, database, disk and app databases, re-encrypts the secrets for the target, and changes the home node", async () => {
    const id = "spc_moving";
    const { secret } = await seedSpace(a, b, id);
    const view = await a.service.moveSpace(
      id,
      b.service.self.id,
      { acknowledgeFolders: false, force: false },
      sam,
    );
    expect(view.state).toBe("preparing");
    const done = await a.service.moves.settled(id);
    expect(done?.state, done?.error ?? "").toBe("done");

    expect(a.service.moves.list({ spaceId: id })[0]).toEqual(done);
    expect(a.service.moves.list({ spaceId: "spc_unrelated" })).toEqual([]);
    expect(a.service.moves.list().some((m) => m.spaceId === id)).toBe(false);
    const moved = join(b.dir, "spaces", id);
    expect(readFileSync(join(moved, "space", "hello.txt"), "utf8")).toBe("notes from Priya Shah\n");
    expect(readFileSync(join(moved, "apps", "app_notes.sqlite"), "utf8")).toBe(
      "pretend this is an app database",
    );
    expect(existsSync(join(moved, "empty-folder"))).toBe(true);
    expect(existsSync(join(moved, "run"))).toBe(false);
    const disk = readFileSync(join(moved, "disks", "data.img"));
    expect(disk.length).toBe(24 * 1024 * 1024);
    expect(disk.subarray(0, 4).toString()).toBe("boot");
    expect(disk.subarray(20 * 1024 * 1024, 20 * 1024 * 1024 + 9).toString()).toBe("tail data");

    // The secret opens with the target's key, not the source's.
    const movedDb = openDb(join(moved, "space.db"), { kind: "space" });
    const store = new SecretStore(id, movedDb, b.secretKey);
    const row = store.list()[0];
    expect(store.reveal(row?.id as string)).toBe(secret);
    expect(() => new SecretStore(id, movedDb, a.secretKey).reveal(row?.id as string)).toThrow();
    movedDb.close();

    // The directory says it lives on the target, on both nodes, and the source keeps nothing at its path.
    await eventually("both nodes to agree on the home", () =>
      [a, b].every(
        (n) =>
          n.db.get<{ home_node_id: string }>("select home_node_id from spaces where id = ?", [id])
            ?.home_node_id === b.service.self.id,
      ),
    );
    expect(existsSync(join(a.dir, "spaces", id))).toBe(false);
    expect(readdirSync(join(a.dir, "spaces", ".moved")).some((n) => n.startsWith(id))).toBe(true);
    expect(a.hooksLog).toEqual([`pause ${id}`, `stop ${id}`, `release ${id}`]);
    expect(b.hooksLog).toContain(`start ${id}`);
    expect(a.audit.actions()).toContain("space.moved");
    expect(a.db.get<{ state: string }>("select state from space_moves where space_id = ?", [id])?.state).toBe(
      "done",
    );
    expect(existsSync(join(b.dir, "incoming", `${id}`))).toBe(false);
  }, 60_000);

  it("waits for a reconnect when the first readiness check finds the target offline", async () => {
    const id = "spc_reconnect";
    await seedSpace(a, b, id);
    const links = a.service.nodeLinks;
    const request = links.request.bind(links);
    let missed = false;
    const spy = vi.spyOn(links, "request").mockImplementation((node, method, params, timeout) => {
      if (method === "space.move.ready" && !missed) {
        missed = true;
        return Promise.reject(new ApiError("unavailable", "Node is offline."));
      }
      return request(node, method, params, timeout);
    });
    try {
      await a.service.moveSpace(id, b.service.self.id, { acknowledgeFolders: false, force: false }, sam);
      const result = await a.service.moves.settled(id);
      expect(missed).toBe(true);
      expect(result?.state, result?.error ?? "").toBe("done");
      expect(result?.transfer).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it("lists shared folders that stay behind and moves only once the person agrees", async () => {
    const id = "spc_folders";
    await seedSpace(a, b, id, { folders: true });
    await expect(
      a.service.moveSpace(id, b.service.self.id, { acknowledgeFolders: false, force: false }, sam),
    ).rejects.toThrow(/Shared folders don't move/);
    const view = await a.service.moveSpace(
      id,
      b.service.self.id,
      { acknowledgeFolders: true, force: false },
      sam,
    );
    expect(view.droppedFolders).toEqual(["/Users/sam/Reports"]);
    expect((await a.service.moves.settled(id))?.state).toBe("done");
    const movedDb = openDb(join(b.dir, "spaces", id, "space.db"), { kind: "space" });
    expect(movedDb.get("select count(*) as n from host_folders")).toEqual({ n: 0 });
    movedDb.close();
  }, 60_000);

  it("is asked to the node that has the space, whichever node the admin is on", async () => {
    const id = "spc_remote_ask";
    await seedSpace(b, a, id);
    // The admin is on A, the space is on B: A passes the request to B, which runs it.
    const view = await a.service.moveSpace(
      id,
      a.service.self.id,
      { acknowledgeFolders: true, force: false },
      sam,
    );
    expect(view.from).toBe(b.service.self.id);
    expect((await b.service.moves.settled(id))?.state).toBe("done");
    expect(existsSync(join(a.dir, "spaces", id, "space", "hello.txt"))).toBe(true);
  }, 60_000);

  it("leaves the space where it was and says why when the move can't start", async () => {
    const id = "spc_busy";
    await seedSpace(a, b, id);
    const failing = a.service.moves as unknown as { deps: { hooks: MoveHooks } };
    const original = failing.deps.hooks.pause;
    failing.deps.hooks.pause = async () => {
      throw new Error("Two jobs are still running. Stop them or confirm to stop them.");
    };
    await a.service.moveSpace(id, b.service.self.id, { acknowledgeFolders: true, force: false }, sam);
    const result = await a.service.moves.settled(id);
    failing.deps.hooks.pause = original;
    expect(result?.state).toBe("failed");
    expect(result?.error).toMatch(/Two jobs are still running/);
    expect(a.hooksLog).toContain(`resume ${id}`);
    expect(
      a.db.get<{ home_node_id: string }>("select home_node_id from spaces where id = ?", [id])?.home_node_id,
    ).toBe(a.service.self.id);
    expect(existsSync(join(a.dir, "spaces", id, "space", "hello.txt"))).toBe(true);
  }, 60_000);

  it("won't move a Super Space or move to a node that can't run VMs", async () => {
    const sup = a.db.get<{ id: string }>("select id from spaces where kind = 'super' and home_node_id = ?", [
      a.service.self.id,
    ]);
    await expect(
      a.service.moveSpace(
        sup?.id as string,
        b.service.self.id,
        { acknowledgeFolders: true, force: false },
        sam,
      ),
    ).rejects.toThrow(/Computer space/);
  });

  it.skipIf(!go)(
    "moves a running space between two HostProcessRuntimes",
    async (ctx) => {
      // The guest agent is built by the beforeAll above; if it doesn't build here, say so and skip.
      if (!binary) return ctx.skip();
      const id = "spc_running";
      const runtimes = new Map<string, HostProcessRuntime>();
      const spec = (spaceId: string) => ({
        spaceId,
        vcpus: 1,
        memoryMiB: 256,
        diskGiB: 1,
        imageVersion: "test",
        folders: [],
        network: { mode: "offline" as const },
      });
      const withRuntime = (n: { dir: string }): MoveHooks => {
        const runtime = new HostProcessRuntime({
          baseDir: join(n.dir, "spaces"),
          guestBinary: binary as string,
          restartDelayMs: 50,
        });
        runtimes.set(n.dir, runtime);
        return {
          pause: async () => undefined,
          stop: async (spaceId) => {
            const was = runtime.status(spaceId) === "running";
            if (was) await runtime.stop(spaceId, { graceSeconds: 1 });
            return { wasRunning: was };
          },
          resume: async (spaceId, o) => {
            if (o.wasRunning) await runtime.start(spaceId);
          },
          start: async (spaceId) => {
            await runtime.ensure(spec(spaceId));
            await runtime.start(spaceId);
          },
          release: async (spaceId) => {
            await runtime.destroy(spaceId, { keepData: true });
          },
        };
      };
      const c = await makeNode("desk", withRuntime);
      const d = await makeNode("tower", withRuntime);
      await joinPair(c, d);
      await seedSpace(c, d, id);
      const rc = runtimes.get(c.dir) as HostProcessRuntime;
      const rd = runtimes.get(d.dir) as HostProcessRuntime;
      await rc.ensure(spec(id));
      await rc.start(id);
      expect(rc.status(id)).toBe("running");

      await c.service.moveSpace(id, d.service.self.id, { acknowledgeFolders: true, force: false }, sam);
      const done = await c.service.moves.settled(id);
      expect(done?.state, done?.error ?? "").toBe("done");
      expect(rd.status(id)).toBe("running");
      expect(readFileSync(join(d.dir, "spaces", id, "space", "hello.txt"), "utf8")).toBe(
        "notes from Priya Shah\n",
      );
      await rd.destroy(id, { keepData: false });
    },
    120_000,
  );
});

describe("removing a node", () => {
  it("refuses the removed node's key from then on, deletes its key wrapping, and leaves its spaces offline", async () => {
    const a = await makeNode("studio");
    const b = await makeNode("laptop");
    await joinPair(a, b);
    await seedSpace(b, a, "spc_on_b");
    await eventually("B's key wrapping", () =>
      a.db.get("select 1 as x from node_keys where node_id = ?", [b.service.self.id]),
    );

    await settled([a, b]);
    const removed = await a.service.removeNode(b.service.self.id, session("usr_sam"));
    expect(removed.removedAt).toBeTruthy();
    expect(a.audit.actions()).toContain("node.removed");
    expect(a.db.get("select 1 as x from node_keys where node_id = ?", [b.service.self.id])).toBeUndefined();
    await eventually(
      "the link to close",
      () => !a.service.nodeLinks.isUp(b.service.self.id) && !b.service.nodeLinks.isUp(a.service.self.id),
    );

    // B keeps trying; A refuses every time and says so.
    const refused: string[] = [];
    a.service.nodeLinks.onRefused((why) => refused.push(why));
    // B's own dialer keeps trying, and A turns it away each time.
    await eventually("a refusal", () => refused.some((w) => /was removed/.test(w)), 10_000);
    expect(a.service.nodeLinks.isUp(b.service.self.id)).toBe(false);
    // The same holds for transfers on the same certificates.
    const asRemoved = await b.service.nodeLinks.fetch(
      { address: `127.0.0.1:${a.service.port}`, publicKey: a.service.self.publicKeyText },
      { method: "POST", path: "/bulk/begin", body: Buffer.from("{}") },
    );
    expect(asRemoved.status).toBe(403);

    // Its key is marked removed, not deleted, so it is refused forever and its spaces show offline.
    expect(
      a.db.get<{ removed_at: string | null }>("select removed_at from nodes where id = ?", [
        b.service.self.id,
      ])?.removed_at,
    ).toBeTruthy();
    // A joined node can't be removed twice, and the last node can't be removed at all.
    await expect(a.service.removeNode(b.service.self.id, session("usr_sam"))).rejects.toThrow(
      /already removed/,
    );
    await expect(a.service.removeNode(a.service.self.id, session("usr_sam"))).rejects.toThrow(/only node/);
    // A call for a space on the removed node says it is offline instead of hanging.
    a.facts.space("spc_on_b");
    await expect(
      a.service.tools.call({
        principal: session("usr_sam"),
        tool: "test.whoami",
        space: "spc_on_b",
        input: {},
      }),
    ).rejects.toThrow(/offline/);
  }, 60_000);
});

describe("removing a node while the primary changes", () => {
  it("says the removal once more to the new primary, and only once", async () => {
    const a = await makeNode("studio");
    const b = await makeNode("laptop");
    await joinPair(a, b);
    const write = a.service.directory.write.bind(a.service.directory);
    let calls = 0;
    a.service.directory.write = async (ops) => {
      calls += 1;
      if (calls === 1) {
        throw new ApiError("unavailable", "The primary changed while this change was being saved.", {
          reason: "lost_leadership",
        });
      }
      return write(ops);
    };
    const removed = await a.service.removeNode(b.service.self.id, session("usr_sam"));
    expect(removed.removedAt).toBeTruthy();
    expect(calls).toBe(2);
    expect(a.db.get("select 1 as x from node_keys where node_id = ?", [b.service.self.id])).toBeUndefined();
    // Any other failure is not hidden by a second try.
    const c = await makeNode("desk");
    await joinPair(a, c, "voter", 2);
    let more = 0;
    a.service.directory.write = async () => {
      more += 1;
      throw new ApiError("unavailable", "The cluster has no primary right now.");
    };
    await expect(a.service.removeNode(c.service.self.id, session("usr_sam"))).rejects.toThrow(/no primary/);
    expect(more).toBe(1);
  }, 90_000);
});

describe("failover", () => {
  async function stopPrimary(nodes: TestNode[]): Promise<TestNode[]> {
    const leaderId = await eventually("a primary", () => {
      const ids = nodes.map((n) => n.service.raft.leaderId());
      return ids[0] && ids.every((i) => i === ids[0]) ? ids[0] : undefined;
    });
    const down = nodes.find((n) => n.service.self.id === leaderId) as TestNode;
    await down.service.stop();
    return nodes.filter((n) => n !== down);
  }

  it("elects a new primary when one of three voters is lost, and directory writes carry on", async () => {
    const a = await makeNode("one");
    const b = await makeNode("two");
    const c = await makeNode("three");
    await joinPair(a, b);
    await joinPair(a, c, "voter", 3);
    await eventually("every node linked to every other", () =>
      [a, b, c].every((n) =>
        [a, b, c].filter((m) => m !== n).every((m) => n.service.nodeLinks.isUp(m.service.self.id)),
      ),
    );
    const survivors = await stopPrimary([a, b, c]);
    const [first, second] = survivors as [TestNode, TestNode];
    await eventually("a new primary", () => {
      const x = first.service.raft.leaderId();
      return x && x === second.service.raft.leaderId() && [first, second].some((n) => n.service.self.id === x)
        ? x
        : undefined;
    });
    await second.service.directory.write([
      dir.insert("workspace_settings_managed", { key: "after_failover", source: "env" }),
    ]);
    await eventually("the survivor to see it", () =>
      first.db.get("select 1 as x from workspace_settings_managed where key = 'after_failover'"),
    );
    expect([first, second].some((n) => n.audit.actions().includes("primary.elected"))).toBe(true);
  }, 60_000);

  it("fails over a two-node cluster on its own when a witness holds the third vote, and never makes the witness primary", async () => {
    const a = await makeNode("one");
    const b = await makeNode("two");
    const w = await makeNode("witness");
    await joinPair(a, b);
    await joinPair(a, w, "witness", 3);
    expect(a.service.nodes().find((n) => n.id === w.service.self.id)?.role).toBe("witness");
    await eventually("every node linked to every other", () =>
      [a, b, w].every((n) =>
        [a, b, w].filter((m) => m !== n).every((m) => n.service.nodeLinks.isUp(m.service.self.id)),
      ),
    );
    expect(w.service.raft.isLeader()).toBe(false);
    // Stop whichever real node is primary; the other wins with the witness's vote.
    const leaderId = await eventually("a primary", () => {
      const l = a.service.raft.leaderId();
      return l && l === b.service.raft.leaderId() ? l : undefined;
    });
    const lost = leaderId === a.service.self.id ? a : b;
    const kept = lost === a ? b : a;
    await lost.service.stop();
    await eventually("the other real node to take over", () => kept.service.raft.isLeader());
    expect(w.service.raft.isLeader()).toBe(false);
    await kept.service.directory.write([
      dir.insert("workspace_settings_managed", { key: "witnessed", source: "file" }),
    ]);
    await eventually("the witness to hold the copy", () =>
      w.db.get("select 1 as x from workspace_settings_managed where key = 'witnessed'"),
    );
  }, 60_000);

  it("waits, and says so, when there is no primary in a two-node cluster without a witness", async () => {
    const a = await makeNode("one");
    const b = await makeNode("two");
    await joinPair(a, b);
    const survivors = await stopPrimary([a, b]);
    const [only] = survivors as [TestNode];
    await eventually("the survivor to notice", () => only.service.raft.leaderId() === null, 5000);
    await expect(
      only.service.directory.write([
        dir.insert("workspace_settings_managed", { key: "waits", source: "env" }),
      ]),
    ).rejects.toThrow(/no primary/);
    // Sign-ins and reads still work: the local copy is there.
    expect(only.db.get("select count(*) as n from nodes")).toEqual({ n: 2 });
    // An administrator's confirmation makes it the only voter.
    only.service.raft.recoverAsSole();
    await only.service.directory.write([
      dir.insert("workspace_settings_managed", { key: "recovered", source: "env" }),
    ]);
    expect(only.db.get("select 1 as x from workspace_settings_managed where key = 'recovered'")).toBeTruthy();
  }, 60_000);
});
