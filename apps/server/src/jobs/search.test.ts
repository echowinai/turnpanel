import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, type Job, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { registerSpaceTools } from "../spaces/tools.js";
import { Database } from "../storage/database.js";
import { migrate } from "../storage/migrations.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness } from "../testing/fake-harness.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { JobEventStore } from "./event-store.js";
import { ftsQuery, parseActivityCursor } from "./job-search.js";
import { JobService } from "./job-service.js";
import { registerJobTools } from "./tools.js";

const A = "spc_alpha";
const B = "spc_beta";

interface Hit {
  job: Job;
  spaceId: string;
  snippet: string;
  matchedIn: string;
}

/** Two spaces on one node, each with its own database, like the server's per-space contexts. */
function build() {
  const hub = new Hub();
  const harness = new FakeHarness("pi");
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));
  const spaces = new Map<string, { jobs: JobService; events: JobEventStore; db: Database }>();
  for (const id of [A, B]) {
    const db = Database.openMemory("space");
    const events = new JobEventStore(db, id, hub, clock);
    const jobs = new JobService({
      spaceId: id,
      db,
      events,
      hub,
      clock,
      settings: {
        defaultHarnessModel: () => ({ harness: "pi", model: null }),
        permissionMode: () => undefined,
        concurrentLimit: () => 8,
        idleTimeoutMs: () => 600_000,
      },
      adapter: (h) => (h === "pi" ? harness : undefined),
      launchFor: async (job) => ({
        spaceId: id,
        jobId: job.id,
        user: "space-runner",
        workdir: job.workdir,
        permissionMode: job.permissionMode,
        env: {},
        files: [],
        mcp: { url: "http://turnpanel.internal/mcp", token: "tp_job_x" },
        launcher: { start: async () => Promise.reject(new Error("unused")), writeFile: async () => {} },
        home: "/home/x",
      }),
      isSpaceAdmin: () => false,
    });
    spaces.set(id, { jobs, events, db });
  }
  const facts = new FakeFacts()
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .space(A)
    .space(B)
    .member("usr_sam", A, "viewer")
    .member("usr_priya", A, "member")
    .member("usr_priya", B, "member");
  const broker = new Broker(facts);
  const registry = new ToolRegistry(broker, new MemoryAudit(), TOOLS);
  registerSpaceTools(registry, {
    store: {
      all: () => [A, B].map((id) => ({ id, name: id, kind: "regular", homeNodeId: "node_1", resources: {} })),
      get: (id: string) => ({ id }),
    } as never,
    broker,
    lifecycle: { status: () => "running" } as never,
    localNodeId: "node_1",
    nodeName: () => "Main",
    canRun: () => true,
    canUseGpu: () => false,
    workspaceRole: (p) => facts.workspaceRole(p),
  });
  registerJobTools(registry, {
    space: (id) => spaces.get(id) as { jobs: JobService; events: JobEventStore },
    mayChangePermissionMode: () => false,
  });
  const start = (space: string, title: string, text: string) =>
    (spaces.get(space) as { jobs: JobService }).jobs.start({
      owner: "usr_priya",
      createdBy: { type: "person", id: "usr_priya" },
      title,
      message: { text, attachments: [] },
    });
  const call = (principal: ReturnType<typeof session>, tool: string, input: unknown) =>
    registry.call({ principal, tool, input });
  return { spaces, start, call };
}

function inSpace(t: ReturnType<typeof build>, id: string) {
  const found = t.spaces.get(id);
  if (!found) throw new Error(`no test space ${id}`);
  return found;
}

const search = async (
  t: ReturnType<typeof build>,
  who: ReturnType<typeof session>,
  input: Record<string, unknown>,
) => (await t.call(who, "jobs.search", input)) as { items: Hit[]; next: string | null };

describe("ftsQuery", () => {
  it("quotes every word and makes the last a prefix", () => {
    expect(ftsQuery("deploy  stag")).toBe('"deploy" "stag"*');
  });
  it("keeps operators and quotes as plain text", () => {
    expect(ftsQuery('a OR "b" NEAR(x) col:y*')).toBe('"a" "OR" """b""" "NEAR(x)" "col:y*"*');
  });
  it("has nothing for blank input", () => {
    expect(ftsQuery("   ")).toBeUndefined();
  });
  it("reads activity cursors", () => {
    expect(parseActivityCursor("2026-01-01T00:00:00.000Z|job_x")).toEqual({
      at: "2026-01-01T00:00:00.000Z",
      id: "job_x",
    });
    expect(parseActivityCursor("nonsense")).toBeUndefined();
  });
});

describe("jobs.recent", () => {
  it("lists jobs across readable spaces by latest activity and pages through them", async () => {
    const t = build();
    const first = await t.start(A, "First", "one");
    const second = await t.start(B, "Second", "two");
    const third = await t.start(A, "Third", "three");
    // Activity on the oldest job moves it to the top.
    inSpace(t, A).events.append(first.id, [
      { kind: "message.assistant", data: { messageId: "m1", text: "late reply" } },
    ]);
    const who = session("usr_priya");
    const all = (await t.call(who, "jobs.recent", {})) as { items: Job[]; next: string | null };
    expect(all.items.map((j) => j.id)).toEqual([first.id, third.id, second.id]);
    expect(all.items.map((j) => j.spaceId)).toEqual([A, A, B]);
    expect(all.next).toBeNull();

    const p1 = (await t.call(who, "jobs.recent", { limit: 2 })) as { items: Job[]; next: string | null };
    expect(p1.items.map((j) => j.id)).toEqual([first.id, third.id]);
    expect(p1.next).not.toBeNull();
    const p2 = (await t.call(who, "jobs.recent", { limit: 2, cursor: p1.next })) as {
      items: Job[];
      next: string | null;
    };
    expect(p2.items.map((j) => j.id)).toEqual([second.id]);
    expect(p2.next).toBeNull();
  });

  it("marks the sub-jobs of an app's job, at any depth, with that app", async () => {
    const t = build();
    const service = inSpace(t, A).jobs;
    const by = { type: "person", id: "usr_priya" } as const;
    const startUnder = (title: string, parentJobId: string) =>
      service.start({
        owner: "usr_priya",
        createdBy: by,
        title,
        parentJobId,
        message: { text: "go", attachments: [] },
      });
    const fromApp = await service.start({
      owner: "usr_priya",
      createdBy: by,
      title: "Ticket 7",
      origin: { kind: "app", appId: "app_board" },
      message: { text: "go", attachments: [] },
    });
    const child = await startUnder("Child", fromApp.id);
    const grandchild = await startUnder("Grandchild", child.id);
    const mine = await t.start(A, "Mine", "x");
    const mineChild = await startUnder("Mine child", mine.id);
    const items = ((await t.call(session("usr_priya"), "jobs.recent", {})) as { items: Job[] }).items;
    const byId = new Map(items.map((j) => [j.id, j]));
    expect(byId.get(fromApp.id)?.ancestorAppId).toBeUndefined();
    expect(byId.get(child.id)?.ancestorAppId).toBe("app_board");
    expect(byId.get(grandchild.id)?.ancestorAppId).toBe("app_board");
    expect(byId.get(mine.id)?.ancestorAppId).toBeUndefined();
    expect(byId.get(mineChild.id)?.ancestorAppId).toBeUndefined();
  });

  it("leaves out archived jobs unless asked", async () => {
    const t = build();
    const job = await t.start(A, "Old", "x");
    await inSpace(t, A).jobs.archive(job.id, { type: "person", id: "usr_priya" }, false);
    const who = session("usr_priya");
    expect(((await t.call(who, "jobs.recent", {})) as { items: Job[] }).items).toHaveLength(0);
    expect(
      ((await t.call(who, "jobs.recent", { includeArchived: true })) as { items: Job[] }).items,
    ).toHaveLength(1);
  });

  it("shows a viewer of space A only space A, and a key or job token only its spaces", async () => {
    const t = build();
    await t.start(A, "In A", "a");
    await t.start(B, "In B", "b");
    const ids = async (who: ReturnType<typeof session>) =>
      ((await t.call(who, "jobs.recent", {})) as { items: Job[] }).items.map((j) => j.spaceId);
    expect(await ids(session("usr_sam"))).toEqual([A]);
    expect(await ids(apiKey("usr_priya", "read", [B]))).toEqual([B]);
    expect(await ids(jobToken("usr_priya", A))).toEqual([A]);
  });
});

describe("jobs.search", () => {
  it("finds a job by its title and by message text, with a snippet", async () => {
    const t = build();
    const titled = await t.start(A, "Quarterly invoice export", "please start");
    const talked = await t.start(A, "Something else", "start");
    inSpace(t, A).events.append(talked.id, [
      {
        kind: "message.assistant",
        data: { messageId: "m1", text: "The reconciliation finished without errors." },
      },
    ]);
    const who = session("usr_priya");

    const byTitle = await search(t, who, { query: "invoice" });
    expect(byTitle.items.map((h) => h.job.id)).toEqual([titled.id]);
    expect(byTitle.items[0]).toMatchObject({ matchedIn: "title", spaceId: A });

    const byText = await search(t, who, { query: "reconcil" });
    expect(byText.items.map((h) => h.job.id)).toEqual([talked.id]);
    expect(byText.items[0]?.matchedIn).toBe("message");
    expect(byText.items[0]?.snippet).toContain("reconciliation");

    // The user's first message is indexed too.
    expect((await search(t, who, { query: "please" })).items.map((h) => h.job.id)).toEqual([titled.id]);
  });

  it("keeps the index in step when events are appended, a job is renamed and a job is deleted", async () => {
    const t = build();
    const job = await t.start(A, "Plain", "hello");
    const who = session("usr_priya");
    expect((await search(t, who, { query: "zebra" })).items).toHaveLength(0);

    inSpace(t, A).events.append(job.id, [
      { kind: "message.assistant", data: { messageId: "m2", text: "A zebra crossed." } },
      { kind: "message.delta", data: { messageId: "m3", text: "giraffe" } },
    ]);
    expect((await search(t, who, { query: "zebra" })).items).toHaveLength(1);
    expect((await search(t, who, { query: "giraffe" })).items).toHaveLength(0);

    inSpace(t, A).jobs.rename(job.id, "Renamed okapi");
    expect((await search(t, who, { query: "okapi" })).items).toHaveLength(1);
    expect((await search(t, who, { query: "plain" })).items).toHaveLength(0);

    await inSpace(t, A).jobs.delete(job.id);
    expect((await search(t, who, { query: "zebra" })).items).toHaveLength(0);
    expect((await search(t, who, { query: "okapi" })).items).toHaveLength(0);
  });

  it("indexes jobs and messages that existed before the migration", () => {
    const root = mkdtempSync(join(tmpdir(), "tp-mig-"));
    mkdirSync(join(root, "space"));
    const real = fileURLToPath(new URL("../../migrations/space/", import.meta.url));
    for (const f of readdirSync(real)) {
      // Leave out the search migration and every one after it, so the set has no gap.
      if (f < "0006_") copyFileSync(join(real, f), join(root, "space", f));
    }
    const db = Database.openMemory("space", { migrationsRoot: root });
    db.run(
      "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values ('job_old', 'Legacy ledger', 'pi', 'usr_priya', '{}', 'idle', 'x', 'x')",
    );
    db.run(
      "insert into job_events (job_id, seq, id, at, kind, data) values ('job_old', 1, 'evt_1', 'x', 'message.user', ?)",
      [JSON.stringify({ messageId: "m", text: "archaeology notes", attachments: [] })],
    );
    migrate(db, "space");
    const hits = db.all<{ kind: string }>(
      'select kind from job_search where job_search match \'"archaeology" OR "ledger"\' order by kind',
    );
    expect(hits.map((h) => h.kind)).toEqual(["title", "user"]);
  });

  it("treats search syntax as plain text", async () => {
    const t = build();
    await t.start(A, "Fix the build", "go");
    const who = session("usr_priya");
    for (const query of ['"', "build OR", "NEAR(", "title:build", "*", "a AND", "-build", "(("]) {
      await expect(search(t, who, { query })).resolves.toBeDefined();
    }
    expect((await search(t, who, { query: "build OR" })).items).toHaveLength(0);
    expect((await search(t, who, { query: "fix bui" })).items).toHaveLength(1);
  });

  it("ranks the better match first and pages", async () => {
    const t = build();
    for (let i = 0; i < 5; i++) await t.start(A, `Report ${i}`, "x");
    const who = session("usr_priya");
    const p1 = await search(t, who, { query: "report", limit: 2 });
    expect(p1.items).toHaveLength(2);
    expect(p1.next).toBe("2");
    const p2 = await search(t, who, { query: "report", limit: 2, cursor: p1.next });
    const p3 = await search(t, who, { query: "report", limit: 2, cursor: p2.next });
    const seen = [...p1.items, ...p2.items, ...p3.items].map((h) => h.job.id);
    expect(new Set(seen).size).toBe(5);
    expect(p3.next).toBeNull();
  });

  it("searches only spaces the caller can read", async () => {
    const t = build();
    await t.start(A, "Secret plan alpha", "x");
    await t.start(B, "Secret plan beta", "x");
    const sam = session("usr_sam");
    expect((await search(t, sam, { query: "secret" })).items.map((h) => h.spaceId)).toEqual([A]);
    const both = await search(t, session("usr_priya"), { query: "secret" });
    expect(both.items.map((h) => h.spaceId).sort()).toEqual([A, B]);
  });

  it("denies a spaceId the caller can't read, without saying whether it has matches", async () => {
    const t = build();
    await t.start(B, "Secret plan beta", "x");
    await expect(search(t, session("usr_sam"), { query: "secret", spaceId: B })).rejects.toBeInstanceOf(
      ApiError,
    );
    await expect(search(t, session("usr_sam"), { query: "secret", spaceId: B })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(search(t, session("usr_sam"), { query: "nothing", spaceId: B })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("holds credentials to their spaces, also when spaceId names another", async () => {
    const t = build();
    await t.start(A, "Shared topic a", "x");
    await t.start(B, "Shared topic b", "x");
    const key = apiKey("usr_priya", "read", [A]);
    expect((await search(t, key, { query: "topic" })).items.map((h) => h.spaceId)).toEqual([A]);
    await expect(search(t, key, { query: "topic", spaceId: B })).rejects.toMatchObject({ code: "forbidden" });
    const token = jobToken("usr_priya", B);
    expect((await search(t, token, { query: "topic" })).items.map((h) => h.spaceId)).toEqual([B]);
    expect((await search(t, session("usr_priya"), { query: "topic", spaceId: A })).items).toHaveLength(1);
  });
});

it("removes legacy system text from an existing search index without rewriting its events", () => {
  const root = mkdtempSync(join(tmpdir(), "tp-system-note-migration-"));
  const real = fileURLToPath(new URL("../../migrations/space/", import.meta.url));
  mkdirSync(join(root, "space"));
  for (const file of readdirSync(real))
    if (file < "0027") copyFileSync(join(real, file), join(root, "space", file));
  const db = Database.openMemory("space", { migrationsRoot: root });
  try {
    db.run(
      "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values ('job_old', 'Legacy ledger', 'pi', 'usr_sam', '{}', 'idle', 'now', 'now')",
    );
    const data = JSON.stringify({
      messageId: "old_note",
      text: "[System: GitHub connection changed. Check github_status.]",
      attachments: [],
    });
    db.run(
      "insert into job_events (job_id, seq, id, at, kind, data) values ('job_old', 1, 'evt_old', 'now', 'message.user', ?)",
      [data],
    );
    expect(db.all("select * from job_search where kind = 'user'")).toHaveLength(1);
    migrate(db, "space");
    expect(db.all("select * from job_search where kind = 'user'")).toEqual([]);
    expect(
      db.get<{ data: string; kind: string }>("select data, kind from job_events where id = 'evt_old'"),
    ).toEqual({ data, kind: "message.user" });
    expect(db.all("select * from job_search where kind = 'title'")).toHaveLength(1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
