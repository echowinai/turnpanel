import { type InboxTask, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { directorOf, FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { InboxTaskStore } from "./inbox-tasks.js";
import { registerInboxTaskTools } from "./inbox-tasks-tools.js";

const SAM = "usr_sam";
const PRIYA = "usr_priya";
const DIR_SPACE = "spc_director";
const MKTG = "spc_mktg";
const DEV = "spc_dev";

function setup() {
  const db = Database.openMemory("cluster");
  const store = new InboxTaskStore(db, () => new Date("2026-12-14T16:00:00.000Z"));
  const facts = new FakeFacts()
    .person(SAM, "admin")
    .person(PRIYA, "member")
    .director(DIR_SPACE, SAM)
    .space(MKTG)
    .space(DEV)
    .member(SAM, MKTG, "admin")
    .member(SAM, DEV, "admin")
    .member(PRIYA, MKTG, "member");
  const broker = new Broker(facts);
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(broker, audit, TOOLS);
  const changed: string[] = [];
  const woken: { personId: string; task: InboxTask }[] = [];
  registerInboxTaskTools(registry, {
    store,
    canAccessSpace: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId) !== undefined,
    changed: (personId) => changed.push(personId),
    onDirectorTaskResolved: (personId, task) => woken.push({ personId, task }),
  });
  return { registry, store, changed, woken, audit };
}

describe("Inbox Kanban tasks (inbox.tasks.*)", () => {
  it("pages past 200, omits private contents and inaccessible tasks, and opens the exact older item", async () => {
    const t = setup();
    const create = (person: string, spaceId: string) =>
      t.store.create(person, {
        title: "Private",
        kind: "decision",
        status: "needs_action",
        priority: "normal",
        createdBy: "person",
        spaceId,
      });
    for (let i = 0; i < 201; i++) create(PRIYA, DEV);
    const mine = Array.from({ length: 205 }, () => create(PRIYA, MKTG));
    const other = create(SAM, MKTG);
    const denied = create(PRIYA, DEV);
    const read = (cursor?: string) =>
      t.registry.call({
        principal: session(PRIYA),
        tool: "inbox.tasks.pending",
        input: { cursor },
      }) as Promise<{ items: Pick<InboxTask, "id" | "kind" | "spaceId">[]; next: string | null }>;
    const first = await read();
    if (!first.next) throw new Error("Expected another page");
    const last = await read(first.next);
    expect(last.next).toBeNull();
    expect([...first.items, ...last.items]).toEqual(
      mine.map(({ id, spaceId, kind }) => ({ id, spaceId, kind })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    const exact = (taskId: string) =>
      t.registry.call({ principal: session(PRIYA), tool: "inbox.tasks.list", input: { taskId } });
    expect(await exact(other.id)).toEqual({ items: [] });
    expect(await exact(denied.id)).toEqual({ items: [] });
    const id = last.items.at(-1)?.id;
    if (!id) throw new Error("Expected a linked item");
    expect(await exact(id)).toEqual({ items: [t.store.get(PRIYA, id)] });
    t.store.update(PRIYA, id, { status: "done" });
    expect((await read(first.next)).items.map((t) => t.id)).not.toContain(id);
    expect(t.changed).toEqual([]);
  });

  it("lets Director queue decisions and feedback for the person, and wakes Director when the person responds", async () => {
    const t = setup();
    const director = directorOf(SAM, DIR_SPACE);
    const sam = session(SAM);

    const created = (await t.registry.call({
      principal: director,
      tool: "inbox.tasks.create",
      input: {
        title: "Choose Cycle 2 experiment format",
        description: "Option A: 3 short demo clips. Option B: 1 deep-dive post.",
        kind: "decision",
        priority: "urgent",
        spaceId: MKTG,
        outcomeId: "out_1",
      },
    })) as { task: InboxTask };

    expect(created.task).toMatchObject({
      createdBy: "director",
      status: "needs_action",
      kind: "decision",
      priority: "urgent",
      spaceId: MKTG,
      outcomeId: "out_1",
      linkRoute: "/director",
    });

    const feedback = (await t.registry.call({
      principal: director,
      tool: "inbox.tasks.create",
      input: {
        title: "Review landing page draft",
        kind: "feedback",
        spaceId: DEV,
        jobId: "job_42",
      },
    })) as { task: InboxTask };
    expect(feedback.task).toMatchObject({
      status: "backlog",
      linkRoute: `/spaces/${DEV}/jobs/job_42`,
    });

    // Listing keeps needs_action ahead of backlog, and respects spaceId filter.
    const listed = (await t.registry.call({
      principal: sam,
      tool: "inbox.tasks.list",
      input: {},
    })) as { items: InboxTask[] };
    expect(listed.items.map((i) => i.id)).toEqual([created.task.id, feedback.task.id]);

    const onlyDev = (await t.registry.call({
      principal: sam,
      tool: "inbox.tasks.list",
      input: { spaceId: DEV },
    })) as { items: InboxTask[] };
    expect(onlyDev.items.map((i) => i.id)).toEqual([feedback.task.id]);

    // Person responds and resolves the Director-created decision -> wakes Director!
    const updated = (await t.registry.call({
      principal: sam,
      tool: "inbox.tasks.update",
      input: {
        taskId: created.task.id,
        status: "done",
        response: "Go with Option A: 3 short workflow demo clips.",
      },
    })) as { task: InboxTask };
    expect(updated.task.status).toBe("done");
    expect(updated.task.resolvedAt).toBeTruthy();
    expect(t.woken).toHaveLength(1);
    expect(t.woken[0]?.task.response).toContain("Option A");

    // Moving a person-created task to done does NOT wake Director.
    const selfTask = (await t.registry.call({
      principal: sam,
      tool: "inbox.tasks.create",
      input: { title: "Check billing receipt", kind: "task" },
    })) as { task: InboxTask };
    await t.registry.call({
      principal: sam,
      tool: "inbox.tasks.update",
      input: { taskId: selfTask.task.id, status: "done" },
    });
    expect(t.woken).toHaveLength(1);
  });

  it("isolates tasks per person and refuses inaccessible spaceIds", async () => {
    const t = setup();
    const sam = session(SAM);
    const priya = session(PRIYA);

    const created = (await t.registry.call({
      principal: sam,
      tool: "inbox.tasks.create",
      input: { title: "Sam's private decision", kind: "decision" },
    })) as { task: InboxTask };

    const priyaList = (await t.registry.call({
      principal: priya,
      tool: "inbox.tasks.list",
      input: {},
    })) as { items: InboxTask[] };
    expect(priyaList.items).toEqual([]);

    await expect(
      t.registry.call({
        principal: priya,
        tool: "inbox.tasks.update",
        input: { taskId: created.task.id, status: "done" },
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Priya cannot create a task linked to DEV (she has no access to DEV).
    await expect(
      t.registry.call({
        principal: priya,
        tool: "inbox.tasks.create",
        input: { title: "Sneak into Dev", spaceId: DEV },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});
