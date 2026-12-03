import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, type Job, jobTools, TOOLS } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import type { SpaceContext } from "../spaces/space-contexts.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";
import { registerJobMoves } from "./move.js";
import { JobMoveFolders } from "./move-folders.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function build(extra: { endProcesses?: () => Promise<void> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "job-move-"));
  const hub = new Hub();
  const spaces: Record<string, SpaceContext> = {};
  const harnesses: Record<string, FakeHarness> = {};
  for (const id of ["spc_alpha", "spc_beta"]) {
    mkdirSync(join(root, id, "folder"), { recursive: true });
    const db = Database.open(join(root, id, "space.db"), { kind: "space" });
    const events = new JobEventStore(db, id, hub);
    const harness = new FakeHarness("pi");
    harnesses[id] = harness;
    const jobs = new JobService({
      spaceId: id,
      db,
      events,
      hub,
      settings: {
        defaultHarnessModel: () => ({ harness: "pi", model: null }),
        permissionMode: () => undefined,
        concurrentLimit: () => 8,
        idleTimeoutMs: () => 600_000,
      },
      endProcesses: extra.endProcesses,
      adapter: () => harness,
      isSpaceAdmin: () => false,
      launchFor: async (job) => ({
        spaceId: id,
        jobId: job.id,
        user: "m-sam",
        workdir: job.workdir,
        permissionMode: job.permissionMode,
        env: {},
        files: [],
        mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job_test" },
        launcher: {
          start: async () => {
            throw new Error("unused");
          },
          writeFile: async () => {},
        },
        home: "/home/m-sam",
      }),
    });
    spaces[id] = { spaceId: id, db, events, jobs };
  }
  const a = spaces.spc_alpha!;
  const b = spaces.spc_beta!;
  const facts = new FakeFacts()
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .person("usr_admin", "admin")
    .space("spc_alpha")
    .space("spc_beta")
    .member("usr_sam", "spc_alpha", "member")
    .member("usr_sam", "spc_beta", "member")
    .member("usr_priya", "spc_alpha", "member")
    .member("usr_priya", "spc_beta", "viewer");
  const broker = new Broker(facts);
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(broker, audit, TOOLS);
  const folders = new JobMoveFolders({
    hostPath: (id, path) => join(root, id, path),
    agent: () => undefined,
  });
  registerJobMoves(registry, {
    space: (id) => spaces[id]!,
    info: (id) => (spaces[id] ? { name: id === "spc_alpha" ? "Alpha" : "Beta" } : undefined),
    folder: (id) => join(root, id, "folder"),
    dir: (id) => join(root, id),
    hub,
    mayStart: (p, id) => broker.decide(p, jobTools.jobsStart, id, {}),
    isAdmin: (person, id) => broker.effectiveSpaceRole(person, id) === "admin",
    ownerMayStart: (person, id) => ["member", "admin"].includes(broker.effectiveSpaceRole(person, id) ?? ""),
    folders: async () => [{ path: "/work/project", bytes: 12 }],
    copyFolder: (from, to, path) => folders.copy(from, to, path),
  });
  cleanups.push(async () => {
    for (const s of Object.values(spaces)) {
      await s.jobs.closeAll();
      s.db.close();
    }
    rmSync(root, { recursive: true, force: true });
  });
  const call = (tool: string, input: Record<string, unknown>, person = "usr_sam", space = "spc_alpha") =>
    registry.call({
      tool,
      input,
      space,
      principal: session(person),
    });
  const move = (id: string, extra = {}, person = "usr_sam") =>
    call("jobs.move", { jobId: id, targetSpaceId: "spc_beta", ...extra }, person);
  const start = async (parentJobId?: string) => {
    const job = await a.jobs.start({
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
      parentJobId,
      message: { text: parentJobId ? "Check the colors" : "Keep the header teal", attachments: [] },
      workdir: "/work/project",
    });
    await settle();
    harnesses.spc_alpha!.last.reply("The header is teal.");
    await settle();
    return job;
  };
  return { root, a, b, start, move, call, audit, facts, harnesses };
}

describe("moving jobs between spaces", () => {
  it("moves the complete tree, events, pins, attachments and blobs, and replays context on the next turn", async () => {
    const t = build();
    const parent = await t.start();
    const child = await t.start(parent.id);
    const file = join(t.root, "spc_alpha/folder/.jobs/uploads/batch/header.txt");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "teal");
    chmodSync(file, 0o600);
    t.a.events.append(parent.id, [
      {
        kind: "message.user",
        data: {
          messageId: "msg_file",
          text: "See the attached header",
          attachments: [
            {
              path: "/space/.jobs/uploads/batch/header.txt",
              name: "header.txt",
              mime: "text/plain",
              bytes: 4,
            },
          ],
        },
      },
    ]);
    t.a.db.run("insert into job_pins values (?, ?, ?)", ["usr_sam", parent.id, "2026-01-01"]);
    mkdirSync(join(t.root, "spc_alpha/blobs"));
    writeFileSync(join(t.root, "spc_alpha/blobs/blob_output"), "full output");
    t.a.db.run("insert into job_blobs values (?, ?, ?, ?)", [
      "blob_output",
      parent.id,
      11,
      "blobs/blob_output",
    ]);
    const before = t.a.events.read(parent.id, 0, 1000).events;
    const moved = (await t.move(parent.id)) as Job;
    expect(moved).toMatchObject({ id: parent.id, spaceId: "spc_beta", workdir: "/work" });
    expect(t.a.db.get("select id from jobs where id = ?", [parent.id])).toBeUndefined();
    expect(t.b.jobs.get(child.id).parentJobId).toBe(parent.id);
    expect(
      t.b.events
        .read(parent.id, 0, 1000)
        .events.slice(0, before.length)
        .map(({ spaceId: _, ...e }) => e),
    ).toEqual(before.map(({ spaceId: _, ...e }) => e));
    expect(t.b.db.get("select job_id from job_pins where job_id = ?", [parent.id])).toBeDefined();
    expect(readFileSync(join(t.root, "spc_beta/folder/.jobs/uploads/batch/header.txt"), "utf8")).toBe("teal");
    expect(readFileSync(join(t.root, "spc_beta/blobs/blob_output"), "utf8")).toBe("full output");
    expect(statSync(join(t.root, "spc_beta/folder/.jobs/uploads/batch")).mode & 0o777).toBe(0o777);
    expect(statSync(join(t.root, "spc_beta/folder/.jobs/uploads/batch/header.txt")).mode & 0o777).toBe(0o666);
    expect(t.audit.events.filter((r) => r.action === "job.moved")).toHaveLength(2);
    await t.b.jobs.send(
      parent.id,
      { text: "Continue with that color", attachments: [] },
      { type: "person", id: "usr_sam" },
    );
    await settle();
    const history = t.harnesses.spc_beta!.last.launch.history;
    expect(history?.map((m) => m.text).join("\n")).toContain("header teal");
    expect(history?.map((m) => m.text).join("\n")).toContain("This job was moved from space Alpha to Beta");
  });

  it("copies selected folders and keeps the source files", async () => {
    const t = build();
    const job = await t.start();
    mkdirSync(join(t.root, "spc_alpha/work/project"), { recursive: true });
    writeFileSync(join(t.root, "spc_alpha/work/project/readme.txt"), "hello");
    await t.move(job.id, { copyFolders: ["/work/project"] });
    expect(readFileSync(join(t.root, "spc_beta/work/project/readme.txt"), "utf8")).toBe("hello");
    expect(existsSync(join(t.root, "spc_alpha/work/project/readme.txt"))).toBe(true);
    expect(t.b.jobs.get(job.id).workdir).toBe("/work/project");
  });

  it("refuses a running tree, another owner's job, a target viewer and app or automation jobs", async () => {
    const t = build();
    const job = await t.start();
    await t.a.jobs.send(job.id, { text: "Keep working", attachments: [] }, { type: "person", id: "usr_sam" });
    await settle();
    await expect(t.move(job.id)).rejects.toMatchObject({ code: "conflict" });
    t.harnesses.spc_alpha!.last.reply("Finished");
    await settle();
    await expect(t.move(job.id, {}, "usr_priya")).rejects.toMatchObject({ code: "forbidden" });
    t.facts.member("usr_priya", "spc_beta", "member");
    await expect(t.move(job.id, {}, "usr_priya")).rejects.toMatchObject({ code: "forbidden" });
    t.a.db.run("update jobs set origin = ? where id = ?", [
      JSON.stringify({ kind: "app", appId: "app_demo" }),
      job.id,
    ]);
    await expect(t.move(job.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("rolls back copied folders and leaves the source untouched when an attachment is missing", async () => {
    const t = build();
    const job = await t.start();
    mkdirSync(join(t.root, "spc_alpha/work/project"), { recursive: true });
    writeFileSync(join(t.root, "spc_alpha/work/project/readme.txt"), "hello");
    t.a.events.append(job.id, [
      {
        kind: "message.user",
        data: {
          messageId: "msg_missing",
          text: "Attachment",
          attachments: [
            { path: "/space/.jobs/uploads/missing/file.txt", name: "file.txt", mime: "text/plain", bytes: 1 },
          ],
        },
      },
    ]);
    const before = t.a.events.read(job.id, 0, 1000).events;
    await expect(t.move(job.id, { copyFolders: ["/work/project"] })).rejects.toThrow();
    expect(t.a.jobs.get(job.id).spaceId).toBe("spc_alpha");
    expect(t.a.events.read(job.id, 0, 1000).events).toEqual(before);
    expect(t.b.db.get("select id from jobs")).toBeUndefined();
    expect(existsSync(join(t.root, "spc_beta/work/project"))).toBe(false);
  });

  it("reserves the tree against new messages and helpers, and releases it after a failed copy", async () => {
    const t = build();
    const job = await t.start();
    await expect(
      t.a.jobs.reserveMove([job.id], async () => {
        await expect(
          t.a.jobs.send(job.id, { text: "Race", attachments: [] }, { type: "person", id: "usr_sam" }),
        ).rejects.toMatchObject({ code: "conflict" });
        await expect(
          t.a.jobs.start({
            owner: "usr_sam",
            createdBy: { type: "person", id: "usr_sam" },
            parentJobId: job.id,
            message: { text: "Race helper", attachments: [] },
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        throw new Error("copy failed");
      }),
    ).rejects.toThrow("copy failed");
    await expect(
      t.a.jobs.send(job.id, { text: "Continue", attachments: [] }, { type: "person", id: "usr_sam" }),
    ).resolves.toBe("turn");
  });

  it("moves a fork independently and never takes forks along with their original", async () => {
    const t = build();
    const original = await t.start();
    const fork = await t.a.jobs.fork(original.id, {
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
    });
    await settle();
    const plan = (await t.call("jobs.movePlan", { jobId: original.id, targetSpaceId: "spc_beta" })) as {
      jobIds: string[];
    };
    expect(plan.jobIds).toEqual([original.id]);
    t.a.db.run("update jobs set origin = ? where id = ?", [
      JSON.stringify({ kind: "app", appId: "app_demo" }),
      original.id,
    ]);
    await t.move(fork.id);
    expect(t.b.jobs.get(fork.id).parentJobId).toBeNull();
    expect(t.a.jobs.get(original.id).id).toBe(original.id);
  });

  it("moves the original while another person's fork is running", async () => {
    const t = build();
    const original = await t.start();
    const fork = await t.a.jobs.fork(original.id, {
      owner: "usr_priya",
      createdBy: { type: "person", id: "usr_priya" },
    });
    await settle();
    await t.a.jobs.send(
      fork.id,
      { text: "Work independently", attachments: [] },
      { type: "person", id: "usr_priya" },
    );
    await settle();
    await t.move(original.id);
    expect(t.a.jobs.get(fork.id).status).toBe("running");
    expect(t.b.jobs.get(original.id).id).toBe(original.id);
  });

  it("moves the conversation from a stopped runtime and validates folders before ending processes", async () => {
    let calls = 0;
    const t = build({
      endProcesses: async () => {
        calls++;
        throw new ApiError("unavailable", "Stopped runtime");
      },
    });
    const job = await t.start();
    await expect(t.move(job.id, { copyFolders: ["/work/not-offered"] })).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(calls).toBe(0);
    await t.move(job.id);
    expect(calls).toBe(1);
    expect(t.b.jobs.get(job.id).id).toBe(job.id);
  });

  it("moves uploads and blobs back to their original space by reusing identical files", async () => {
    const t = build();
    const job = await t.start();
    const upload = join(t.root, "spc_alpha/folder/.jobs/uploads/batch/header.txt");
    mkdirSync(join(upload, ".."), { recursive: true });
    writeFileSync(upload, "teal");
    t.a.events.append(job.id, [
      {
        kind: "message.user",
        data: {
          messageId: "msg_upload",
          text: "Use this",
          attachments: [
            {
              path: "/space/.jobs/uploads/batch/header.txt",
              name: "header.txt",
              mime: "text/plain",
              bytes: 4,
            },
          ],
        },
      },
    ]);
    mkdirSync(join(t.root, "spc_alpha/blobs"));
    writeFileSync(join(t.root, "spc_alpha/blobs/blob_output"), "full output");
    t.a.db.run("insert into job_blobs values (?, ?, ?, ?)", ["blob_output", job.id, 11, "blobs/blob_output"]);
    await t.move(job.id);
    await t.call("jobs.move", { jobId: job.id, targetSpaceId: "spc_alpha" }, "usr_sam", "spc_beta");
    expect(t.a.jobs.get(job.id).id).toBe(job.id);
    expect(t.b.db.get("select id from jobs where id = ?", [job.id])).toBeUndefined();
    expect(readFileSync(upload, "utf8")).toBe("teal");
    expect(readFileSync(join(t.root, "spc_alpha/blobs/blob_output"), "utf8")).toBe("full output");
  });

  it("moves a fork with shared uploads into the original's new space", async () => {
    const t = build();
    const job = await t.start();
    const upload = join(t.root, "spc_alpha/folder/.jobs/uploads/batch/header.txt");
    mkdirSync(join(upload, ".."), { recursive: true });
    writeFileSync(upload, "teal");
    t.a.events.append(job.id, [
      {
        kind: "message.user",
        data: {
          messageId: "msg_upload",
          text: "Use this",
          attachments: [
            {
              path: "/space/.jobs/uploads/batch/header.txt",
              name: "header.txt",
              mime: "text/plain",
              bytes: 4,
            },
          ],
        },
      },
    ]);
    const fork = await t.a.jobs.fork(job.id, {
      owner: "usr_sam",
      createdBy: { type: "person", id: "usr_sam" },
    });
    await settle();
    await t.move(job.id);
    await t.move(fork.id);
    expect(t.b.jobs.get(job.id).id).toBe(job.id);
    expect(t.b.jobs.get(fork.id).id).toBe(fork.id);
    expect(readFileSync(join(t.root, "spc_beta/folder/.jobs/uploads/batch/header.txt"), "utf8")).toBe("teal");
  });

  it("reports a content conflict without overwriting or deleting an existing upload", async () => {
    const t = build();
    const job = await t.start();
    for (const id of ["spc_alpha", "spc_beta"])
      mkdirSync(join(t.root, id, "folder/.jobs/uploads/batch"), { recursive: true });
    writeFileSync(join(t.root, "spc_alpha/folder/.jobs/uploads/batch/header.txt"), "teal");
    const target = join(t.root, "spc_beta/folder/.jobs/uploads/batch/header.txt");
    writeFileSync(target, "blue");
    t.a.events.append(job.id, [
      {
        kind: "message.user",
        data: {
          messageId: "msg_upload",
          text: "Use this",
          attachments: [
            {
              path: "/space/.jobs/uploads/batch/header.txt",
              name: "header.txt",
              mime: "text/plain",
              bytes: 4,
            },
          ],
        },
      },
    ]);
    await expect(t.move(job.id)).rejects.toMatchObject({ code: "conflict" });
    expect(t.a.jobs.get(job.id).id).toBe(job.id);
    expect(readFileSync(target, "utf8")).toBe("blue");
    writeFileSync(target, "teal");
    t.a.events.append(job.id, [
      {
        kind: "message.user",
        data: {
          messageId: "msg_lost",
          text: "Missing",
          attachments: [
            {
              path: "/space/.jobs/uploads/batch/missing.txt",
              name: "missing.txt",
              mime: "text/plain",
              bytes: 1,
            },
          ],
        },
      },
    ]);
    await expect(t.move(job.id)).rejects.toMatchObject({ code: "conflict" });
    expect(readFileSync(target, "utf8")).toBe("teal");
    expect(t.a.jobs.get(job.id).id).toBe(job.id);
  });

  it("rolls back both databases if a target constraint fails", async () => {
    const t = build();
    const job = await t.start();
    const child = await t.start(job.id);
    t.b.db.run(
      "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values (?, 'Collision', 'pi', 'usr_sam', ?, 'idle', '2026', '2026')",
      [child.id, JSON.stringify({ type: "person", id: "usr_sam" })],
    );
    await expect(t.move(job.id)).rejects.toThrow();
    expect(t.a.jobs.get(job.id).id).toBe(job.id);
    expect(t.b.jobs.get(child.id).title).toBe("Collision");
    expect(t.b.db.get("select id from jobs where id = ?", [job.id])).toBeUndefined();
  });
});
