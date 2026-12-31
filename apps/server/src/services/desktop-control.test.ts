import type { Job, serviceTools } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { FakeLauncher } from "../automations/test-kit.js";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { registerDesktopControl } from "./desktop-control.js";

const space = "spc_lab";
const user = "usr_sam";
function setup() {
  const facts = new FakeFacts().person(user, "member").space(space).member(user, space, "member");
  facts.person("usr_river", "member").member("usr_river", space, "member");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit);
  const launcher = new FakeLauncher();
  const job = { ownerId: user, harness: "claude-code", permissionMode: "ask" } as Job;
  const service = {
    authorization: { state: "member", personId: user },
    id: "svc_desk",
    name: "desktop-sam",
    runAs: "sam",
    user: "m-sam",
    startedAt: "today",
    health: "healthy",
    status: "running",
    definition: { command: ["/home/m-sam/.local/share/turnpanel/desktop/turnpanel-desktop", "run"] },
  } as serviceTools.ServiceView;
  const second = {
    ...service,
    id: "svc_river",
    name: "desktop-river",
    runAs: "river",
    user: "m-river",
    startedAt: "later",
    authorization: { state: "member", personId: "usr_river" },
    definition: { command: ["/home/m-river/.local/share/turnpanel/desktop/turnpanel-desktop", "run"] },
  } as serviceTools.ServiceView;
  const ask = vi.fn(async () => ({ action: "accept" as const, content: { allow: true } }));
  const grants = new Map<string, string>();
  const end = registerDesktopControl(registry, {
    container: () => true,
    launcher: () => launcher,
    home: (_, member) => `/home/${member}`,
    jobs: () => ({
      get: (id) => (id === "job_river" ? { ...job, ownerId: "usr_river" } : job),
      activeTurnId: () => "turn_one",
      hasDesktopGrant: (id, owner, service) => grants.get(id) === owner + service,
      grantDesktop: (id, owner, service) => {
        grants.set(id, owner + service);
      },
      ask,
    }),
    services: () => ({ list: () => [service, second] }),
  });
  const call = (input: unknown, principal = jobToken(user, space)) =>
    registry.call({ tool: "desktop.step", principal, space, input }) as Promise<{ frame: string }>;
  const observe = async (principal = jobToken(user, space)) => {
    const count = launcher.processes.length;
    const pending = call({ action: "observe" }, principal);
    await vi.waitFor(() => expect(launcher.processes.length).toBeGreaterThan(count));
    launcher.last.print(JSON.stringify({ jpeg: "YWJj", controls: [], windows: [], state: { session: 1 } }));
    launcher.last.exit(0);
    return pending;
  };
  return { launcher, service, job, end, ask, call, observe, audit };
}

describe("job desktop control", () => {
  it("shows only the member's active controller, replays on join and clears on release and turn end", async () => {
    const { end, observe, call, ask } = setup();
    const own = vi.fn(),
      other = vi.fn(),
      late = vi.fn();
    end.watch(space, user, own);
    end.watch(space, "usr_river", other);
    ask.mockResolvedValueOnce({ action: "accept", content: { allow: false } });
    await expect(call({ action: "observe" })).rejects.toMatchObject({ code: "forbidden" });
    expect(own.mock.calls).toEqual([[null]]);
    await observe();
    const leave = end.watch(space, user, late);
    leave();
    await call({ action: "release" });
    await observe();
    end("job_test");
    expect(own.mock.calls).toEqual([[null], ["job_test"], [null], ["job_test"], [null]]);
    expect(other.mock.calls).toEqual([[null]]);
    expect(late.mock.calls).toEqual([["job_test"]]);
  });
  it("rejects session tokens, plan mode, another owner and unapproved desktops before capture", async () => {
    const { call, launcher, job, ask, service } = setup();
    const request = { action: "observe" };
    await expect(call(request, session(user))).rejects.toMatchObject({ code: "forbidden" });
    job.permissionMode = "plan";
    await expect(call(request)).rejects.toMatchObject({ code: "forbidden" });
    job.permissionMode = "ask";
    job.ownerId = "usr_other";
    await expect(call(request)).rejects.toMatchObject({ code: "forbidden" });
    job.ownerId = user;
    service.authorization.state = "pending";
    await expect(call(request)).rejects.toMatchObject({ code: "unavailable" });
    expect(ask).not.toHaveBeenCalled();
    expect(launcher.processes).toHaveLength(0);
  });
  it("never launches a helper after refusal", async () => {
    const { ask, call, launcher } = setup();
    ask.mockResolvedValueOnce({ action: "accept", content: { allow: false } });
    await expect(call({ action: "observe" })).rejects.toMatchObject({ code: "forbidden" });
    expect(launcher.processes).toHaveLength(0);
  });
  it("serializes input, cancels on turn end and keeps typed text out of arguments and audit", async () => {
    const { end, observe, launcher, call, audit, ask } = setup();
    const { frame } = await observe();
    await expect(call({ action: "observe" }, jobToken(user, space, "job_two"))).rejects.toMatchObject({
      code: "conflict",
    });
    const action = { action: "type", text: "orchard-sample", frame };
    const running = call(action);
    await vi.waitFor(() => expect(launcher.processes).toHaveLength(2));
    await expect(call(action)).rejects.toMatchObject({ code: "conflict" });
    expect(launcher.last.argv.join(" ")).not.toContain(action.text);
    end("job_test");
    await expect(running).rejects.toMatchObject({ code: "unavailable" });
    expect(launcher.last.signals).toContain("SIGKILL");
    await expect(call(action)).rejects.toMatchObject({ code: "conflict" });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(audit.events)).not.toContain(action.text);
  });
  it("reserves one job per space across owners from pending consent until release", async () => {
    const { observe, call, ask, end } = setup();
    const other = jobToken("usr_river", space, "job_river");
    const consent = Promise.withResolvers<Awaited<ReturnType<typeof ask>>>();
    ask.mockReturnValueOnce(consent.promise);
    const first = observe();
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    await expect(call({ action: "observe" }, other)).rejects.toMatchObject({ code: "conflict" });
    consent.resolve({ action: "accept", content: { allow: true } });
    await first;
    await expect(call({ action: "release" }, other)).rejects.toMatchObject({ code: "conflict" });
    await expect(call({ action: "observe" }, other)).rejects.toMatchObject({ code: "conflict" });
    expect(ask).toHaveBeenCalledOnce();
    await call({ action: "release" });
    await observe(other);
    await expect(call({ action: "observe" })).rejects.toMatchObject({ code: "conflict" });
    end("job_river");
    await observe();
  });
  it("remembers job access across turns without retaining the lock or reusing frames", async () => {
    const { observe, call, ask, end, service } = setup();
    const content = { allow: true, rememberForJob: true };
    ask.mockResolvedValueOnce({ action: "accept", content });
    const previous = await observe();
    end("job_test");
    await observe(jobToken(user, space, "job_two"));
    end("job_two");
    await expect(call({ action: "click", frame: previous.frame, x: 3, y: 4 })).rejects.toMatchObject({
      code: "conflict",
    });
    await observe();
    expect(ask).toHaveBeenCalledTimes(2);
    await call({ action: "release" });
    await observe();
    expect(ask).toHaveBeenCalledTimes(2);
    end("job_test");
    service.id = "svc_replacement";
    await observe();
    expect(ask).toHaveBeenCalledTimes(3);
  });
  it("asks again after a turn-only approval", async () => {
    const { observe, ask, end } = setup();
    await observe();
    end("job_test");
    await observe();
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it("invalidates a frame on desktop restart and rejects arbitrary commands", async () => {
    const { service, observe, call, launcher } = setup();
    const { frame } = await observe();
    service.startedAt = "later";
    await expect(call({ action: "key", key: "Return", frame })).rejects.toMatchObject({ code: "conflict" });
    await expect(
      call({ action: "launch", app: "files", frame, command: "echo example" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(launcher.processes).toHaveLength(1);
  });
});

it("restricts human control to the session owner, preempts jobs and releases on disconnect", async () => {
  const { end, observe, launcher, call, service } = setup();
  const viewer = { authorize: vi.fn(), buffered: () => 0, frame: vi.fn(), state: vi.fn(), error: vi.fn() };
  expect(() => end.attach(space, "usr_other", viewer)).toThrow();
  const { frame } = await observe();
  const first = end.attach(space, user, viewer);
  const helper = launcher.last;
  const write = vi.spyOn(helper, "write");
  helper.print("ready\n");
  await vi.waitFor(() => expect(viewer.state).toHaveBeenCalled());
  first.input({ action: "text", text: "ignored" });
  first.input({ action: "take" });
  first.input({ action: "down", x: -1, y: 200, button: 1 });
  first.input({ action: "text", text: "accepted" });
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(write.mock.calls[1]?.[0]).toContain("accepted");
  await expect(call({ action: "observe" })).rejects.toMatchObject({ code: "conflict" });
  const second = end.attach(space, user, viewer);
  launcher.last.print("ready\n");
  await vi.waitFor(() => expect(viewer.state).toHaveBeenCalledTimes(3));
  second.input({ action: "take" });
  expect(viewer.state).toHaveBeenLastCalledWith({ control: false, browser: false });
  first.close();
  helper.exit(0);
  second.input({ action: "take" });
  expect(viewer.state).toHaveBeenLastCalledWith({ control: true, browser: false });
  service.health = "unhealthy";
  second.input({ action: "text", text: "denied" });
  expect(viewer.error).toHaveBeenCalledOnce();
  launcher.last.exit(0);
  service.health = "healthy";
  await expect(call({ action: "key", key: "Return", frame })).rejects.toMatchObject({ code: "conflict" });
  await observe();
});

it("allows video playback without taking control and restores JPEG when the encoder exits", async () => {
  const { end, launcher } = setup();
  const viewer = { authorize: vi.fn(), buffered: () => 0, frame: vi.fn(), state: vi.fn(), error: vi.fn() };
  const view = end.attach(space, user, viewer);
  const helper = launcher.last;
  const write = vi.spyOn(helper, "write");
  helper.print("ready\n");
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  helper.print("/9g=\n");
  await vi.waitFor(() => expect(viewer.frame).toHaveBeenCalledOnce());
  view.input({ action: "video", codec: "h264" });
  view.input({ action: "ack", seq: 2 });
  view.input({ action: "text", text: "ignored" });
  expect(launcher.last.argv).toContain("/usr/bin/wf-recorder");
  launcher.last.exit(1);
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(write.mock.calls[1]?.[0]).toContain('"frame"');
  expect(viewer.error).not.toHaveBeenCalled();
  view.close();
  helper.exit(0);
});

it("restricts clipboard replies to the requesting control session and parses mixed frame chunks", async () => {
  const { end, launcher } = setup();
  const viewer = { authorize: vi.fn(), buffered: () => 0, frame: vi.fn(), state: vi.fn(), error: vi.fn() };
  const view = end.attach(space, user, viewer);
  const helper = launcher.last;
  const write = vi.spyOn(helper, "write");
  helper.print("ready\n");
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  const copy = { action: "copy", id: 7, terminalCopy: true };
  view.input(copy);
  view.input({ action: "take" });
  view.input({ action: "paste", id: 8, text: "a".repeat(131073), plain: false });
  view.input(copy);
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  view.input({ action: "release" });
  view.input({ action: "take" });
  view.input(copy);
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(4));
  viewer.state.mockClear();
  helper.print('{"id":1,"status":"copied","text":"ignored"}\n/9g=\n{"id":2,"status":"cop');
  helper.print('ied","text":"selected"}\n');
  await vi.waitFor(() =>
    expect(viewer.state).toHaveBeenCalledExactlyOnceWith({
      clipboard: { id: 7, status: "copied", text: "selected" },
    }),
  );
  expect(viewer.frame).toHaveBeenCalledOnce();
  expect(viewer.error).not.toHaveBeenCalled();
  view.close();
  helper.exit(0);
});
