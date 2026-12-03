import type { PersonRef } from "@turnpanel/api";
import { readSystemNote } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { HostLauncher } from "../harnesses/host-launcher.js";
import type { HarnessCapabilities } from "../harnesses/types.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FAKE_CAPABILITIES, FakeHarness, type FakeSession, settle } from "../testing/fake-harness.js";
import { JobEventStore } from "./event-store.js";
import { HELPER_STATUS_HEADER } from "./helper-reports.js";
import { JobService } from "./job-service.js";

// Helpers report back (jobs.md section 3): a helper started with jobs.start tells its parent's harness what happened,
// without the parent polling.

const sam: PersonRef = { type: "person", id: "usr_sam" };
const msg = (text: string) => ({ text, attachments: [] });
const BATCH_MS = 20;
const wait = (ms = BATCH_MS * 3) => new Promise((r) => setTimeout(r, ms));

/** The harnesses TurnPanel runs, by how they take a message mid-turn. */
const HARNESSES: { id: string; label: string; steering: boolean }[] = [
  { id: "claude-code", label: "Claude Code", steering: true },
  { id: "codex", label: "Codex", steering: true },
  { id: "pi", label: "pi", steering: true },
  { id: "cursor", label: "Cursor", steering: false },
  { id: "gemini", label: "Gemini", steering: false },
  { id: "grok", label: "Grok", steering: false },
];

let db: Database;
const services: JobService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.closeAll();
  await settle();
  db?.close();
});

function setup(opts: { restart?: boolean; batchMs?: number } = {}) {
  db = opts.restart ? db : Database.openMemory("space");
  const hub = new Hub();
  const events = new JobEventStore(db, "spc_alpha", hub);
  const harnesses = new Map(
    HARNESSES.map((h) => {
      const caps: HarnessCapabilities = { ...FAKE_CAPABILITIES, steering: h.steering };
      const adapter = new FakeHarness(h.id, caps);
      adapter.label = h.label;
      return [h.id, adapter] as const;
    }),
  );
  let constructing = true;
  const service = new JobService({
    spaceId: "spc_alpha",
    db,
    events,
    hub,
    settings: {
      defaultHarnessModel: () => ({ harness: "claude-code", model: "sonnet" }),
      permissionMode: () => undefined,
      concurrentLimit: () => 0,
      idleTimeoutMs: () => 600_000,
    },
    // As in a space's context (space-contexts.ts), the adapters can't be built until the service exists.
    adapter: (id) => {
      if (constructing)
        throw new Error("asked for a harness adapter while the job service is still being built");
      return harnesses.get(id);
    },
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
    personName: (id) => (id === sam.id ? "Sam Rivera" : "Someone"),
    helperBatchMs: opts.batchMs ?? BATCH_MS,
    resumeAfterRestart: { endLeftovers: async () => {}, waitMs: 0 },
    stopGraceMs: 50,
  });
  constructing = false;
  services.push(service);
  const read = (jobId: string) => events.read(jobId, 0, 2000).events;
  /** The newest harness process of a job. */
  const session = (jobId: string): FakeSession => {
    const found = [...harnesses.values()]
      .flatMap((h) => h.sessions)
      .filter((s) => s.launch.jobId === jobId)
      .at(-1);
    if (!found) throw new Error(`no session for ${jobId}`);
    return found;
  };
  /** Everything the job's harness processes were given: turns and mid-turn messages. */
  const given = (jobId: string) =>
    [...harnesses.values()]
      .flatMap((h) => h.sessions)
      .filter((s) => s.launch.jobId === jobId)
      .flatMap((s) => [...s.sent.map((x) => x.message.text), ...s.steered.map((m) => m.text)]);
  return { service, read, session, given, harnesses };
}

type Setup = ReturnType<typeof setup>;

/** A parent on `harness` that has finished its first turn, and a helper on Cursor it started. */
async function parentWithHelper(
  t: Setup,
  harness = "claude-code",
  helperOpts: { notifyParent?: "all" | "final" | "none"; wakeParent?: boolean; title?: string } = {},
) {
  const parent = await t.service.start({
    owner: sam.id,
    createdBy: sam,
    harness,
    message: msg("Research the billing rules with a helper"),
  });
  await settle();
  const helper = await startHelper(t, parent.id, helperOpts);
  t.session(parent.id).reply("I started a helper and will wait for it.");
  await settle();
  return { parent, helper };
}

async function startHelper(
  t: Setup,
  parentJobId: string,
  opts: { notifyParent?: "all" | "final" | "none"; wakeParent?: boolean; title?: string } = {},
) {
  const helper = await t.service.start({
    owner: sam.id,
    createdBy: sam,
    harness: "cursor",
    model: "composer-2",
    parentJobId,
    title: opts.title ?? "Research billing rules",
    message: msg("Find the billing rules"),
    ...(opts.notifyParent ? { notifyParent: opts.notifyParent } : {}),
    ...(opts.wakeParent !== undefined ? { wakeParent: opts.wakeParent } : {}),
  });
  await settle();
  return helper;
}

const notices = (t: Setup, jobId: string, code: string) =>
  t.read(jobId).flatMap((e) => (e.kind === "notice" && e.data.code === code ? [e.data] : []));

describe("a helper that finishes", () => {
  it("wakes an idle Claude Code parent with a turn holding the helper's answer, without polling", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    expect(t.service.get(parent.id).status).toBe("idle");
    t.session(helper.id).reply("Invoices are due in 30 days.\nLate fees are 2%.");
    await wait();
    const turns = t.session(parent.id).sent.map((s) => s.message.text);
    expect(turns).toHaveLength(2);
    const woke = turns[1] ?? "";
    expect(readSystemNote(woke)?.agentText.startsWith(HELPER_STATUS_HEADER)).toBe(true);
    expect(woke).toContain(`Helper "Research billing rules" (${helper.id}, Cursor, composer-2) finished.`);
    expect(woke).toContain("Invoices are due in 30 days.");
    expect(woke).toContain("Late fees are 2%.");
    expect(woke).toContain(`jobs_get with jobId ${helper.id}`);
    // The turn is in the parent's transcript, and the report is recorded on it.
    const notice = notices(t, parent.id, "helper_finished")[0];
    expect(notice?.helper).toMatchObject({
      jobId: helper.id,
      event: "completed",
      harness: "Cursor",
      model: "composer-2",
      wake: true,
    });
    expect(notice?.text).toBe(
      `Helper "Research billing rules" (${helper.id}) finished: Invoices are due in 30 days.`,
    );
    expect(t.service.get(parent.id).status).toBe("running");
    // Delivered once: the parent's next turn doesn't repeat it.
    t.session(parent.id).reply("Thanks, noted.");
    await settle();
    await t.service.send(parent.id, msg("Anything else?"), sam);
    await settle();
    expect(t.session(parent.id).sent.at(-1)?.message.text).toBe("Anything else?");
  });

  it("cuts a long answer and says where the rest is", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).reply(`Start ${"x".repeat(20_000)}`);
    await wait();
    const woke = t.session(parent.id).sent[1]?.message.text ?? "";
    expect(woke.length).toBeLessThan(10_000);
    expect(woke).toContain(`The answer was cut there; jobs_get with jobId ${helper.id} has all of it.`);
  });
});

describe("delivery to each harness", () => {
  for (const h of HARNESSES) {
    it(`reaches an idle ${h.label} parent as a new turn`, async () => {
      const t = setup();
      const { parent, helper } = await parentWithHelper(t, h.id);
      t.session(helper.id).reply("Done: 3 rules.");
      await wait();
      expect(t.session(parent.id).sent.at(-1)?.message.text).toContain("Done: 3 rules.");
    });

    it(
      h.steering
        ? `goes into a busy ${h.label} parent's running turn`
        : `waits for a busy ${h.label} parent's turn to end, then wakes it`,
      async () => {
        const t = setup();
        const parent = await t.service.start({
          owner: sam.id,
          createdBy: sam,
          harness: h.id,
          message: msg("Work with a helper"),
        });
        await settle();
        const helper = await startHelper(t, parent.id);
        t.session(helper.id).reply("Found it.");
        await wait();
        const s = t.session(parent.id);
        if (h.steering) {
          expect(s.steered).toHaveLength(1);
          expect(s.steered[0]?.text).toContain("Found it.");
          expect(s.sent).toHaveLength(1);
          s.reply("Done.");
          await wait();
          // Delivered already: the end of the turn wakes nothing.
          expect(s.sent).toHaveLength(1);
        } else {
          expect(s.sent).toHaveLength(1);
          s.reply("Still working.");
          await wait();
          expect(s.sent).toHaveLength(2);
          expect(s.sent[1]?.message.text).toContain("Found it.");
        }
      },
    );
  }
});

describe("what a helper reports", () => {
  it("says a helper needs input, what it asks and who can answer", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).emit({
      kind: "question.asked",
      data: { questionId: "q1", text: "Which region's rules?", allowFreeText: true },
    });
    await wait();
    const woke = t.session(parent.id).sent.at(-1)?.message.text ?? "";
    expect(woke).toContain(`Helper "Research billing rules" (${helper.id}, Cursor, composer-2) needs input`);
    expect(woke).toContain("Which region's rules?");
    expect(woke).toContain("Sam Rivera (its owner) can answer it in TurnPanel.");
    expect(notices(t, parent.id, "helper_needs_input")[0]?.text).toContain("needs input");
  });

  it("says a permission request is waiting", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).emit({
      kind: "approval.requested",
      data: {
        approvalId: "a1",
        title: "Run a command",
        detail: "",
        command: "rm -rf build",
        options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
      },
    });
    await wait();
    expect(t.session(parent.id).sent.at(-1)?.message.text).toContain(
      "It asks for permission: Run a command (rm -rf build).",
    );
  });

  it("says a helper failed, and why", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).emit({
      kind: "turn.ended",
      data: {
        outcome: "failed",
        error: { code: "harness_error", message: "The model refused.", retryable: false },
      },
    });
    await wait();
    const woke = t.session(parent.id).sent.at(-1)?.message.text ?? "";
    expect(woke).toContain("failed: The model refused.");
    expect(notices(t, parent.id, "helper_stopped")[0]?.helper?.event).toBe("failed");
  });

  it("says a helper hit a usage limit, with the reset time", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).emit({
      kind: "error",
      data: {
        code: "rate_limited",
        message: "Usage limit reached",
        retryable: true,
        resetsAt: "2026-11-08T10:00:00.000Z",
      },
    });
    await wait();
    const woke = t.session(parent.id).sent.at(-1)?.message.text ?? "";
    expect(woke).toContain("is paused");
    expect(woke).toContain("Usage resets at 2026-11-08T10:00:00.000Z.");
    expect(notices(t, parent.id, "helper_paused")[0]?.helper).toMatchObject({
      event: "paused",
      resetsAt: "2026-11-08T10:00:00.000Z",
      status: "paused_usage_limit",
    });
  });

  it("says a helper archived mid-work was stopped, once", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    await t.service.archive(helper.id, sam, false);
    await wait();
    const reports = notices(t, parent.id, "helper_stopped");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.text).toContain("stopped: It was archived.");
  });

  it("says nothing when the parent was archived along with it", async () => {
    const t = setup();
    const { parent } = await parentWithHelper(t);
    await t.service.archive(parent.id, sam, false);
    await wait();
    expect(notices(t, parent.id, "helper_stopped")).toEqual([]);
  });
});

describe("batching", () => {
  it("delivers five helpers finishing together as one message", async () => {
    const t = setup();
    const parent = await t.service.start({
      owner: sam.id,
      createdBy: sam,
      message: msg("Fan out five helpers"),
    });
    await settle();
    const helpers = [];
    for (const n of [1, 2, 3, 4, 5]) helpers.push(await startHelper(t, parent.id, { title: `Topic ${n}` }));
    t.session(parent.id).reply("Waiting for five helpers.");
    await settle();
    for (const h of helpers) t.session(h.id).reply(`Answer for ${h.title}`);
    await wait(BATCH_MS * 6);
    const turns = t.session(parent.id).sent.map((s) => s.message.text);
    expect(turns).toHaveLength(2);
    const woke = turns[1] ?? "";
    expect(woke).toContain('5 helpers finished: "Topic 1", "Topic 2", "Topic 3", "Topic 4", "Topic 5".');
    for (const n of [1, 2, 3, 4, 5]) expect(woke).toContain(`Answer for Topic ${n}`);
  });
});

describe("notifyParent and wakeParent", () => {
  it('"none" tells the parent nothing', async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t, "claude-code", { notifyParent: "none" });
    t.session(helper.id).reply("Quiet answer");
    await wait();
    expect(notices(t, parent.id, "helper_finished")).toEqual([]);
    expect(t.session(parent.id).sent).toHaveLength(1);
  });

  it('"all" adds progress, at most once a minute, which never wakes the parent', async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t, "claude-code", { notifyParent: "all" });
    const plan = (done: number) =>
      t.session(helper.id).emit({
        kind: "plan.updated",
        data: {
          entries: [
            { text: "Read invoices", status: done >= 1 ? "done" : "in_progress" },
            { text: "Read refunds", status: done >= 2 ? "done" : done === 1 ? "in_progress" : "pending" },
          ],
        },
      });
    plan(0);
    plan(1);
    await wait();
    const progress = notices(t, parent.id, "helper_progress");
    expect(progress).toHaveLength(1);
    expect(progress[0]?.text).toContain("0 of 2 steps done; now: Read invoices.");
    expect(progress[0]?.helper?.wake).toBe(false);
    expect(t.session(parent.id).sent).toHaveLength(1);
    // The final answer wakes it, and the stale progress isn't repeated beside it.
    t.session(helper.id).reply("All read.");
    await wait();
    const woke = t.session(parent.id).sent.at(-1)?.message.text ?? "";
    expect(woke).toContain("All read.");
    expect(woke).not.toContain("progress:");
  });

  it('"final" (the default) leaves progress out', async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).emit({
      kind: "plan.updated",
      data: { entries: [{ text: "Read invoices", status: "in_progress" }] },
    });
    await wait();
    expect(notices(t, parent.id, "helper_progress")).toEqual([]);
  });

  it("wakeParent false waits for the parent's next turn", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t, "claude-code", { wakeParent: false });
    t.session(helper.id).reply("Answer without waking");
    await wait();
    expect(t.session(parent.id).sent).toHaveLength(1);
    expect(notices(t, parent.id, "helper_finished")[0]?.helper?.wake).toBe(false);
    await t.service.send(parent.id, msg("What did the helper find?"), sam);
    await settle();
    const next = t.session(parent.id).sent.at(-1)?.message.text ?? "";
    expect(next.startsWith('What did the helper find?\n\n<turnpanel-system-note id="')).toBe(true);
    expect(next).toContain("[System: helper status]");
    expect(next).toContain("Answer without waking");
  });

  it("is recorded on the helper's job.created", async () => {
    const t = setup();
    const { helper } = await parentWithHelper(t, "claude-code", { notifyParent: "all", wakeParent: false });
    const created = t.read(helper.id).find((e) => e.kind === "job.created");
    expect(created?.kind === "job.created" && created.data).toMatchObject({
      notifyParent: "all",
      wakeParent: false,
    });
  });
});

describe("reliability", () => {
  it("holds reports while the parent is paused for usage, and gives them when it resumes", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    await t.service.send(parent.id, msg("Keep going"), sam);
    await settle();
    t.session(parent.id).emit({
      kind: "error",
      data: {
        code: "rate_limited",
        message: "Usage limit",
        retryable: true,
        resetsAt: "2026-11-08T10:00:00.000Z",
      },
    });
    await settle();
    expect(t.service.get(parent.id).status).toBe("paused_usage_limit");
    const before = t.given(parent.id).length;
    t.session(helper.id).reply("Answer while paused");
    await wait();
    expect(t.given(parent.id)).toHaveLength(before);
    await t.service.send(parent.id, msg("Continue"), sam);
    await settle();
    expect(t.session(parent.id).sent.at(-1)?.message.text).toContain("Answer while paused");
  });

  it("wakes an idle parent after a restart with a report the stopped server hadn't delivered", async () => {
    const t = setup({ batchMs: 60_000 });
    const { parent, helper } = await parentWithHelper(t);
    t.session(helper.id).reply("Answer before the restart");
    await settle();
    expect(notices(t, parent.id, "helper_finished")).toHaveLength(1);
    expect(t.session(parent.id).sent).toHaveLength(1);
    // The server stops before the batch is delivered: nothing is lost.
    const old = services.splice(0);
    for (const s of old) await s.closeAll();
    const t2 = setup({ restart: true });
    await settle();
    await settle();
    const text = t2.session(parent.id).sent.at(-1)?.message.text ?? "";
    expect(text).toContain("Answer before the restart");
  });

  it("tells the parent a helper was cut off by a restart, once the service is built", async () => {
    // Seen on a TurnPanel Server 2026-11-12: a helper mid-turn at a restart made every start recurse until the stack
    // ran out, as its report asked for the space's harness adapters before the space's job service existed.
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    expect(t.service.get(helper.id).status).toBe("running");
    // The server was killed: the store still shows the helper's turn open (afterEach closes the old service later).
    const t2 = setup({ restart: true });
    await settle();
    const reports = t2
      .read(parent.id)
      .flatMap((e) => (e.kind === "notice" && e.data.helper ? [e.data.helper] : []));
    expect(reports).toContainEqual(
      expect.objectContaining({ jobId: helper.id, event: "stopped", harness: "Cursor" }),
    );
  });

  it("reports a nested helper to its direct parent, which passes its own answer on", async () => {
    const t = setup();
    const { parent, helper } = await parentWithHelper(t);
    const nested = await t.service.start({
      owner: sam.id,
      createdBy: sam,
      harness: "gemini",
      parentJobId: helper.id,
      title: "Check refunds",
      message: msg("Check refunds"),
    });
    await settle();
    t.session(helper.id).reply("Waiting on my own helper.");
    await wait();
    // The helper's own turn ended: its parent hears that first.
    expect(t.session(parent.id).sent.at(-1)?.message.text).toContain("Waiting on my own helper.");
    t.session(parent.id).reply("Ok.");
    await settle();
    t.session(nested.id).reply("Refunds take 5 days.");
    await wait();
    expect(notices(t, helper.id, "helper_finished")[0]?.helper?.jobId).toBe(nested.id);
    expect(notices(t, parent.id, "helper_finished").map((n) => n.helper?.jobId)).not.toContain(nested.id);
    expect(t.session(helper.id).sent.at(-1)?.message.text).toContain("Refunds take 5 days.");
  });
});

it("keeps rejected helper steering pending without counting a harness input", async () => {
  const t = setup();
  const parent = await t.service.start({ owner: sam.id, createdBy: sam, message: msg("Work with a helper") });
  const helper = await startHelper(t, parent.id);
  const parentSession = t.session(parent.id);
  parentSession.steer = async () => {
    throw new Error("Turn already closed");
  };
  t.session(helper.id).reply("Invoices are due in 30 days.");
  await wait();
  expect(
    t.read(parent.id).filter((event) => event.kind === "system.note" && event.data.input === "steer"),
  ).toEqual([]);
  parentSession.reply("Waiting");
  await wait();
  expect(t.given(parent.id).some((text) => text.includes("Invoices are due in 30 days."))).toBe(true);
});
