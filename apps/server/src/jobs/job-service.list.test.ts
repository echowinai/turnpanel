import type { PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// jobs.list filters before it pages, so an app that starts many jobs doesn't push everyone else's out of the
// first page (jobs.md section 3, "Jobs started by an app").

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });

let db: Database;
afterEach(() => db?.close());

function setup() {
  db = Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harness = new FakeHarness();
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "fake", model: "fake-large" }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === harness.id ? harness : undefined),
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
  const start = async (
    text: string,
    extra: { appId?: string; parentJobId?: string; owner?: string } = {},
  ) => {
    const job = await service.start({
      owner: extra.owner ?? "usr_sam",
      createdBy: { type: "person", id: extra.owner ?? "usr_sam" },
      message: msg(text),
      ...(extra.appId ? { origin: { kind: "app" as const, appId: extra.appId } } : {}),
      ...(extra.parentJobId ? { parentJobId: extra.parentJobId } : {}),
    });
    harness.last.reply("Done.");
    await settle();
    return job;
  };
  const ids = (input: Parameters<JobService["list"]>[0]) => service.list(input).items.map((j) => j.id);
  return { service, start, ids };
}

describe("jobs.list filters", () => {
  it("leaves an app's work out of the page, so 60 app jobs don't hide a person's own", async () => {
    const { start, service, ids } = setup();
    const own = await start("Write the brief");
    for (let i = 0; i < 60; i++) await start(`Story ${i}`, { appId: "app_stories" });

    // Everything at once: the app's jobs fill the first page and the person's job is past it.
    const first = service.list({ includeArchived: false, limit: 50 });
    expect(first.items.map((j) => j.id)).not.toContain(own.id);
    expect(first.next).not.toBeNull();
    // Following `next` reaches it.
    expect(ids({ includeArchived: false, limit: 50, cursor: first.next ?? undefined })).toContain(own.id);

    // Without the app's work, it is on the first page by itself.
    const regular = service.list({ includeArchived: false, excludeAppIds: ["app_stories"], limit: 50 });
    expect(regular.items.map((j) => j.id)).toEqual([own.id]);
    expect(regular.next).toBeNull();

    // The app's own list pages on its own.
    const app1 = service.list({ includeArchived: false, appIds: ["app_stories"], limit: 50 });
    expect(app1.items).toHaveLength(50);
    const app2 = service.list({
      includeArchived: false,
      appIds: ["app_stories"],
      limit: 50,
      cursor: app1.next ?? undefined,
    });
    expect(app2.items).toHaveLength(10);
    expect(app2.next).toBeNull();
  });

  it("counts the jobs under an app's job as that app's work, and marks them with the app", async () => {
    const { start, service, ids } = setup();
    const appJob = await start("Draft a story", { appId: "app_stories" });
    const helper = await start("Find quotes", { parentJobId: appJob.id });
    const grandhelper = await start("Check a quote", { parentJobId: helper.id });
    // A job another app started under it is that app's.
    const otherApp = await start("Translate", { appId: "app_lang", parentJobId: helper.id });
    const own = await start("Plan the week");
    const ownHelper = await start("Check calendars", { parentJobId: own.id });

    expect(ids({ includeArchived: false, appIds: ["app_stories"], limit: 50 }).sort()).toEqual(
      [appJob.id, helper.id, grandhelper.id].sort(),
    );
    expect(ids({ includeArchived: false, excludeAppIds: ["app_stories"], limit: 50 }).sort()).toEqual(
      [otherApp.id, own.id, ownHelper.id].sort(),
    );
    expect(ids({ includeArchived: false, appIds: [], limit: 50 })).toEqual([]);
    const listed = service.list({ includeArchived: false, appIds: ["app_stories"], limit: 50 }).items;
    expect(listed.find((j) => j.id === grandhelper.id)?.ancestorAppId).toBe("app_stories");
  });

  it("lists only archived jobs, or only one owner's, before paging", async () => {
    const { start, service, ids } = setup();
    const old = await start("Old notes");
    await service.archive(old.id, sam, false);
    for (let i = 0; i < 3; i++) await start(`Live ${i}`);
    const alex = await start("Alex's job", { owner: "usr_alex" });

    expect(ids({ includeArchived: false, archivedOnly: true, limit: 2 })).toEqual([old.id]);
    expect(ids({ includeArchived: false, ownerId: "usr_alex", limit: 2 })).toEqual([alex.id]);
  });

  it("lists only the jobs asked for by id, still applying the other filters", async () => {
    const { start, service, ids } = setup();
    const a = await start("First");
    const b = await start("Second");
    await start("Third");
    const archived = await start("Old");
    await service.archive(archived.id, sam, false);

    expect(
      ids({ includeArchived: false, ids: [a.id, b.id, archived.id, "job_missing"], limit: 50 }).sort(),
    ).toEqual([a.id, b.id].sort());
    expect(ids({ includeArchived: false, ids: [], limit: 50 })).toEqual([]);
  });
});

// Ticket #221: the sidebar sorts by live state and latest activity, so it has to page in that order too, or a job
// created before the newest 50 but busy today stays hidden until the person scrolls to the end.
describe("jobs.list in activity order", () => {
  const touch = (id: string, at: string, status?: string) =>
    db.run(`update jobs set updated_at = ?${status ? ", status = ?" : ""} where id = ?`, [
      at,
      ...(status ? [status] : []),
      id,
    ]);

  it("puts a recently active older job on the first page, where created order leaves it on the second", async () => {
    const { start, ids } = setup();
    const busy = await start("Migration test");
    const later: string[] = [];
    for (let i = 0; i < 60; i++) later.push((await start(`Later ${i}`)).id);
    for (const [i, id] of later.entries()) touch(id, `2026-11-25T10:${String(i).padStart(2, "0")}:00.000Z`);
    touch(busy.id, "2026-11-30T15:05:57.000Z");

    expect(ids({ includeArchived: false, limit: 50 })).not.toContain(busy.id);
    const first = ids({ includeArchived: false, order: "activity", limit: 50 });
    expect(first[0]).toBe(busy.id);
  });

  it("pages waiting, then running, then the rest by latest activity, with no job lost or repeated", async () => {
    const { start, service } = setup();
    const made: string[] = [];
    for (let i = 0; i < 9; i++) made.push((await start(`Job ${i}`)).id);
    // Same timestamps for some, so the id breaks the tie.
    const stamp = ["01", "05", "05", "03", "09", "02", "07", "07", "04"];
    for (const [i, id] of made.entries()) touch(id, `2026-11-29T08:${stamp[i]}:00.000Z`);
    touch(made[0] as string, "2026-11-01T00:00:00.000Z", "waiting");
    touch(made[3] as string, "2026-11-02T00:00:00.000Z", "running");
    touch(made[5] as string, "2026-11-03T00:00:00.000Z", "starting");

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = service.list({
        includeArchived: false,
        order: "activity",
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...page.items.map((j) => j.id));
      cursor = page.next ?? undefined;
    } while (cursor);

    const all = service.list({ includeArchived: false, limit: 50 }).items;
    const rank = (s: string) => (s === "waiting" ? 0 : s === "running" || s === "starting" ? 1 : 2);
    const expected = [...all]
      .sort(
        (x, y) =>
          rank(x.status) - rank(y.status) ||
          y.updatedAt.localeCompare(x.updatedAt) ||
          y.id.localeCompare(x.id),
      )
      .map((j) => j.id);
    expect(seen).toEqual(expected);
    expect(seen[0]).toBe(made[0]);
    expect(seen.slice(1, 3)).toEqual([made[5], made[3]]);
  });

  it("refuses a cursor it didn't give", async () => {
    const { start, service } = setup();
    await start("One");
    expect(() =>
      service.list({ includeArchived: false, order: "activity", cursor: "job_x", limit: 5 }),
    ).toThrow(/cursor/);
  });
});
