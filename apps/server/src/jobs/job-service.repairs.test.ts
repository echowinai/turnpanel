import type { Job } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// The one-time repair of flattened helper parents (jobs.md, "Nested helper ownership and recovery"; ticket #134):
// it runs after the space opens, gives the same result as the first version, and runs once per database.

const SAM = { type: "person", id: "usr_sam" };
let db: Database;
const services: JobService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.closeAll();
  await settle();
  db?.close();
});

function open(): JobService {
  const harness = new FakeHarness("fake", FAKE_CAPABILITIES);
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events: new JobEventStore(db, "spc_alpha", new Hub()),
    hub: new Hub(),
    settings: {
      defaultHarnessModel: () => ({ harness: "fake", model: "fake-large" }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
      autoContinue: () => ({ enabled: true, limit: 5 }),
    },
    adapter: (id) => (id === "fake" ? harness : undefined),
    launchFor: async (job) => ({
      spaceId: "spc_alpha",
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://turnpanel.internal/mcp/spaces/spc_alpha", token: "tp_job_x" },
      launcher: new HostLauncher(),
      home: "/home/m-sam",
    }),
    isSpaceAdmin: () => false,
    stopGraceMs: 50,
  });
  services.push(service);
  return service;
}

function addJob(id: string, parent: string | null, callId?: string, owner = "usr_sam"): void {
  db.run(
    `insert into jobs (id, title, harness, owner_id, created_by, status, parent_job_id, origin, workdir, created_at, updated_at)
     values (?, ?, 'fake', ?, ?, 'idle', ?, ?, '/work', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
    [
      id,
      id,
      owner,
      JSON.stringify({ ...SAM, id: owner }),
      parent,
      callId === undefined ? null : JSON.stringify({ kind: "harness_subagent", callId }),
    ],
  );
}

const nextSeq = new Map<string, number>();
function addEvent(jobId: string, kind: string, data: object): void {
  const seq = (nextSeq.get(jobId) ?? 0) + 1;
  nextSeq.set(jobId, seq);
  db.run(
    "insert into job_events (job_id, seq, id, at, turn_id, kind, data) values (?, ?, ?, ?, null, ?, ?)",
    [jobId, seq, `evt_${jobId}_${seq}`, "2026-11-01T00:00:00.000Z", kind, JSON.stringify(data)],
  );
  db.run("update jobs set last_seq = ? where id = ?", [seq, jobId]);
}

const call = (jobId: string, callId: string, name: string) =>
  addEvent(jobId, "tool.started", { callId, name, title: name, category: "other", input: {} });
const output = (jobId: string, callId: string, result: unknown) =>
  addEvent(jobId, "tool.output", { callId, text: JSON.stringify(result) });

const parents = () =>
  Object.fromEntries(
    db
      .all<{ id: string; parent_job_id: string | null }>("select id, parent_job_id from jobs")
      .map((r) => [r.id, r.parent_job_id]),
  );

/** The repair as nightly.57 and .58 shipped it, one full scan per helper; the oracle for unchanged results. */
function firstVersionRepair(service: JobService): void {
  const attribute = (
    service as unknown as {
      attributeStartedHelper(parent: Job, callId: string, output: string): void;
    }
  ).attributeStartedHelper.bind(service);
  const outputs = db.all<{ job_id: string; call_id: string; text: string }>(
    `select e.job_id, json_extract(e.data, '$.callId') as call_id, json_extract(e.data, '$.text') as text
    from job_events e join jobs j on j.id = e.job_id where e.kind = 'tool.output'
    and json_extract(j.origin, '$.kind') = 'harness_subagent'
    and exists (select 1 from job_events c where c.job_id = e.job_id and c.kind = 'tool.started'
    and json_extract(c.data, '$.callId') = json_extract(e.data, '$.callId')
    and json_extract(c.data, '$.name') in ('jobs.start', 'jobs_start', 'mcp__turnpanel__jobs_start', 'mcp__turnpanel__jobs.start'))`,
  );
  for (const row of outputs) attribute(service.get(row.job_id), row.call_id, row.text);
  const candidates = db.all<{ id: string; parent_job_id: string; call_id: string }>(
    "select id, parent_job_id, json_extract(origin, '$.callId') as call_id from jobs where json_extract(origin, '$.kind') = 'harness_subagent' and json_extract(origin, '$.callId') is not null",
  );
  for (const child of candidates) {
    const owners = db.all<{ job_id: string }>(
      "select distinct job_id from job_events where kind = 'tool.started' and json_extract(data, '$.callId') = ? and job_id != ?",
      [child.call_id, child.id],
    );
    if (owners.length !== 1) continue;
    const owner = owners[0]?.job_id;
    if (!owner) continue;
    let current: string | null = owner;
    const seen = new Set([child.id]);
    while (current && current !== child.parent_job_id && !seen.has(current)) {
      seen.add(current);
      current =
        db.get<{ parent_job_id: string | null }>("select parent_job_id from jobs where id = ?", [current])
          ?.parent_job_id ?? null;
    }
    if (current === child.parent_job_id && owner !== current) {
      db.run("update jobs set parent_job_id = ? where id = ?", [owner, child.id]);
    }
  }
}

/** A root job whose helpers were flattened onto it, beside the cases the repair must leave alone. */
function flattenedTree(): void {
  addJob("job_root", null);
  addJob("job_helper", "job_root", "call_helper");
  call("job_root", "call_helper", "Agent");
  // A nested native helper flattened onto the root; its spawning call is in the helper's transcript.
  addJob("job_nested", "job_root", "call_nested");
  call("job_helper", "call_nested", "Agent");
  // A job the helper started through the shared credential's jobs.start, flattened onto the root.
  addJob("job_started", "job_root");
  call("job_helper", "start_1", "mcp__turnpanel__jobs_start");
  output("job_helper", "start_1", { id: "job_started", status: "running" });
  // The same, through the harness's other spelling of the tool and a structured MCP result.
  addJob("job_started_2", "job_root");
  call("job_helper", "start_2", "jobs.start");
  output("job_helper", "start_2", { structuredContent: { id: "job_started_2" } });
  // A result that names a job but isn't from jobs.start is no evidence.
  addJob("job_read", "job_root");
  call("job_helper", "read_1", "Read");
  output("job_helper", "read_1", { id: "job_read" });
  // A started job of someone else's stays where it is.
  addJob("job_lee", "job_root", undefined, "usr_lee");
  call("job_helper", "start_3", "jobs_start");
  output("job_helper", "start_3", { id: "job_lee" });
  // Two jobs made the same spawning call: ambiguous, left alone.
  addJob("job_ambiguous", "job_root", "call_dup");
  addJob("job_helper_2", "job_root", "call_helper_2");
  call("job_root", "call_helper_2", "Agent");
  call("job_helper", "call_dup", "Agent");
  call("job_helper_2", "call_dup", "Agent");
  // The only call is in another tree, so moving there would leave the helper's tree.
  addJob("job_other_root", null);
  addJob("job_elsewhere", "job_root", "call_elsewhere");
  call("job_other_root", "call_elsewhere", "Agent");
  // A helper with no spawning call id.
  addJob("job_no_call", "job_root", undefined);
  db.run("update jobs set origin = ? where id = 'job_no_call'", [
    JSON.stringify({ kind: "harness_subagent" }),
  ]);
}

describe("the helper parent repair", () => {
  it("moves the same helpers as the first version, and only those", async () => {
    db = Database.openMemory("space");
    nextSeq.clear();
    flattenedTree();
    const service = open();
    const before = parents();
    firstVersionRepair(service);
    const expected = parents();
    for (const [id, parent] of Object.entries(before)) {
      db.run("update jobs set parent_job_id = ? where id = ?", [parent, id]);
    }
    expect(parents()).toEqual(before);

    await service.runStartupRepairs();
    expect(parents()).toEqual(expected);
    expect(expected).toMatchObject({
      job_nested: "job_helper",
      job_started: "job_helper",
      job_started_2: "job_helper",
      job_read: "job_root",
      job_lee: "job_root",
      job_ambiguous: "job_root",
      job_elsewhere: "job_root",
      job_no_call: "job_root",
    });
  });

  it("doesn't run when the space opens, and doesn't run again once it finished", async () => {
    db = Database.openMemory("space");
    nextSeq.clear();
    flattenedTree();
    const first = open();
    expect(first.get("job_nested").parentJobId).toBe("job_root");
    await first.runStartupRepairs();
    expect(first.get("job_nested").parentJobId).toBe("job_helper");
    expect(db.all("select name from startup_repairs")).toEqual([{ name: "subagent_parents" }]);

    // Flatten it again by hand: a restart leaves it, since the repair already ran in this database.
    db.run("update jobs set parent_job_id = 'job_root' where id = 'job_nested'");
    const restarted = open();
    const lines: string[] = [];
    await restarted.runStartupRepairs({ log: (line) => lines.push(line) });
    expect(restarted.get("job_nested").parentJobId).toBe("job_root");
    expect(lines).toEqual([]);
  });

  it("gives up when told to and runs in full at the next start", async () => {
    db = Database.openMemory("space");
    nextSeq.clear();
    flattenedTree();
    const lines: string[] = [];
    await open().runStartupRepairs({ log: (line) => lines.push(line), stopped: () => true });
    expect(db.all("select name from startup_repairs")).toEqual([]);
    expect(lines.at(-1)).toContain("stopped because the space closed");

    const restarted = open();
    await restarted.runStartupRepairs({ log: (line) => lines.push(line) });
    expect(restarted.get("job_nested").parentJobId).toBe("job_helper");
    expect(lines.at(-1)).toMatch(/helper parent check done in [\d.]+ s, 3 repaired/);
  });

  it("keeps a space with a large transcript table answering while it runs", {
    timeout: 300_000,
  }, async () => {
    // About the size of the space that kept nightly.58 from starting: 276,504 events, of which a third are tool
    // calls and their results from helpers, each with a payload SQLite has to parse.
    db = Database.openMemory("space");
    nextSeq.clear();
    const jobs = 300;
    const perJob = 922;
    const padding = "x".repeat(300);
    const insertJob = db.raw().prepare(
      `insert into jobs (id, title, harness, owner_id, created_by, status, parent_job_id, origin, workdir, last_seq, created_at, updated_at)
         values (?, ?, 'fake', 'usr_sam', '{"type":"person","id":"usr_sam"}', 'idle', ?, ?, '/work', ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
    );
    const insertEvent = db
      .raw()
      .prepare(
        "insert into job_events (job_id, seq, id, at, turn_id, kind, data) values (?, ?, ?, '2026-11-01T00:00:00.000Z', null, ?, ?)",
      );
    db.transaction(() => {
      insertJob.run("job_big_root", "Root", null, null, 0);
      for (let j = 0; j < jobs; j += 1) {
        const id = `job_big_${j}`;
        // Every other job is a helper, flattened onto the root; its spawn call is in the previous job.
        const origin = j % 2 ? JSON.stringify({ kind: "harness_subagent", callId: `spawn_${j}` }) : null;
        insertJob.run(id, id, "job_big_root", origin, perJob);
        for (let seq = 1; seq <= perJob; seq += 1) {
          const kind = seq % 3 === 0 ? "message.assistant" : seq % 3 === 1 ? "tool.started" : "tool.output";
          const callId = `call_${j}_${Math.ceil(seq / 3)}`;
          const data =
            kind === "tool.started"
              ? { callId, name: "Read", title: "Read a file", category: "read", input: { path: padding } }
              : kind === "tool.output"
                ? { callId, text: padding }
                : { messageId: `m_${j}_${seq}`, text: "Done" };
          insertEvent.run(id, seq, `evt_${j}_${seq}`, kind, JSON.stringify(data));
        }
      }
    });
    // Job 0 started helper 1 natively, so helper 1 belongs under it.
    const spawnSeq = perJob + 1;
    insertEvent.run(
      "job_big_0",
      spawnSeq,
      "evt_spawn",
      "tool.started",
      JSON.stringify({ callId: "spawn_1", name: "Agent", title: "Agent", category: "other", input: {} }),
    );
    expect(db.get<{ n: number }>("select count(*) as n from job_events")?.n).toBe(jobs * perJob + 1);

    let opened = performance.now();
    const service = open();
    opened = performance.now() - opened;
    expect(opened).toBeLessThan(1000);

    let longest = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    const began = performance.now();
    await service.runStartupRepairs();
    const took = performance.now() - began;
    clearInterval(ticker);

    expect(service.get("job_big_1").parentJobId).toBe("job_big_0");
    expect(service.get("job_big_3").parentJobId).toBe("job_big_root");
    // The first version took minutes on this table, all of it with the server unable to answer.
    expect(took).toBeLessThan(60_000);
    expect(longest).toBeLessThan(500);
  });
});
