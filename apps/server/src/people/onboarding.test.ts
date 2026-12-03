import { onboardingTools as t } from "@turnpanel/api";
import { beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { registerOnboardingTools } from "./onboarding.js";

let db: Database;
let registry: ToolRegistry;
let audit: MemoryAudit;

beforeEach(() => {
  db = Database.openMemory("cluster");
  for (const [id, name, role] of [
    ["usr_ada", "Ada Example", "owner"],
    ["usr_sam", "Sam Example", "member"],
  ] as const) {
    db.run(
      `insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, '2026-01-01', '2026-01-01')`,
      [id, name, `${id}@example.org`],
    );
    db.run("insert into people (user_id, role, short_id, created_at) values (?, ?, ?, '2026-01-01')", [
      id,
      role,
      id,
    ]);
  }
  const facts = new FakeFacts().person("usr_ada", "owner").person("usr_sam", "member");
  audit = new MemoryAudit();
  registry = new ToolRegistry(new Broker(facts), audit, [t.onboardingGet, t.onboardingSet]);
  registerOnboardingTools(registry, {
    cluster: db,
    workspaceRole: (id) => (id === "usr_ada" ? "owner" : "member"),
    clock: () => new Date("2026-11-17T09:00:00Z"),
  });
});

const call = (tool: string, input: unknown, principal = session("usr_ada")) =>
  registry.call({ principal, tool, input });

describe("first-run onboarding", () => {
  it("starts with every page to do, for an admin who may set the organization up", async () => {
    expect(await call("onboarding.get", {})).toEqual({
      steps: {},
      finishedAt: null,
      canSetUp: true,
      contact: { name: "Ada Example" },
    });
  });

  it("keeps what was done or skipped, so coming back resumes at the same page", async () => {
    await call("onboarding.set", { step: "welcome", status: "done" });
    await call("onboarding.set", { step: "first-space", status: "skipped" });
    expect((await call("onboarding.get", {})) as t.OnboardingView).toMatchObject({
      steps: { welcome: "done", "first-space": "skipped" },
      finishedAt: null,
    });
    // Opening a skipped page again, then finishing.
    await call("onboarding.set", { step: "first-space", status: null });
    const done = (await call("onboarding.set", { step: "done", status: "done" })) as t.OnboardingView;
    expect(done.steps).toEqual({ welcome: "done", done: "done" });
    expect(done.finishedAt).toBe("2026-11-17T09:00:00.000Z");
  });

  it("records each change once, with the page and the outcome only, for the completion funnel", async () => {
    await call("onboarding.set", { step: "harnesses", status: "skipped" });
    // Going back and saying the same again is not a second step.
    await call("onboarding.set", { step: "harnesses", status: "skipped" });
    const steps = audit.events.filter((e) => e.action === "onboarding.step");
    expect(steps).toHaveLength(1);
    expect(steps[0]?.details).toEqual({ step: "harnesses", status: "skipped" });
  });

  it("tells a member whom to ask, and lets only admins change it", async () => {
    await call("onboarding.set", { step: "welcome", status: "done" });
    expect(await call("onboarding.get", {}, session("usr_sam"))).toEqual({
      steps: {},
      finishedAt: null,
      canSetUp: false,
      contact: { name: "Ada Example" },
    });
    await expect(
      call("onboarding.set", { step: "welcome", status: "skipped" }, session("usr_sam")),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
