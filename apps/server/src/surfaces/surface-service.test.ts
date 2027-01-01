import type { ActorRef, JobEvent, Principal } from "@turnpanel/api";
import { surfaceTools as uiTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { JobEventStore } from "../jobs/event-store.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { SurfaceService } from "./surface-service.js";
import { registerSurfaceTools } from "./tools.js";

const SPACE = "spc_alpha";
const JOB = "job_one";
const OTHER_JOB = "job_two";

let db: Database;
let hub: Hub;
let events: JobEventStore;
let archived: Set<string>;
let sent: { jobId: string; text: string; by: ActorRef }[];
let sendFails: boolean;
let watchers: number;
let surfaces: SurfaceService;
let registry: ToolRegistry;

function addJob(id: string) {
  db.run(
    "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values (?, 't', 'fake', 'usr_sam', '{}', 'running', 'now', 'now')",
    [id],
  );
}

beforeEach(() => {
  db = Database.openMemory("space");
  hub = new Hub();
  events = new JobEventStore(db, SPACE, hub);
  addJob(JOB);
  addJob(OTHER_JOB);
  archived = new Set();
  sent = [];
  sendFails = false;
  watchers = 1;
  surfaces = new SurfaceService({
    space: () => ({
      jobs: {
        get: (id: string) => ({ id, archivedAt: archived.has(id) ? "then" : null }) as never,
        send: async (jobId: string, message: { text: string }, by: ActorRef) => {
          if (sendFails) throw new Error("the harness is gone");
          sent.push({ jobId, text: message.text, by });
          return "turn" as const;
        },
      },
      events,
    }),
    watchers: () => watchers,
  });
  const facts = new FakeFacts()
    .space(SPACE)
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .person("usr_viewer", "member")
    .member("usr_sam", SPACE, "member")
    .member("usr_priya", SPACE, "member")
    .member("usr_viewer", SPACE, "viewer");
  registry = new ToolRegistry(new Broker(facts), new MemoryAudit(), Object.values(uiTools) as never);
  registerSurfaceTools(registry, { surfaces });
});
afterEach(() => db.close());

const choice = {
  version: 1,
  root: {
    type: "stack",
    children: [
      { type: "heading", text: "Ship when?" },
      {
        type: "choice",
        id: "when",
        name: "when",
        action: "ship",
        options: [
          { value: "fri", label: "Ship on Friday" },
          { value: "mon", label: "Ship on Monday" },
        ],
      },
    ],
  },
};

const stored = (jobId = JOB): JobEvent[] => events.read(jobId, 0, 100).events;
const call = (p: Principal, tool: string, input: unknown) =>
  registry.call({ principal: p, tool, space: SPACE, input });

describe("ui.describe", () => {
  it("gives jobs examples that ui.show accepts", async () => {
    const job = jobToken("usr_sam", SPACE, JOB);
    const { units, examples } = uiTools.uiDescribe.output.parse(await call(job, "ui.describe", {}));
    expect(units.map(({ type }) => type)).toEqual(
      expect.arrayContaining([
        "pane",
        "table",
        "chart",
        "map",
        "compare",
        "board",
        "calendar",
        "simulator",
        "weather",
        "poll",
        "diff",
        "disclosure",
        "choice",
        "progress",
      ]),
    );
    expect(examples).toHaveLength(11);
    for (const { title, surface } of examples ?? []) {
      await expect(call(job, "ui.show", { title, surface })).resolves.toMatchObject({ seen: true });
    }
  });

  it("describes a component's props and rejects an unknown type", async () => {
    const job = jobToken("usr_sam", SPACE, JOB);
    await expect(call(job, "ui.describe", { type: "text" })).resolves.toMatchObject({
      units: [
        {
          type: "text",
          props: {
            properties: {
              variant: { enum: expect.arrayContaining(["hint", "value", "caption"]) },
              weight: { enum: expect.arrayContaining(["medium", "semibold"]) },
              size: { enum: expect.arrayContaining(["micro", "ui", "body"]) },
            },
          },
        },
      ],
    });
    await expect(call(job, "ui.describe", { type: "table" })).resolves.toMatchObject({
      units: [{ type: "table", props: { required: expect.arrayContaining(["columns", "rows"]) } }],
    });
    await expect(call(job, "ui.describe", { type: "unknown" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

describe("ui.show", () => {
  it("validates against ui-schema and stores a surface.shown event", async () => {
    const r = (await call(jobToken("usr_sam", SPACE, JOB), "ui.show", {
      surface: choice,
      title: "Release",
    })) as {
      surfaceId: string;
      seen: boolean;
    };
    expect(r.surfaceId).toMatch(/^srf_[0-9a-z]{26}$/);
    expect(r.seen).toBe(true);
    const [event] = stored();
    expect(event).toMatchObject({
      kind: "surface.shown",
      data: { surfaceId: r.surfaceId, title: "Release" },
    });
  });

  it("tells the agent everything wrong at once and stores nothing", async () => {
    const bad = {
      version: 1,
      root: {
        type: "stack",
        children: [
          { type: "marquee" },
          { type: "text", text: "$nope" },
          { type: "text", text: "x", color: "red" },
        ],
      },
    };
    const err = await call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: bad }).catch(
      (e: Error) => e,
    );
    expect(err).toMatchObject({ code: "invalid_input" });
    expect((err as Error).message).toContain("call ui.show again");
    expect((err as Error).message.match(/^- /gm)).toHaveLength(3);
    expect(stored()).toHaveLength(0);
  });

  it("says whether anyone was looking", async () => {
    watchers = 0;
    const r = (await call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: choice })) as {
      seen: boolean;
    };
    expect(r.seen).toBe(false);
  });

  it("is for the job's own job; a run names the job", async () => {
    await expect(
      call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: choice, jobId: OTHER_JOB }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const run: Principal = {
      caller: "run",
      personId: "usr_sam",
      spaces: [SPACE],
      runId: "run_x",
      origin: "internal",
    };
    await expect(call(run, "ui.show", { surface: choice })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(call(run, "ui.show", { surface: choice, jobId: OTHER_JOB })).resolves.toBeDefined();
    expect(stored(OTHER_JOB)).toHaveLength(1);
  });

  it("isn't exposed to people, keys or apps", async () => {
    await expect(call(session("usr_sam"), "ui.show", { surface: choice, jobId: JOB })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("refuses an archived job: its surfaces are final", async () => {
    archived.add(JOB);
    await expect(call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: choice })).rejects.toMatchObject(
      { code: "conflict" },
    );
  });
});

describe("ui.update", () => {
  async function shown(surface: unknown = choice) {
    return (await call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface })) as { surfaceId: string };
  }

  it("patches in place and stores surface.updated", async () => {
    const progress = {
      version: 1,
      data: { label: "Starting" },
      root: { type: "progress", id: "p", label: "$label", value: 0.1 },
    };
    const { surfaceId } = await shown(progress);
    await call(jobToken("usr_sam", SPACE, JOB), "ui.update", {
      surfaceId,
      patch: { data: { label: "Halfway" }, units: { p: { value: 0.5 } } },
    });
    expect(stored().map((e) => e.kind)).toEqual(["surface.shown", "surface.updated"]);
    expect(surfaces.current(SPACE, JOB, surfaceId)).toMatchObject({
      data: { label: "Halfway" },
      root: { value: 0.5 },
    });
  });

  it("refuses a patch that would make the surface invalid", async () => {
    const { surfaceId } = await shown({
      version: 1,
      root: { type: "progress", id: "p", label: "x", value: 0.1 },
    });
    await expect(
      call(jobToken("usr_sam", SPACE, JOB), "ui.update", {
        surfaceId,
        patch: { units: { p: { value: 9 } } },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      call(jobToken("usr_sam", SPACE, JOB), "ui.update", { surfaceId, patch: {} }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(stored()).toHaveLength(1);
  });

  it("finds a surface again from the events after a restart", async () => {
    const { surfaceId } = await shown({
      version: 1,
      root: { type: "progress", id: "p", label: "x", value: 0.1 },
    });
    await call(jobToken("usr_sam", SPACE, JOB), "ui.update", {
      surfaceId,
      patch: { units: { p: { value: 0.4 } } },
    });
    const fresh = new SurfaceService({
      space: () => ({
        jobs: { get: () => ({ archivedAt: null }) as never, send: async () => "turn" as const },
        events,
      }),
      watchers: () => 0,
    });
    expect(fresh.current(SPACE, JOB, surfaceId)).toMatchObject({ root: { value: 0.4 } });
    expect(() => fresh.current(SPACE, OTHER_JOB, surfaceId)).toThrow(/isn't in this job/);
  });
});

describe("ui.respond", () => {
  async function shown() {
    return (
      (await call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: choice })) as { surfaceId: string }
    ).surfaceId;
  }
  const answer = (as: string, surfaceId: string, outcome: unknown) =>
    call(session(as), "ui.respond", { jobId: JOB, surfaceId, outcome });

  it("records the declared outcome and sends the words as the next user turn", async () => {
    const surfaceId = await shown();
    const r = await answer("usr_sam", surfaceId, { kind: "action", action: "ship", value: "fri" });
    expect(r).toEqual({ recorded: true, answeredBy: "usr_sam" });
    expect(stored().at(-1)).toMatchObject({
      kind: "surface.result",
      data: {
        surfaceId,
        outcome: { kind: "action", action: "ship", value: "fri" },
        by: { type: "person", id: "usr_sam" },
      },
    });
    expect(sent).toEqual([
      { jobId: JOB, text: "Chose: Ship on Friday", by: { type: "person", id: "usr_sam" } },
    ]);
  });

  it("lets the first answer win and tells the others who answered", async () => {
    const surfaceId = await shown();
    await answer("usr_sam", surfaceId, { kind: "action", action: "ship", value: "fri" });
    const second = await answer("usr_priya", surfaceId, { kind: "action", action: "ship", value: "mon" });
    expect(second).toEqual({ recorded: false, answeredBy: "usr_sam" });
    expect(stored().filter((e) => e.kind === "surface.result")).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("refuses outcomes the surface never offered", async () => {
    const surfaceId = await shown();
    await expect(
      answer("usr_sam", surfaceId, { kind: "action", action: "delete-all" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      answer("usr_sam", surfaceId, { kind: "action", action: "ship", value: "tue" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      answer("usr_sam", surfaceId, { kind: "secret", saved: true, name: "X" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(answer("usr_sam", surfaceId, { kind: "nonsense" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("needs act on the space: a viewer can read a surface but not answer it", async () => {
    const surfaceId = await shown();
    await expect(
      answer("usr_viewer", surfaceId, { kind: "action", action: "ship", value: "fri" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("disables inputs once the job is archived", async () => {
    const surfaceId = await shown();
    archived.add(JOB);
    await expect(
      answer("usr_sam", surfaceId, { kind: "action", action: "ship", value: "fri" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("keeps the answer even when the harness can't take the next turn, and says so", async () => {
    const surfaceId = await shown();
    sendFails = true;
    const r = (await answer("usr_sam", surfaceId, { kind: "action", action: "ship", value: "fri" })) as {
      recorded: boolean;
    };
    expect(r.recorded).toBe(true);
    expect(stored().at(-1)).toMatchObject({ kind: "notice", data: { code: "surface_result_not_delivered" } });
  });

  it("carries a form's values, never the form at large", async () => {
    const form = {
      version: 1,
      root: {
        type: "fields",
        children: [
          { type: "input", name: "email", label: "Email" },
          { type: "button", label: "Send", action: "send", submit: true },
        ],
      },
    };
    const { surfaceId } = (await call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: form })) as {
      surfaceId: string;
    };
    await expect(
      answer("usr_sam", surfaceId, {
        kind: "form",
        action: "send",
        values: { email: "sam@example.org", sneaky: "x" },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await answer("usr_sam", surfaceId, {
      kind: "form",
      action: "send",
      values: { email: "sam@example.org" },
    });
    expect(sent.at(-1)?.text).toBe("Submitted: email: sam@example.org");
  });

  it("reports a trusted unit's outcome without any value", async () => {
    const trusted = {
      version: 1,
      root: { type: "secret", name: "WEATHER_KEY", label: "Weather key", scope: "space" },
    };
    const { surfaceId } = (await call(jobToken("usr_sam", SPACE, JOB), "ui.show", { surface: trusted })) as {
      surfaceId: string;
    };
    await expect(
      answer("usr_sam", surfaceId, { kind: "secret", saved: true, name: "WEATHER_KEY", value: "hunter2" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await answer("usr_sam", surfaceId, { kind: "secret", saved: true, name: "WEATHER_KEY" });
    expect(sent.at(-1)?.text).toBe("Saved the secret WEATHER_KEY.");
  });
});

describe("apps.open's surface", () => {
  it("is a surface whose root is the app unit", () => {
    const r = surfaces.showApp(SPACE, JOB, { appId: "app_01jtestaaaaaaaaaaaaaaaaaaa", view: "main" });
    expect(stored()[0]).toMatchObject({
      kind: "surface.shown",
      data: { surfaceId: r.surfaceId, surface: { root: { type: "app", view: "main" } } },
    });
  });
});
