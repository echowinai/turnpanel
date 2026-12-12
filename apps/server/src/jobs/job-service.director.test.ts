import type { JobEventData, PersonRef } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeHarness, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { JobService } from "./job-service.js";

// What a Director job gets from the job service (director.md sections 6 and 10): its own TurnPanel tool calls allowed
// without asking, everything else left for its person, and system notes that wake it.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });
const OPTIONS = [
  { id: "allow-once", label: "Allow once", kind: "allow_once" as const },
  { id: "reject-once", label: "Reject", kind: "reject_once" as const },
];

let db: Database;
afterEach(() => db?.close());

function setup(director: boolean) {
  db = Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_dir", hub);
  const pi = new FakeHarness("pi");
  const service = new JobService({
    spaceId: "spc_dir",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "pi", model: null }),
      permissionMode: () => undefined,
      concurrentLimit: () => 4,
      idleTimeoutMs: () => 600_000,
    },
    adapter: (id) => (id === "pi" ? pi : undefined),
    launchFor: async (job) => ({
      spaceId: "spc_dir",
      jobId: job.id,
      user: "m-sam",
      workdir: job.workdir,
      permissionMode: job.permissionMode,
      env: {},
      files: [],
      mcp: { url: "http://127.0.0.1:1/mcp?tools=core", token: "tp_job_x" },
      launcher: new HostLauncher(),
      home: "/home/m-sam",
    }),
    isSpaceAdmin: () => false,
    allowsTurnpanelTools: () => director,
    stopGraceMs: 50,
  });
  const resolved = (jobId: string) =>
    events
      .read(jobId, 0, 1000)
      .events.filter((e) => e.kind === "approval.resolved")
      .map((e) => e.data as JobEventData<"approval.resolved">);
  const ask = (approvalId: string, callId: string, name: string, action: "tool" | "command") => {
    pi.last.emit({
      kind: "tool.started",
      data: { callId, name, title: name, category: action === "tool" ? "turnpanel" : "execute", input: {} },
    } as never);
    pi.last.emit({
      kind: "approval.requested",
      data: { approvalId, callId, title: name, detail: "", action, options: OPTIONS },
    });
  };
  return { service, pi, resolved, ask, events };
}

describe("a Director job", () => {
  it("has its TurnPanel tool calls allowed and its commands left for its person", async () => {
    const { service, pi, resolved, ask } = setup(true);
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check my jobs") });
    ask("apr_1", "call_1", "mcp__turnpanel__jobs_list", "tool");
    ask("apr_2", "call_2", "bash", "command");
    await settle();
    expect(pi.last.answers).toEqual([
      { requestId: "apr_1", answer: { kind: "approval", optionId: "allow-once" } },
    ]);
    expect(resolved(job.id).map((r) => r.approvalId)).toEqual(["apr_1"]);
    expect(service.get(job.id).status).toBe("waiting");
  });

  it("is woken by a system note", async () => {
    const { service, pi } = setup(true);
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Hello") });
    pi.last.emit({ kind: "turn.ended", data: { outcome: "completed" } } as never);
    await settle();
    service.deliverNote(job.id, {
      noteId: "msg_note",
      kind: "director.events",
      summary: "A job failed",
      agentText: "Job job_9 failed.",
    });
    await settle();
    expect(pi.last.sent.at(-1)?.message.text).toContain("Job job_9 failed.");
  });
});

describe("another job", () => {
  it("leaves its TurnPanel tool calls for a person", async () => {
    const { service, pi, resolved, ask } = setup(false);
    const job = await service.start({ owner: "usr_sam", createdBy: sam, message: msg("Check my jobs") });
    ask("apr_1", "call_1", "mcp__turnpanel__jobs_list", "tool");
    await settle();
    expect(pi.last.answers).toEqual([]);
    expect(resolved(job.id)).toEqual([]);
  });
});
