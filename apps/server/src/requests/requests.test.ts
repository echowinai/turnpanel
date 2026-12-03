import type { ActorRef, JobEvent, Principal } from "@turnpanel/api";
import { automationTools, requestTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { type AppsKit, SAM, SPACE, setupApps, VIEWER } from "../apps/test-kit.js";
import { type Harness, MEMBERS, setup as setupAutomations } from "../automations/test-kit.js";
import { registerAutomationTools } from "../automations/tools.js";
import { Broker } from "../broker/broker.js";
import { JobEventStore } from "../jobs/event-store.js";
import { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import { apiKey, FakeFacts, jobToken, session } from "../testing/fakes.js";
import { appInstallRequests, automationConsentRequests, consentDecidedFor } from "./adapters.js";
import { RequestService } from "./request-service.js";
import { registerRequestTools } from "./tools.js";

const JOB = "job_one";
const OTHER_JOB = "job_two";

interface Sent {
  jobId: string;
  text: string;
  by: ActorRef;
}

/** A request service over a space database with two jobs, recording what the jobs are told. */
function requestsOver(db: Database, hub: ConstructorParameters<typeof JobEventStore>[2], spaceId: string) {
  for (const id of [JOB, OTHER_JOB]) {
    db.run(
      "insert into jobs (id, title, harness, owner_id, created_by, status, created_at, updated_at) values (?, 't', 'fake', 'usr_sam', '{}', 'idle', 'now', 'now')",
      [id],
    );
  }
  const events = new JobEventStore(db, spaceId, hub);
  const sent: Sent[] = [];
  const service = new RequestService({
    space: () => ({
      db,
      events,
      jobs: {
        get: (id: string) => ({ id }) as never,
        send: async (jobId: string, message: { text: string }, by: ActorRef) => {
          sent.push({ jobId, text: message.text, by });
          return "turn" as const;
        },
      },
    }),
  });
  const of = (jobId: string, ...kinds: string[]): JobEvent[] =>
    events.read(jobId, 0, 1000).events.filter((e) => kinds.includes(e.kind));
  return { service, sent, of };
}

describe("an app install a job asked for", () => {
  let kit: AppsKit;
  let ctx: ReturnType<typeof requestsOver>;
  let appId: string;
  let hash: string;
  const job = (id = JOB) => jobToken(SAM, SPACE, id);

  async function start() {
    let service: RequestService | undefined;
    const lazy = new Proxy({} as RequestService, {
      get: (_t, name) => (service as never)[name],
    });
    kit = setupApps({ requests: appInstallRequests(lazy) });
    ctx = requestsOver(kit.db, kit.hub, SPACE);
    service = ctx.service;
    registerRequestTools(kit.registry, { requests: service });
    const made = await kit.installed([], {
      capabilities: ["storage", "tools:jobs.start", "net:https://api.example.org"],
    });
    appId = made.appId;
    hash = made.result.manifestHash;
  }

  afterEach(() => kit.cleanup());

  it("is recorded on the job, with what the person needs to decide", async () => {
    await start();
    // A person asking from the app's page is not a job: nothing is recorded.
    expect(ctx.of(JOB, "request.pending")).toHaveLength(0);
    const r = (await kit.call(job(), "apps.install", { appId })) as { status: string };
    expect(r.status).toBe("needs_approval");
    const [pending] = ctx.of(JOB, "request.pending");
    expect(pending?.kind === "request.pending" && pending.data.request).toMatchObject({
      kind: "app_install",
      appId,
      name: "Reading list",
      updated: false,
      manifestHash: hash,
    });
    const caps =
      pending?.kind === "request.pending" && pending.data.request.kind === "app_install"
        ? pending.data.request.capabilities.map((c) => c.description)
        : [];
    expect(caps).toEqual(expect.arrayContaining(["Fetch pages from https://api.example.org"]));
  });

  it("is not recorded twice when the job asks again, and is replaced when the app changed", async () => {
    await start();
    await kit.call(job(), "apps.install", { appId });
    await kit.call(job(), "apps.install", { appId });
    expect(ctx.of(JOB, "request.pending")).toHaveLength(1);
    // Another job asking is its own request.
    await kit.call(job(OTHER_JOB), "apps.install", { appId });
    expect(ctx.of(OTHER_JOB, "request.pending")).toHaveLength(1);
  });

  it("is approved by a person's session with the hash, recorded, and the job is told", async () => {
    await start();
    await kit.call(job(), "apps.install", { appId });
    // A job can't approve, even with the hash.
    const byJob = (await kit.call(job(), "apps.install", { appId, approvedHash: hash })) as {
      status: string;
    };
    expect(byJob.status).toBe("needs_approval");
    expect(ctx.of(JOB, "request.resolved")).toHaveLength(0);

    const done = (await kit.call(session(SAM), "apps.install", { appId, approvedHash: hash })) as {
      status: string;
    };
    expect(done.status).toBe("installed");
    const [resolved] = ctx.of(JOB, "request.resolved");
    expect(resolved?.kind === "request.resolved" && resolved.data).toMatchObject({
      outcome: "approved",
      by: { type: "person", id: SAM },
    });
    expect(ctx.sent).toEqual([
      { jobId: JOB, text: expect.stringContaining("is installed"), by: { type: "person", id: SAM } },
    ]);
    // Every job that was waiting on the same app learns of it.
    expect(ctx.of(OTHER_JOB, "request.resolved")).toHaveLength(0);
  });

  it("closes every job's request when the app is approved, wherever it was approved", async () => {
    await start();
    await kit.call(job(), "apps.install", { appId });
    await kit.call(job(OTHER_JOB), "apps.install", { appId });
    await kit.call(session(SAM), "apps.install", { appId, approvedHash: hash });
    expect(ctx.of(JOB, "request.resolved")).toHaveLength(1);
    expect(ctx.of(OTHER_JOB, "request.resolved")).toHaveLength(1);
    expect(ctx.sent.map((s) => s.jobId).sort()).toEqual([JOB, OTHER_JOB]);
  });

  it("is put off with requests.dismiss by a session that may install, never by a job or a viewer", async () => {
    await start();
    await kit.call(job(), "apps.install", { appId });
    const [pending] = ctx.of(JOB, "request.pending");
    const requestId = pending?.kind === "request.pending" ? pending.data.requestId : "";
    await expect(kit.call(job(), "requests.dismiss", { jobId: JOB, requestId })).rejects.toMatchObject({
      code: expect.stringMatching(/forbidden|not_found/),
    });
    await expect(
      kit.call(apiKey(SAM, "manage", [SPACE]), "requests.dismiss", { jobId: JOB, requestId }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|not_found/) });
    await expect(
      kit.call(session(VIEWER), "requests.dismiss", { jobId: JOB, requestId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(ctx.of(JOB, "request.resolved")).toHaveLength(0);

    await kit.call(session(SAM), "requests.dismiss", { jobId: JOB, requestId });
    expect(ctx.of(JOB, "request.resolved")[0]?.data).toMatchObject({ outcome: "dismissed" });
    expect(ctx.sent[0]?.text).toContain("Not now");
    // It is closed: a second answer finds nothing to decide.
    await expect(kit.call(session(SAM), "requests.dismiss", { jobId: JOB, requestId })).rejects.toMatchObject(
      { code: "not_found" },
    );
    // The app was never installed by the dismissal.
    expect(kit.apps.appService.store(SPACE).get(appId)).toBeUndefined();
  });

  it("is replaced, not duplicated, when the manifest the job asks about changed", async () => {
    await start();
    await kit.call(job(), "apps.install", { appId });
    const dir = kit.apps.appService.projects.dir(SPACE, appId);
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    manifest.version = "0.2.0";
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    await kit.call(job(), "apps.install", { appId });
    const resolved = ctx.of(JOB, "request.resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.data).toMatchObject({ outcome: "superseded", by: "system" });
    expect(ctx.of(JOB, "request.pending")).toHaveLength(2);
    // Superseding tells the job nothing: it is asking again itself.
    expect(ctx.sent).toHaveLength(0);
  });
});

describe("an automation consent a job asked for", () => {
  let h: Harness;
  let ctx: ReturnType<typeof requestsOver>;
  let registry: ToolRegistry;

  afterEach(async () => {
    for (const p of h.launcher.processes) p.exit(0);
    await h.svc.stop();
    h.close();
  });

  function start() {
    let service: RequestService | undefined;
    const lazy = new Proxy({} as RequestService, { get: (_t, name) => (service as never)[name] });
    h = setupAutomations({
      consentDecided: (...args) => consentDecidedFor(lazy, "spc_alpha")(...args),
    });
    ctx = requestsOver(h.db, h.hub, "spc_alpha");
    service = ctx.service;
    const facts = new FakeFacts()
      .person(MEMBERS.sam, "member")
      .person(MEMBERS.priya, "member")
      .person("usr_viewer", "member")
      .space("spc_alpha")
      .member(MEMBERS.sam, "spc_alpha", "member")
      .member(MEMBERS.priya, "spc_alpha", "member")
      .member("usr_viewer", "spc_alpha", "viewer");
    registry = new ToolRegistry(
      new Broker(facts),
      h.audit,
      [...Object.values(automationTools), ...Object.values(requestTools)].filter(
        (t) => typeof t === "object" && "exposure" in t,
      ) as ConstructorParameters<typeof ToolRegistry>[2],
    );
    registerAutomationTools(registry, {
      space: () => h.svc,
      requests: automationConsentRequests(service),
    });
  }
  const call = (principal: Principal, tool: string, input: unknown = {}) =>
    registry.call({ principal, tool, space: "spc_alpha", input });

  const DEF = {
    name: "Weekly sync",
    trigger: { schedule: "0 8 * * MON", timezone: "America/Chicago" },
    action: { type: "program", program: "sync-notes" },
  };

  it("is recorded on the job when it makes an automation that runs as its owner, who alone can allow it", async () => {
    start();
    const created = (await call(jobToken(MEMBERS.sam, "spc_alpha", JOB), "automations.create", {
      file: "weekly",
      definition: DEF,
    })) as { id: string; status: string };
    expect(created.status).toBe("needs_consent");
    const [pending] = ctx.of(JOB, "request.pending");
    expect(pending?.kind === "request.pending" && pending.data.request).toMatchObject({
      kind: "automation_consent",
      automationId: created.id,
      name: "Weekly sync",
      runAs: { type: "person", id: MEMBERS.sam },
      runAsName: "Sam Rivera",
    });

    // Neither a job nor someone else can allow it.
    await expect(
      call(jobToken(MEMBERS.sam, "spc_alpha", JOB), "automations.consent", { id: created.id, grant: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(session(MEMBERS.priya), "automations.consent", { id: created.id, grant: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(ctx.of(JOB, "request.resolved")).toHaveLength(0);

    await call(session(MEMBERS.sam), "automations.consent", { id: created.id, grant: true });
    await Promise.resolve();
    expect(ctx.of(JOB, "request.resolved")[0]?.data).toMatchObject({
      outcome: "approved",
      by: { type: "person", id: MEMBERS.sam },
    });
    expect(ctx.sent[0]?.text).toContain("Allowed");
  });

  it("is declined by the member, recorded, and the job is told", async () => {
    start();
    const created = (await call(jobToken(MEMBERS.priya, "spc_alpha", JOB), "automations.create", {
      file: "weekly",
      definition: { ...DEF, run: { as: "sam" } },
    })) as { id: string };
    expect(ctx.of(JOB, "request.pending")).toHaveLength(1);
    await call(session(MEMBERS.sam), "automations.consent", { id: created.id, grant: false });
    await Promise.resolve();
    expect(ctx.of(JOB, "request.resolved")[0]?.data).toMatchObject({ outcome: "declined" });
    expect(ctx.sent[0]?.text).toContain("Declined");
  });

  it("is not asked for an automation that runs as the space, or one the person makes in the app", async () => {
    start();
    await call(jobToken(MEMBERS.sam, "spc_alpha", JOB), "automations.create", {
      file: "space-run",
      definition: { ...DEF, run: { as: "space" } },
    });
    await call(session(MEMBERS.sam), "automations.create", { file: "mine", definition: DEF });
    expect(ctx.of(JOB, "request.pending")).toHaveLength(0);
  });

  it("is closed when the member allows it by changing it themselves, and when the automation is deleted", async () => {
    start();
    const a = (await call(jobToken(MEMBERS.sam, "spc_alpha", JOB), "automations.create", {
      file: "weekly",
      definition: DEF,
    })) as { id: string };
    // Sam editing it in the app is their consent to the new definition.
    await call(session(MEMBERS.sam), "automations.update", {
      id: a.id,
      changes: { action: { type: "program", program: "other" } },
    });
    await Promise.resolve();
    expect(ctx.of(JOB, "request.resolved")[0]?.data).toMatchObject({ outcome: "approved" });

    const b = (await call(jobToken(MEMBERS.sam, "spc_alpha", OTHER_JOB), "automations.create", {
      file: "second",
      definition: DEF,
    })) as { id: string };
    await call(session(MEMBERS.sam), "automations.delete", { id: b.id });
    await Promise.resolve();
    expect(ctx.of(OTHER_JOB, "request.resolved")[0]?.data).toMatchObject({
      outcome: "superseded",
      by: "system",
    });
  });

  it("finds the open request for a notification to link to", async () => {
    start();
    const a = (await call(jobToken(MEMBERS.sam, "spc_alpha", JOB), "automations.create", {
      file: "weekly",
      definition: DEF,
    })) as { id: string };
    const latest = ctx.service.latest("spc_alpha", "automation_consent", a.id);
    expect(latest?.jobId).toBe(JOB);
  });
});
