import type { JobEventData, PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// TurnPanel's own Always allow and Allow edits (harnesses.md §7, ticket #133): for a harness with no native flag
// (Grok, Antigravity, Cursor's Allow edits), the job service answers the harness's requests itself and records each.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const priya: PersonRef = { type: "person", id: "usr_priya" };
const msg = (text: string) => ({ text, attachments: [] });
const OPTIONS = [
  { id: "allow-once", label: "Allow once", kind: "allow_once" as const },
  { id: "reject-once", label: "Reject", kind: "reject_once" as const },
];

let db: Database;
afterEach(() => db?.close());

function setup(
  opts: { spaceModes?: Record<string, string>; alwaysAllow?: () => boolean; harnesses?: string[] } = {},
) {
  db = Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harnesses = new Map(
    (opts.harnesses ?? ["grok"]).map((id) => {
      const h = new FakeHarness(id);
      if (id === "claude-code") h.defaultPermissionMode = "default";
      return [id, h] as const;
    }),
  );
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "grok", model: null }),
      permissionMode: (h) => opts.spaceModes?.[h],
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
      ...(opts.alwaysAllow ? { alwaysAllow: opts.alwaysAllow } : {}),
    },
    adapter: (id) => harnesses.get(id),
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
    isSpaceAdmin: (id) => id === "usr_admin",
    stopGraceMs: 50,
  });
  const grok = harnesses.get("grok") as FakeHarness;
  const resolved = (jobId: string) =>
    events
      .read(jobId, 0, 1000)
      .events.filter((e) => e.kind === "approval.resolved")
      .map((e) => e.data as JobEventData<"approval.resolved">);
  return { service, grok, harnesses, resolved, hub };
}

const ask = (
  harness: FakeHarness,
  approvalId: string,
  over: Partial<JobEventData<"approval.requested">> = {},
) =>
  harness.last.emit({
    kind: "approval.requested",
    data: {
      approvalId,
      title: "Run a command",
      detail: "",
      action: "command",
      command: "echo note > note.txt",
      options: OPTIONS,
      ...over,
    },
  });

describe("Always allow through TurnPanel", () => {
  it("allows a Grok job's requests itself, records each as auto-allowed, and never waits for a person", async () => {
    const { service, grok, resolved } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Write a note"),
      permissionMode: "always",
    });
    ask(grok, "apr_1");
    await settle();
    expect(grok.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow-once" } },
    ]);
    expect(resolved(job.id)).toEqual([{ approvalId: "apr_1", optionId: "allow-once", by: sam, auto: true }]);
    expect(service.get(job.id).status).toBe("running");
  });

  it("says, as the request is published, that it is answering it, so nobody is notified", async () => {
    const { service, grok, hub } = setup();
    const always = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Write a note"),
      permissionMode: "always",
    });
    const seen: (Promise<boolean> | undefined)[] = [];
    hub.tap((topic, raw) => {
      const e = raw as { kind?: string; jobId?: string; data?: { approvalId?: string } };
      if (topic.startsWith("job:") && e.kind === "approval.requested" && e.jobId && e.data?.approvalId)
        seen.push(service.autoAllowing(e.jobId, e.data.approvalId));
    });
    ask(grok, "apr_1");
    await settle();
    // Caught as the request was published: it settles to allowed, and is forgotten once answered.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(Promise);
    await expect(seen[0]).resolves.toBe(true);
    expect(service.autoAllowing(always.id, "apr_1")).toBeUndefined();

    await service.setPermissionMode(always.id, "ask", sam, { label: "Ask first" });
    ask(grok, "apr_2");
    await settle();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeUndefined();
  });

  it("leaves an Ask first job's requests for a person", async () => {
    const { service, grok, resolved } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Write a note") });
    expect(job.permissionMode).toBe("ask");
    ask(grok, "apr_1");
    await settle();
    expect(grok.last.answers).toEqual([]);
    expect(resolved(job.id)).toEqual([]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("allows what was waiting when the job switches to it, stops asking, and asks again after switching back", async () => {
    const { service, grok, resolved } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Write a note") });
    ask(grok, "apr_1");
    await settle();
    expect(service.get(job.id).status).toBe("waiting");

    await service.setPermissionMode(job.id, "always", sam, { label: "Always allow" });
    await settle();
    // The waiting one is allowed in the name of the person who switched, as a person's answer.
    expect(resolved(job.id)).toEqual([{ approvalId: "apr_1", optionId: "allow-once", by: sam }]);
    expect(service.get(job.id).status).toBe("running");

    ask(grok, "apr_2");
    await settle();
    expect(resolved(job.id).at(-1)).toEqual({
      approvalId: "apr_2",
      optionId: "allow-once",
      by: sam,
      auto: true,
    });

    await service.setPermissionMode(job.id, "ask", sam, { label: "Ask first" });
    ask(grok, "apr_3");
    await settle();
    expect(resolved(job.id).map((r) => r.approvalId)).toEqual(["apr_1", "apr_2"]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("credits an auto-allowed request to whoever last chose the mode", async () => {
    const { service, grok, resolved } = setup();
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Write a note") });
    await service.setPermissionMode(job.id, "always", priya, { label: "Always allow" });
    ask(grok, "apr_1");
    await settle();
    expect(resolved(job.id)).toEqual([
      { approvalId: "apr_1", optionId: "allow-once", by: priya, auto: true },
    ]);
  });

  it("never allows a plan, or a request for someone other than the job's owner", async () => {
    const { service, grok, resolved } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Write a note"),
      permissionMode: "always",
    });
    ask(grok, "apr_plan", { plan: true });
    ask(grok, "apr_other", { forPerson: priya });
    await settle();
    expect(resolved(job.id)).toEqual([]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("allows only edits and writes in Allow edits", async () => {
    const { service, grok, resolved } = setup();
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Write a note"),
      permissionMode: "accept-edits",
    });
    ask(grok, "apr_edit", { action: "edit", path: "/work/note.txt", title: "Edit a file" });
    ask(grok, "apr_write", { action: "write", path: "/work/new.txt", title: "Write a file" });
    ask(grok, "apr_cmd");
    await settle();
    expect(resolved(job.id).map((r) => [r.approvalId, r.auto])).toEqual([
      ["apr_edit", true],
      ["apr_write", true],
    ]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("does nothing for a harness's native mode, which asks nothing in the first place", async () => {
    const { service, harnesses, resolved } = setup({ harnesses: ["grok", "claude-code"] });
    const claude = harnesses.get("claude-code") as FakeHarness;
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      harness: "claude-code",
      message: msg("Write a note"),
      permissionMode: "bypassPermissions",
    });
    ask(claude, "apr_1");
    await settle();
    expect(resolved(job.id)).toEqual([]);
  });
});

describe("turning Always allow off", () => {
  it("refuses a job started in it, and a switch to it", async () => {
    const { service } = setup({ alwaysAllow: () => false });
    await expect(
      service.start({ owner: "usr_sam", createdBy: sam, message: msg("Go"), permissionMode: "always" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Go") });
    await expect(
      service.setPermissionMode(job.id, "always", sam, { label: "Always allow" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Modes that ask are still fine.
    await service.setPermissionMode(job.id, "accept-edits", sam, { label: "Allow edits" });
  });

  it("starts a job in the harness's safest mode when the space's choice is Always allow", async () => {
    const { service } = setup({ alwaysAllow: () => false, spaceModes: { grok: "always" } });
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Go") });
    expect(job.permissionMode).toBe("ask");
  });

  it("stops allowing requests by itself in a job already in it", async () => {
    let allowed = true;
    const { service, grok, resolved } = setup({ alwaysAllow: () => allowed });
    const job = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Write a note"),
      permissionMode: "always",
    });
    allowed = false;
    ask(grok, "apr_1");
    await settle();
    expect(resolved(job.id)).toEqual([]);
    expect(service.get(job.id).status).toBe("waiting");
  });
});

describe("sub-jobs", () => {
  it("inherit the parent's mode, on another harness at the same level", async () => {
    const { service } = setup({ harnesses: ["grok", "claude-code"] });
    const parent = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Plan the work"),
      permissionMode: "always",
    });
    const same = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Help"),
      parentJobId: parent.id,
    });
    expect(same.permissionMode).toBe("always");
    const other = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      harness: "claude-code",
      message: msg("Help"),
      parentJobId: parent.id,
    });
    expect(other.permissionMode).toBe("bypassPermissions");
    // Unless set otherwise.
    const chosen = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Help"),
      parentJobId: parent.id,
      permissionMode: "ask",
    });
    expect(chosen.permissionMode).toBe("ask");
  });

  it("start in the space's mode when Always allow is turned off", async () => {
    let allowed = true;
    const { service } = setup({ alwaysAllow: () => allowed });
    const parent = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Plan the work"),
      permissionMode: "always",
    });
    allowed = false;
    const child = await service.start({
      owner: "usr_sam",
      createdBy: sam,
      message: msg("Help"),
      parentJobId: parent.id,
    });
    expect(child.permissionMode).toBe("ask");
  });
});
