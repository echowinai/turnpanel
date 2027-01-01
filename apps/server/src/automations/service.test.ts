import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MISSED_GRACE_MS } from "./service.js";
import { isStartupFailure } from "./startup.js";
import { type Harness, MEMBERS, PROGRAM_EVERY_15M, programAt, setup } from "./test-kit.js";

let h: Harness;
afterEach(async () => {
  vi.useRealTimers();
  if (!h) return;
  // Let anything still going finish before the database goes away.
  for (let i = 0; i < 3; i++) {
    for (const p of h.launcher.processes) p.exit(0);
    await new Promise((r) => setTimeout(r, 10));
  }
  await h.svc.stop();
  h.close();
});

/** Lets a run reach the launcher: starting a process takes a few promise hops. */
const flush = () => new Promise((r) => setImmediate(r));

async function finishProgram(code: number, output = ""): Promise<void> {
  await flush();
  if (output) h.launcher.last.print(output);
  h.launcher.last.exit(code);
  await h.svc.idle();
}

function only() {
  const [a] = h.svc.list();
  if (!a) throw new Error("no automation registered");
  return a;
}

describe("the definitions folder", () => {
  it("registers valid files, shows invalid ones with their error, and forgets deleted ones", () => {
    h = setup();
    h.write("sync.toml", PROGRAM_EVERY_15M);
    h.write(
      "broken.toml",
      `name = "x"\n[trigger]\nschedule = "every day"\n[action]\ntype = "program"\nprogram = "p"`,
    );
    h.write("notes.txt", "not an automation");
    h.svc.sync();
    const items = h.svc.list();
    expect(items.map((i) => i.file)).toEqual(["broken.toml", "sync.toml"]);
    const sync = items.find((i) => i.file === "sync.toml");
    expect(sync).toMatchObject({
      status: "active",
      triggerSummary: "Every 15 minutes",
      actionType: "program",
    });
    expect(sync?.nextRunAt).toBe("2026-06-01T12:15:00.000Z");
    expect(items.find((i) => i.file === "broken.toml")).toMatchObject({ status: "invalid", nextRunAt: null });
    expect(items.find((i) => i.file === "broken.toml")?.statusReason).toMatch(/five fields/);
    expect(h.audit.actions().filter((a) => a === "automation.created")).toHaveLength(2);

    h.write("broken.toml", `name = "fixed"\n[action]\ntype = "program"\nprogram = "p"`);
    h.svc.sync();
    expect(h.svc.list().find((i) => i.file === "broken.toml")).toMatchObject({
      status: "active",
      name: "fixed",
    });

    h.remove("sync.toml");
    h.svc.sync();
    expect(h.svc.list().map((i) => i.file)).toEqual(["broken.toml"]);
  });

  it("keeps an automation's id when its file changes", () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    const id = only().id;
    h.write("a.toml", PROGRAM_EVERY_15M.replace("Sync notes", "Sync notes again"));
    h.svc.sync();
    expect(only()).toMatchObject({ id, name: "Sync notes again" });
    expect(h.audit.actions()).toContain("automation.changed");
  });

  it("an invalid file never runs", async () => {
    h = setup();
    h.write("broken.toml", "name = ");
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    expect(r.status).toBe("skipped");
    expect(h.launcher.processes).toHaveLength(0);
  });

  it("watches the folder and picks up a change after a pause", async () => {
    h = setup();
    h.svc.start();
    // The OS watcher needs a moment to be listening before it sees a change.
    await new Promise((r) => setTimeout(r, 150));
    h.write("late.toml", PROGRAM_EVERY_15M);
    await vi.waitFor(() => expect(h.svc.list()).toHaveLength(1), { timeout: 3000 });
    await h.svc.stop();
  });

  it("writes and edits files through create, update, enable and delete", () => {
    h = setup();
    const { view } = h.svc.create("weekly", {
      name: "Weekly",
      trigger: { schedule: "0 8 * * MON", timezone: "America/Chicago" },
      action: { type: "program", program: "sync-notes" },
    });
    expect(existsSync(join(h.dir, "folder", "automations", "weekly.toml"))).toBe(true);
    expect(view).toMatchObject({ status: "active", triggerSummary: "Every Monday at 8:00, America/Chicago" });
    expect(() => h.svc.create("weekly", { name: "x", action: { type: "program", program: "p" } })).toThrow(
      /already/,
    );
    expect(() =>
      h.svc.create("bad", {
        name: "x",
        trigger: { schedule: "nope" },
        action: { type: "program", program: "p" },
      }),
    ).toThrow(ApiError);

    const updated = h.svc.update(view.id, { run: { overlap: "queue" }, description: "Every week" });
    expect(updated.definition).toMatchObject({
      description: "Every week",
      run: { overlap: "queue", missed: "run_once" },
    });
    expect(() => h.svc.update(view.id, { trigger: { webhook: true, every: "1h" } })).toThrow(
      /one trigger kind/,
    );

    expect(h.svc.setEnabled(view.id, false)).toMatchObject({ status: "disabled", nextRunAt: null });
    expect(h.svc.setEnabled(view.id, true).nextRunAt).not.toBeNull();
    expect(h.audit.actions()).toEqual(expect.arrayContaining(["automation.disabled", "automation.enabled"]));

    h.svc.delete(view.id);
    expect(h.svc.list()).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("what the sandbox can change", () => {
  it("writes automation files that everyone in the sandbox can change", () => {
    h = setup();
    const { view } = h.svc.create("weekly", {
      name: "Weekly",
      trigger: { schedule: "0 8 * * MON", timezone: "America/Chicago" },
      action: { type: "program", program: "sync-notes" },
    });
    const modeOf = (path: string) => statSync(path).mode & 0o777;
    const file = join(h.dir, "folder", "automations", "weekly.toml");
    expect(modeOf(file)).toBe(0o666);
    h.svc.update(view.id, { description: "Every week" });
    expect(modeOf(file)).toBe(0o666);
  });
});

describe("who a run acts as", () => {
  const member = (extra = "") =>
    `name = "Sam's sync"\ndescription = "d"\n[trigger]\nevery = "15m"\n[action]\ntype = "program"\nprogram = "sync-notes"\n[run]\nas = "sam"\n${extra}`;

  it("runs as the space by default: space-runner, a run token with no person", async () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await flush();
    const p = h.launcher.last;
    expect(p.user).toBe("space-runner");
    expect(p.argv).toEqual(["/space/bin/sync-notes", "--since", "7d"]);
    const token = h.tokens.verify(p.env.TURNPANEL_TOKEN ?? "");
    expect(token).toMatchObject({ kind: "run", claims: { spaceId: "spc_alpha" } });
    expect(token?.claims).not.toHaveProperty("personId");
    p.exit(0);
    await h.svc.idle();
  });

  it("holds a member-run automation until that member consents", async () => {
    h = setup();
    h.write("m.toml", member());
    h.svc.sync();
    const id = only().id;
    expect(only()).toMatchObject({ status: "needs_consent", consented: false });
    expect(only().statusReason).toMatch(/Sam Rivera/);

    const r = await h.svc.requestRun(id, { trigger: "manual" });
    expect(r.status).toBe("skipped");
    expect(h.launcher.processes).toHaveLength(0);
    expect(h.notices.at(-1)).toMatchObject({ to: [MEMBERS.admin], automationId: id });

    expect(() => h.svc.consent(id, MEMBERS.priya, true)).toThrow(/Only the member/);
    expect(h.svc.consent(id, MEMBERS.sam, true)).toMatchObject({ status: "active", consented: true });

    await h.svc.requestRun(id, { trigger: "manual" });
    await flush();
    expect(h.launcher.last.user).toBe("m-sam");
    expect(h.tokens.verify(h.launcher.last.env.TURNPANEL_TOKEN ?? "")).toMatchObject({
      kind: "run",
      claims: { personId: MEMBERS.sam },
    });
    h.launcher.last.exit(0);
    await h.svc.idle();
  });

  it("rejects an approval for an earlier schedule while consent is pending", () => {
    h = setup();
    h.write("m.toml", member());
    h.svc.sync();
    const before = only();
    expect(before.consentRevision).toBeTruthy();
    h.write("m.toml", member().replace('every = "15m"', 'every = "5m"'));
    h.svc.sync();
    expect(() => h.svc.consent(before.id, MEMBERS.sam, true, before.consentRevision)).toThrow(/changed/);
    expect(only().consented).toBe(false);
  });

  it("ends consent when the action, the schedule or the person changes, not for other edits", () => {
    h = setup();
    h.write("m.toml", member());
    h.svc.sync();
    const id = only().id;
    h.svc.consent(id, MEMBERS.sam, true);

    h.write("m.toml", member().replace('description = "d"', 'description = "other words"'));
    h.svc.sync();
    expect(only()).toMatchObject({ status: "active", consented: true });

    h.write("m.toml", member().replace('program = "sync-notes"', 'program = "something-else"'));
    h.svc.sync();
    expect(only()).toMatchObject({ status: "needs_consent", consented: false });
    expect(h.notices.at(-1)).toMatchObject({ to: [MEMBERS.sam], kind: "automation.consent" });

    h.svc.consent(id, MEMBERS.sam, true);
    h.write("m.toml", member().replace('every = "15m"', 'every = "5m"'));
    h.svc.sync();
    expect(only().status).toBe("needs_consent");

    h.svc.consent(id, MEMBERS.sam, true);
    h.write("m.toml", member().replace('as = "sam"', 'as = "priya"'));
    h.svc.sync();
    expect(only().status).toBe("needs_consent");
    expect(() => h.svc.consent(id, MEMBERS.sam, true)).toThrow(/Only the member/);
  });

  it("consent through update() is reset too, and a person can withdraw", () => {
    h = setup();
    h.write("m.toml", member());
    h.svc.sync();
    const id = only().id;
    h.svc.consent(id, MEMBERS.sam, true);
    h.svc.update(id, { description: "new" });
    expect(only().consented).toBe(true);
    h.svc.update(id, { action: { type: "program", program: "other" } });
    expect(only().consented).toBe(false);
    h.svc.consent(id, MEMBERS.sam, true);
    h.svc.consent(id, MEMBERS.sam, false);
    expect(only()).toMatchObject({ status: "needs_consent", consented: false });
    expect(h.notices.at(-1)?.title).toMatch(/paused/);
  });

  it("pauses and tells the admins when the member leaves; space-run ones never pause for a person", async () => {
    h = setup();
    h.write("m.toml", member());
    h.write("s.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    const m = h.svc.list().find((a) => a.file === "m.toml");
    h.svc.consent(m?.id as string, MEMBERS.sam, true);
    h.members.inSpace.delete(MEMBERS.sam);
    expect(h.svc.list().find((a) => a.file === "m.toml")).toMatchObject({ status: "paused" });
    expect(h.svc.list().find((a) => a.file === "m.toml")?.statusReason).toMatch(/no longer in this space/);
    expect(h.svc.list().find((a) => a.file === "s.toml")?.status).toBe("active");

    h.clock.advance(20 * 60_000);
    h.svc.tick();
    h.clock.advance(20 * 60_000);
    h.svc.tick();
    await flush();
    // The space-run one ran; the member-run one didn't, and the admins heard once.
    expect(h.launcher.processes.every((p) => p.user === "space-runner")).toBe(true);
    expect(h.notices.filter((n) => n.automationId === m?.id)).toHaveLength(1);
    for (const p of h.launcher.processes) p.exit(0);
    await h.svc.idle();
  });
});

describe("the scheduler", () => {
  it("runs what is due, then moves on to the next time", async () => {
    h = setup();
    h.write("a.toml", programAt("0 8 * * MON"));
    h.svc.sync();
    // 2026-03-08 is the day the clocks go forward in Chicago. Monday 8:00 CDT is 13:00Z.
    expect(only().nextRunAt).toBe("2026-06-01T13:00:00.000Z");
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(0);

    h.clock.set("2026-06-01T13:00:30Z");
    h.svc.tick();
    await flush();
    expect(h.launcher.processes).toHaveLength(1);
    expect(h.launcher.last.env).toMatchObject({
      TURNPANEL_TRIGGER: "schedule",
      TURNPANEL_SCHEDULED_FOR: "2026-06-01T13:00:00.000Z",
      TURNPANEL_URL: "http://turnpanel.internal",
    });
    expect(only().nextRunAt).toBe("2026-06-08T13:00:00.000Z");
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(1);
    await finishProgram(0);
  });

  it("computes the next run across a daylight-saving change", () => {
    h = setup({ start: "2026-03-07T20:00:00Z" });
    h.write("a.toml", programAt("0 8 * * *"));
    h.svc.sync();
    // 8:00 CST (UTC-6) on the 8th would be 14:00Z, but the clocks have gone forward by then: 8:00 CDT is 13:00Z.
    expect(only().nextRunAt).toBe("2026-03-08T13:00:00.000Z");
  });

  describe("catching up after downtime", () => {
    const missedFor = (policy: string) => `${programAt("0 * * * *", `[run]\nmissed = "${policy}"`)}`;

    it("run_once runs one time however many were missed", async () => {
      h = setup();
      h.write("a.toml", missedFor("run_once"));
      h.svc.sync();
      const before = only().nextRunAt;
      // The node was off for three and a half hours: three hourly times were missed.
      h.clock.advance(3.5 * 3600_000);
      h.svc.start();
      await flush();
      expect(h.launcher.processes).toHaveLength(1);
      expect(h.launcher.last.env.TURNPANEL_SCHEDULED_FOR).toBe(before);
      expect(only().nextRunAt).toBe("2026-06-01T16:00:00.000Z");
      h.launcher.last.exit(0);
      await h.svc.stop();
    });

    it("skip waits for the next scheduled time and says so in the history", async () => {
      h = setup();
      h.write("a.toml", missedFor("skip"));
      h.svc.sync();
      h.clock.advance(3.5 * 3600_000);
      h.svc.start();
      await flush();
      expect(h.launcher.processes).toHaveLength(0);
      const [run] = h.svc.runs({ includeOutput: false, limit: 5 }).items;
      expect(run).toMatchObject({ status: "skipped", trigger: "schedule" });
      expect(run?.reason).toMatch(/skips missed runs/);
      expect(only().nextRunAt).toBe("2026-06-01T16:00:00.000Z");
      await h.svc.stop();
    });

    it("while paused (a moving or moved organization) nothing runs and no run, not even a skipped one, is written", async () => {
      h = setup();
      h.write("a.toml", missedFor("skip"));
      h.svc.sync();
      h.paused.value = true;
      h.clock.advance(3.5 * 3600_000);
      h.svc.start();
      h.svc.tick();
      await flush();
      expect(h.launcher.processes).toHaveLength(0);
      expect(h.svc.runs({ includeOutput: false, limit: 5 }).items).toHaveLength(0);
      await h.svc.stop();
    });

    it("a run that is only a little late isn't missed", async () => {
      h = setup();
      h.write("a.toml", missedFor("skip"));
      h.svc.sync();
      h.clock.advance(60 * 60_000 + MISSED_GRACE_MS - 1000);
      h.svc.tick();
      await flush();
      expect(h.launcher.processes).toHaveLength(1);
      h.launcher.last.exit(0);
      await h.svc.idle();
    });

    it("a schedule edited while the node was down starts fresh; one that only got a new name still catches up", async () => {
      h = setup();
      h.write("a.toml", missedFor("run_once"));
      h.svc.sync();
      h.clock.advance(5 * 3600_000);
      h.write("a.toml", missedFor("run_once").replace("0 * * * *", "30 * * * *"));
      h.svc.start();
      await flush();
      expect(h.launcher.processes).toHaveLength(0);
      expect(only().nextRunAt).toBe("2026-06-01T17:30:00.000Z");
      await h.svc.stop();

      h.clock.advance(2 * 3600_000);
      h.write(
        "a.toml",
        missedFor("run_once").replace("0 * * * *", "30 * * * *").replace("Nightly", "Renamed"),
      );
      h.svc.start();
      await flush();
      expect(only().name).toBe("Renamed");
      expect(h.launcher.processes).toHaveLength(1);
    });

    it("ends runs a previous process left going", () => {
      h = setup();
      h.write("a.toml", PROGRAM_EVERY_15M);
      h.svc.sync();
      h.svc.store.insertRun({
        id: "run_stale",
        automationId: only().id,
        startedAt: h.clock.now().toISOString(),
        status: "running",
        trigger: "schedule",
        scheduledFor: null,
        reason: null,
        attempt: 1,
      });
      h.svc.start();
      expect(h.svc.store.run("run_stale")).toMatchObject({ status: "interrupted" });
    });
  });

  describe("overlap", () => {
    const withOverlap = (o: string) => programAt("*/5 * * * *", `[run]\noverlap = "${o}"`);

    it("skip drops a run while the last is still going", async () => {
      h = setup();
      h.write("a.toml", withOverlap("skip"));
      h.svc.sync();
      const id = only().id;
      await h.svc.requestRun(id, { trigger: "manual" });
      const second = await h.svc.requestRun(id, { trigger: "manual" });
      expect(second).toMatchObject({ status: "skipped" });
      expect(second.reason).toMatch(/still going/);
      await flush();
      expect(h.launcher.processes).toHaveLength(1);
      h.launcher.last.exit(0);
      await h.svc.idle();
    });

    it("queue keeps one waiting run and starts it when the first ends", async () => {
      h = setup();
      h.write("a.toml", withOverlap("queue"));
      h.svc.sync();
      const id = only().id;
      await h.svc.requestRun(id, { trigger: "manual" });
      const second = await h.svc.requestRun(id, { trigger: "manual" });
      const third = await h.svc.requestRun(id, { trigger: "manual" });
      expect(second.status).toBe("queued");
      expect(third.status).toBe("skipped");
      await flush();
      expect(h.launcher.processes).toHaveLength(1);
      h.launcher.processes[0]?.exit(0);
      await vi.waitFor(() => expect(h.launcher.processes).toHaveLength(2));
      expect(h.svc.store.run(second.runId)?.status).toBe("running");
      h.launcher.last.exit(0);
      await h.svc.idle();
    });

    it("parallel starts them side by side, up to the space's limit", async () => {
      h = setup({ maxConcurrent: 2 });
      h.write("a.toml", withOverlap("parallel"));
      h.svc.sync();
      const id = only().id;
      const a = await h.svc.requestRun(id, { trigger: "manual" });
      const b = await h.svc.requestRun(id, { trigger: "manual" });
      const c = await h.svc.requestRun(id, { trigger: "manual" });
      expect([a.status, b.status, c.status]).toEqual(["running", "running", "queued"]);
      await flush();
      expect(h.launcher.processes).toHaveLength(2);
      h.launcher.processes[0]?.exit(0);
      await vi.waitFor(() => expect(h.launcher.processes).toHaveLength(3));
      for (const p of h.launcher.processes) p.exit(0);
      await h.svc.idle();
    });
  });
});

describe("program runs", () => {
  it("records the run, captures output to a blob, and audits start and finish", async () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    const id = only().id;
    const started = await h.svc.requestRun(id, {
      trigger: "manual",
      actor: { type: "person", id: MEMBERS.sam, via: "session" },
    });
    expect(started.status).toBe("running");
    await flush();
    h.launcher.last.print("synced 12 notes\n");
    h.launcher.last.print("a warning\n", "stderr");
    h.clock.advance(5000);
    h.launcher.last.exit(0);
    await h.svc.idle();

    const run = h.svc.store.run(started.runId);
    expect(run).toMatchObject({ status: "succeeded", exit_code: 0, trigger: "manual", attempt: 1 });
    expect(run?.ended_at).toBe("2026-06-01T12:00:05.000Z");
    expect(run?.output_blob_id).toMatch(/^blb_/);
    const text = readFileSync(join(h.dir, "blobs", run?.output_blob_id as string), "utf8");
    expect(text).toContain("synced 12 notes");
    expect(text).toContain("a warning");
    expect(only()).toMatchObject({ lastRunStatus: "succeeded", lastRunAt: "2026-06-01T12:00:05.000Z" });

    const [view] = h.svc.runs({ id, includeOutput: true, limit: 10 }).items;
    expect(view?.outputTail).toContain("synced 12 notes");

    const start = h.audit.events.find((e) => e.action === "automation.run_started");
    const end = h.audit.events.find((e) => e.action === "automation.run_finished");
    expect(start).toMatchObject({
      actor: { type: "person", id: MEMBERS.sam },
      target: { type: "automation", id, space: "spc_alpha" },
      context: { run: started.runId, automation: id },
      details: { trigger: "manual", action: "program", runAs: "space" },
    });
    expect(end).toMatchObject({ outcome: "success", details: { status: "succeeded", exitCode: 0 } });
  });

  it("gets the same secrets a job would, released with its process, and keeps their values out of its output", async () => {
    const asked: { runId: string; ownerId: string; user: string }[] = [];
    h = setup({
      prepare: async (o) => {
        asked.push(o);
        return {
          env: { MONARCH_COOKIE: "session=fictional-cookie-0042", SSL_CERT_FILE: "/etc/turnpanel/ca.pem" },
          redact: [{ name: "MONARCH_COOKIE", value: "session=fictional-cookie-0042" }],
        };
      },
    });
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    const started = await h.svc.requestRun(only().id, { trigger: "manual" });
    await flush();
    const proc = h.launcher.last;
    expect(asked).toEqual([{ runId: started.runId, ownerId: "space", user: "space-runner" }]);
    expect(proc.env).toMatchObject({
      MONARCH_COOKIE: "session=fictional-cookie-0042",
      SSL_CERT_FILE: "/etc/turnpanel/ca.pem",
      TURNPANEL_URL: "http://turnpanel.internal",
    });
    expect(proc.jobId).toBe(started.runId);
    // Split across two writes, the value is still caught.
    proc.print("cookie is session=fictional-");
    proc.print("cookie-0042, synced\n");
    proc.exit(0);
    await h.svc.idle();
    const run = h.svc.store.run(started.runId);
    const text = readFileSync(join(h.dir, "blobs", run?.output_blob_id as string), "utf8");
    expect(text).not.toContain("fictional-cookie-0042");
    expect(text).toContain("synced");
  });

  it("marks a failing program failed, with a hint when it can't be found, and tells the admins", async () => {
    h = setup();
    h.write("a.toml", `${PROGRAM_EVERY_15M}\n[notify]\non = ["failure"]`);
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await finishProgram(127);
    const run = h.svc.store.run(r.runId);
    expect(run?.status).toBe("failed");
    expect(run?.reason).toMatch(/exists and is executable/);
    expect(h.notices.at(-1)).toMatchObject({ kind: "automation.failed", to: [MEMBERS.admin] });
    expect(h.audit.events.at(-1)).toMatchObject({ action: "automation.run_finished", outcome: "failure" });
  });

  it("says so when the program isn't in bin, without starting anything", async () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M.replace("sync-notes", "not-written-yet"));
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "failed" });
    expect(h.svc.store.run(r.runId)?.reason).toMatch(/no program called not-written-yet in \/space\/bin/);
    expect(h.launcher.processes).toHaveLength(0);
  });

  it("fails cleanly when the process can't be started", async () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    h.launcher.failWith = new Error("the space's VM is restarting");
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "failed" });
    expect(h.svc.store.run(r.runId)?.reason).toMatch(/VM is restarting/);
  });

  it("stops a program that runs past its timeout: SIGTERM, then SIGKILL", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h = setup();
    h.write("a.toml", programAt("0 3 * * *", `[run]\ntimeout_minutes = 1`));
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    const p = h.launcher.last;
    p.obeysTerm = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(60);
    expect(p.signals).toEqual(["SIGTERM", "SIGKILL"]);
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "timed_out" });
  });

  it("retries a failed program with backoff, as new attempts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h = setup();
    h.write("a.toml", programAt("0 3 * * *", `[run]\nretries = 1\n[notify]\non = ["failure"]`));
    h.svc.sync();
    const id = only().id;
    await h.svc.requestRun(id, { trigger: "manual" });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    h.launcher.last.exit(1);
    await h.svc.idle();
    expect(h.notices).toHaveLength(0);
    h.clock.advance(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    expect(h.launcher.processes).toHaveLength(2);
    h.launcher.last.exit(1);
    await h.svc.idle();
    const runs = h.svc.runs({ id, includeOutput: false, limit: 10 }).items;
    expect(runs.map((r) => [r.attempt, r.status])).toEqual([
      [2, "failed"],
      [1, "failed"],
    ]);
    // Only after the last attempt do the admins hear about it.
    expect(h.notices).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.launcher.processes).toHaveLength(2);
  });

  it("hands a webhook payload over as a file, never in the environment, and removes it afterwards", async () => {
    h = setup();
    h.write(
      "hook.toml",
      `name = "Hook"\n[trigger]\nwebhook = true\n[action]\ntype = "program"\nprogram = "handle"`,
    );
    h.svc.sync();
    const body = new TextEncoder().encode('{"customer":"example.org"}');
    const r = await h.svc.requestRun(only().id, {
      trigger: "webhook",
      payload: { bytes: body, contentType: "application/json" },
    });
    await flush();
    const env = h.launcher.last.env;
    expect(env.TURNPANEL_TRIGGER).toBe("webhook");
    expect(env.TURNPANEL_PAYLOAD).toBe(`/space/.runs/${r.runId}/payload`);
    expect(env.TURNPANEL_PAYLOAD_TYPE).toBe("application/json");
    expect(Object.values(env).join(" ")).not.toContain("example.org");
    const hostPath = join(h.dir, "folder", ".runs", r.runId, "payload");
    expect(readFileSync(hostPath, "utf8")).toBe('{"customer":"example.org"}');
    h.launcher.last.exit(0);
    await h.svc.idle();
    expect(existsSync(hostPath)).toBe(false);
  });

  it("only runs what is enabled, except when asked to run now", async () => {
    h = setup();
    h.write("a.toml", `${PROGRAM_EVERY_15M}\n`.replace("name =", "enabled = false\nname ="));
    h.svc.sync();
    expect(only()).toMatchObject({ status: "disabled", nextRunAt: null });
    h.clock.advance(3600_000);
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(0);
    await h.svc.requestRun(only().id, { trigger: "manual" });
    await flush();
    expect(h.launcher.processes).toHaveLength(1);
    h.launcher.last.exit(0);
    await h.svc.idle();
  });

  it("pauses everything while the space is paused", async () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    h.paused.value = true;
    expect(only().status).toBe("paused");
    h.clock.advance(3600_000);
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(0);
    h.paused.value = false;
    h.svc.tick();
    await flush();
    expect(h.launcher.processes).toHaveLength(1);
    h.launcher.last.exit(0);
    await h.svc.idle();
  });
});

describe("space events", () => {
  const onEvent = (on: string, extra = "") =>
    `name = "On event"\n[trigger]\non = ["${on}"]\n${extra}\n[action]\ntype = "program"\nprogram = "react"`;

  it("starts a run when a matching event happens, with the event as the payload file", async () => {
    h = setup();
    h.write("a.toml", onEvent("file.created", 'path = "inbox/"'));
    h.svc.sync();
    h.svc.emit({ type: "file.created", path: "elsewhere/x.csv" });
    await flush();
    expect(h.launcher.processes).toHaveLength(0);
    h.svc.emit({ type: "file.created", path: "inbox/x.csv" });
    await flush();
    expect(h.launcher.processes).toHaveLength(1);
    expect(h.launcher.last.env.TURNPANEL_TRIGGER).toBe("event");
    const payload = readFileSync(
      join(
        h.dir,
        "folder",
        ".runs",
        h.svc.runs({ includeOutput: false, limit: 1 }).items[0]?.id as string,
        "payload",
      ),
      "utf8",
    );
    expect(JSON.parse(payload)).toMatchObject({ event: "file.created", path: "inbox/x.csv" });
    h.launcher.last.exit(0);
    await h.svc.idle();
  });

  it("tells its observer of every event, and survives one that throws", async () => {
    const heard: unknown[] = [];
    h = setup({
      observeEvent: (event) => {
        heard.push(event);
        throw new Error("broken");
      },
    });
    h.write("a.toml", onEvent("file.created", 'path = "inbox/"'));
    h.svc.sync();
    h.svc.emit({ type: "file.created", path: "elsewhere/x.csv" });
    h.svc.emit({ type: "file.created", path: "inbox/x.csv" });
    await flush();
    expect(heard).toHaveLength(2);
    expect(h.launcher.processes).toHaveLength(1);
    h.launcher.last.exit(0);
    await h.svc.idle();
  });

  it("matches app events by name and app", async () => {
    h = setup();
    h.write("a.toml", onEvent("app.event:crm-synced", 'app = "app_crm"'));
    h.svc.sync();
    h.svc.emit({ type: "app.event", name: "other", app: "app_crm" });
    h.svc.emit({ type: "app.event", name: "crm-synced", app: "app_other" });
    await flush();
    expect(h.launcher.processes).toHaveLength(0);
    h.svc.emit({ type: "app.event", name: "crm-synced", app: "app_crm" });
    await flush();
    expect(h.launcher.processes).toHaveLength(1);
    h.launcher.last.exit(0);
    await h.svc.idle();
  });
});

describe("quiet failures and startup grace", () => {
  it("keeps omitted notification policies quiet and lets updates opt in and out", async () => {
    h = setup();
    h.write("a.toml", PROGRAM_EVERY_15M);
    h.svc.sync();
    const id = only().id;
    expect(only().definition?.notify.on).toEqual([]);
    await h.svc.requestRun(id, { trigger: "manual" });
    await finishProgram(1);
    expect(only().lastRunStatus).toBe("failed");
    expect(h.svc.runs({ id, includeOutput: false, limit: 10 }).items[0]?.status).toBe("failed");
    expect(h.notices).toEqual([]);
    h.svc.update(id, { notify: { on: ["failure"] } });
    await h.svc.requestRun(id, { trigger: "manual" });
    await finishProgram(1);
    expect(h.notices).toHaveLength(1);
    h.svc.update(id, { notify: { on: [] } });
    await h.svc.requestRun(id, { trigger: "manual" });
    await finishProgram(1);
    expect(h.notices).toHaveLength(1);
  });

  it("delays a due schedule through the minimum grace and later readiness, even with missed=skip", async () => {
    const boot = { startedAt: Date.parse("2026-06-01T12:00:00Z"), ready: false };
    h = setup({ startup: () => boot });
    h.write("a.toml", `${PROGRAM_EVERY_15M}\n[run]\nmissed = "skip"`);
    h.svc.sync();
    h.svc.store.setNextRun(only().id, h.clock.now().toISOString());
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(0);
    expect(h.svc.runs({ includeOutput: false, limit: 10 }).items[0]).toMatchObject({
      status: "queued",
      reason: "Delayed: space was starting",
    });
    boot.ready = true;
    h.clock.advance(60_000);
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(0);
    boot.ready = false;
    h.clock.advance(120_000);
    h.svc.tick();
    expect(h.launcher.processes).toHaveLength(0);
    boot.ready = true;
    h.svc.tick();
    await finishProgram(0);
    expect(h.svc.runs({ includeOutput: false, limit: 10 }).items).toMatchObject([
      { status: "succeeded", reason: "Delayed: space was starting" },
    ]);
    expect(h.notices).toEqual([]);
  });

  it("retries a pre-execution startup failure once without recording a failure", async () => {
    const boot = { startedAt: Date.parse("2026-06-01T12:00:00Z"), ready: true };
    h = setup({ startup: () => boot, startupGraceSeconds: () => 0 });
    h.write("a.toml", `${PROGRAM_EVERY_15M}\n[notify]\non = ["failure"]`);
    h.svc.sync();
    h.launcher.failWith = new Error("connect ECONNREFUSED guest agent");
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    boot.ready = false;
    await h.svc.idle();
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "queued" });
    expect(h.notices).toEqual([]);
    h.clock.advance(120_000);
    boot.ready = true;
    h.svc.tick();
    await finishProgram(0);
    expect(h.svc.store.run(r.runId)).toMatchObject({ status: "succeeded", reason: "Retried after startup" });
    expect(h.svc.runs({ includeOutput: false, limit: 10 }).items).toHaveLength(1);
    expect(h.notices).toEqual([]);
  });

  it("records script failures after readiness normally and caps waiting at ten minutes", async () => {
    const boot = { startedAt: Date.parse("2026-06-01T12:00:00Z"), ready: false };
    h = setup({ startup: () => boot });
    h.write("a.toml", `${PROGRAM_EVERY_15M}\n[notify]\non = ["failure"]`);
    h.svc.sync();
    const r = await h.svc.requestRun(only().id, { trigger: "manual" });
    h.clock.advance(600_000);
    h.svc.tick();
    await finishProgram(1, "ECONNREFUSED is script output");
    expect(h.svc.store.run(r.runId)?.status).toBe("failed");
    expect(h.notices).toHaveLength(1);
  });

  it.each([
    ["connect ECONNREFUSED", true],
    ["The guest agent is offline", true],
    ["users.ensure is required", true],
    ["The harness is not ready", true],
    ["SyntaxError in script", false],
    ["No model loaded", false],
    ["Program exited with code 1", false],
  ])("classifies %s conservatively", (reason, expected) => {
    expect(isStartupFailure(reason)).toBe(expected);
  });
});

it("records a second startup error instead of retrying forever", async () => {
  const boot = { startedAt: Date.parse("2026-06-01T12:00:00Z"), ready: true };
  h = setup({ startup: () => boot, startupGraceSeconds: () => 0 });
  h.write("a.toml", `${PROGRAM_EVERY_15M}\n[notify]\non = ["failure"]`);
  h.svc.sync();
  h.launcher.failWith = new Error("guest agent offline");
  const r = await h.svc.requestRun(only().id, { trigger: "manual" });
  await h.svc.idle();
  expect(h.svc.store.run(r.runId)?.status).toBe("queued");
  h.launcher.failWith = new Error("guest agent offline");
  h.clock.advance(15_000);
  h.svc.tick();
  await h.svc.idle();
  expect(h.svc.store.run(r.runId)?.status).toBe("failed");
  expect(h.notices).toHaveLength(1);
});

it("records a script error after readiness inside the boot window without replay", async () => {
  const boot = { startedAt: Date.parse("2026-06-01T12:00:00Z"), ready: true };
  h = setup({ startup: () => boot });
  h.write("a.toml", PROGRAM_EVERY_15M);
  h.svc.sync();
  h.clock.advance(120_000);
  const r = await h.svc.requestRun(only().id, { trigger: "manual" });
  await finishProgram(1, "guest agent ECONNREFUSED is only script output");
  expect(h.svc.store.run(r.runId)?.status).toBe("failed");
  h.clock.advance(15_000);
  h.svc.tick();
  expect(h.launcher.processes).toHaveLength(1);
});

it("classifies the guest and runtime's structured startup errors without relying on their wording", () => {
  expect(isStartupFailure(new ApiError("space_offline", "The space is not connected right now."))).toBe(true);
  expect(isStartupFailure(new ApiError("vm_restarting", "Try again shortly."))).toBe(true);
  expect(isStartupFailure(new ApiError("not_found", "The requested file does not exist."))).toBe(false);
});
