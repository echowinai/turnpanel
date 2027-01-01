import type { Principal } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Hub } from "../stream/hub.js";
import { StreamServer, type StreamSocket } from "../stream/server.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { registerActionTools } from "./tools.js";

const SPACE = "spc_01hzyabcdefghjkmnpqrstvwxy";
const OTHER = "spc_01hzyabcdefghjkmnpqrstvwxz";
const JOB = "job_01hzyabcdefghjkmnpqrstvwxy";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .person("usr_vera", "member")
  .person("usr_ada", "admin")
  .space(SPACE)
  .space(OTHER)
  .member("usr_sam", SPACE, "member")
  .member("usr_priya", SPACE, "member")
  .member("usr_vera", SPACE, "viewer");

function setup(publicUrl?: string, desktop = true) {
  const hub = new Hub();
  const broker = new Broker(facts);
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(broker, audit);
  registerActionTools(registry, { broker, hub, hasDesktop: () => desktop, publicUrl: () => publicUrl });
  const stream = new StreamServer({
    hub,
    broker,
    locateJob: () => undefined,
    replayJob: () => [],
  });
  const call = (principal: Principal, tool: string, input: unknown) =>
    registry.call({ principal, tool, input }) as Promise<Record<string, unknown>>;
  /** A window of this person, subscribed to their actions topic. */
  const openWindow = (personId: string, topic = `actions:${personId}`) => {
    const sent: { op: string; event?: Record<string, unknown>; code?: string }[] = [];
    const socket: StreamSocket = { send: (d) => sent.push(JSON.parse(d)), close: () => {} };
    stream.connect(socket, session(personId)).handle(JSON.stringify({ op: "sub", id: "a1", topic }));
    return sent;
  };
  return { call, openWindow, audit };
}

describe("actions.run", () => {
  it("sends the action to the person's open window, with the job's space filled in, and audits the id", async () => {
    const { call, openWindow, audit } = setup();
    const sams = openWindow("usr_sam");
    const priyas = openWindow("usr_priya");
    const out = await call(jobToken("usr_sam", SPACE, JOB), "actions.run", {
      id: "files.open",
      params: { file: "/work/notes/plan.md" },
    });
    expect(out).toMatchObject({ delivered: true, windows: 1 });
    expect(out.link).toBe(`/spaces/${SPACE}/files?path=%2Fwork%2Fnotes&open=%2Fwork%2Fnotes%2Fplan.md`);
    expect(sams).toEqual([
      {
        op: "event",
        sub: "a1",
        event: expect.objectContaining({
          type: "action.run",
          id: "files.open",
          params: { file: "/work/notes/plan.md", spaceId: SPACE },
          from: { caller: "job", spaceId: SPACE, jobId: JOB },
        }),
      },
    ]);
    expect(priyas).toEqual([]);
    expect(audit.events.at(-1)).toMatchObject({
      action: "tool.called",
      outcome: "success",
      details: { id: "files.open" },
    });
  });

  it("says when the person has no window open, and gives the link to show", async () => {
    const { call } = setup("https://turnpanel.example.org");
    const out = await call(jobToken("usr_ada", SPACE, JOB), "actions.run", { id: "spaces.new" });
    expect(out).toMatchObject({
      delivered: false,
      windows: 0,
      link: "/?action=spaces.new",
      url: "https://turnpanel.example.org/?action=spaces.new",
    });
    expect(out.message).toContain("no TurnPanel window open");
  });

  it("never drives someone else's window", async () => {
    const { call, openWindow } = setup();
    const priyas = openWindow("usr_priya");
    await expect(
      call(jobToken("usr_sam", SPACE, JOB), "actions.run", { id: "home.open", personId: "usr_priya" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(priyas).toEqual([]);
  });

  it("refuses a subscription to another person's actions", () => {
    const { openWindow } = setup();
    const sent = openWindow("usr_sam", "actions:usr_priya");
    expect(sent[0]).toMatchObject({ op: "error", code: "forbidden" });
  });

  it("explains an unknown id and params that don't fit", async () => {
    const { call } = setup();
    const job = jobToken("usr_sam", SPACE, JOB);
    await expect(call(job, "actions.run", { id: "spaces.fly" })).rejects.toMatchObject({
      code: "not_found",
      message: expect.stringContaining("actions.list"),
    });
    await expect(
      call(job, "actions.run", { id: "jobs.open", params: { jobId: "not-a-job" } }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses what the person couldn't do themselves, and the window-only actions", async () => {
    const { call } = setup();
    // A viewer can't start jobs, so their job can't open New job for them.
    await expect(
      call(jobToken("usr_vera", SPACE, JOB), "actions.run", { id: "jobs.new" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Sam isn't a member of the other space.
    await expect(
      call(jobToken("usr_sam", SPACE, JOB), "actions.run", { id: "memory.open", params: { spaceId: OTHER } }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(jobToken("usr_sam", SPACE, JOB), "actions.run", { id: "theme.toggle" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("needs a space for a space action from a credential that implies none", async () => {
    const { call } = setup();
    await expect(
      call(apiKey("usr_sam", "act", [SPACE]), "actions.run", { id: "memory.open" }),
    ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("spaceId") });
    const out = await call(apiKey("usr_sam", "act", [SPACE]), "actions.run", {
      id: "memory.open",
      params: { spaceId: SPACE, tab: "archived" },
    });
    expect(out.link).toBe(`/spaces/${SPACE}/memory?tab=archived`);
  });
});

describe("actions.list", () => {
  it("lists only what the person may do, with each action's params as JSON Schema", async () => {
    const { call } = setup();
    const member = (await call(jobToken("usr_sam", SPACE, JOB), "actions.list", {})) as {
      items: { id: string; params: { properties?: Record<string, unknown> } }[];
    };
    const ids = member.items.map((i) => i.id);
    expect(ids).toContain("jobs.new");
    expect(ids).toContain("files.open");
    // Window-only actions and admin-only ones are left out.
    expect(ids).not.toContain("theme.toggle");
    expect(ids).not.toContain("spaces.new");
    expect(member.items.find((i) => i.id === "files.open")?.params.properties).toHaveProperty("file");

    const viewer = (await call(jobToken("usr_vera", SPACE, JOB), "actions.list", {})) as {
      items: { id: string }[];
    };
    expect(viewer.items.map((i) => i.id)).not.toContain("jobs.new");
  });

  it("omits Desktop and refuses to launch it on Computer", async () => {
    const { call } = setup(undefined, false);
    const job = jobToken("usr_sam", SPACE, JOB);
    const list = await call(job, "actions.list", { search: "desktop" });
    expect(list.items).not.toContainEqual(expect.objectContaining({ id: "desktop.open" }));
    await expect(call(job, "actions.run", { id: "desktop.open" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("narrows by search words", async () => {
    const { call } = setup();
    const out = (await call(jobToken("usr_sam", SPACE, JOB), "actions.list", {
      search: "new automation",
    })) as {
      items: { id: string }[];
    };
    expect(out.items.map((i) => i.id).sort()).toEqual(["automations.new"]);
  });
});
