import {
  defineTool,
  exposedTo,
  jobTools,
  type Principal,
  secretTools,
  spaceTools,
  workspaceTools,
} from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { apiKey, FakeFacts, jobToken, session } from "../testing/fakes.js";
import { Broker } from "./broker.js";

const facts = new FakeFacts()
  .person("usr_owner", "owner")
  .person("usr_member", "member")
  .person("usr_viewer", "member")
  .space("spc_alpha")
  .space("spc_super", "super")
  .space("spc_local", "local")
  .member("usr_member", "spc_alpha", "member")
  .member("usr_viewer", "spc_alpha", "viewer");
const broker = new Broker(facts);

describe("the broker", () => {
  it("limits usage visibility to self except for live organization admins", () => {
    expect(broker.usageVisibility(session("usr_member"), "spc_alpha")).toEqual({ person: "usr_member" });
    expect(broker.usageVisibility(session("usr_owner"))).toEqual({});
    expect(() => broker.usageVisibility(session("usr_removed"))).toThrow();
    expect(() =>
      broker.usageVisibility({ caller: "job", spaces: ["spc_alpha"], origin: "internal" }),
    ).toThrow();
    expect(() => broker.usageVisibility(session("usr_member"), "spc_super")).toThrow();
  });
  it("lets space members act and refuses viewers", () => {
    expect(broker.decide(session("usr_member"), jobTools.jobsStart, "spc_alpha", {}).allowed).toBe(true);
    const d = broker.decide(session("usr_viewer"), jobTools.jobsStart, "spc_alpha", {});
    expect(d).toMatchObject({ allowed: false, code: "forbidden", reason: "role" });
  });

  it("hides spaces from people who aren't members", () => {
    facts.space("spc_beta");
    expect(broker.decide(session("usr_member"), jobTools.jobsList, "spc_beta", {})).toMatchObject({
      allowed: false,
      code: "not_found",
    });
  });

  it("makes organization admins admins of every space, and the only people who see Super Spaces", () => {
    expect(broker.decide(session("usr_owner"), jobTools.jobsDelete, "spc_alpha", {}).allowed).toBe(true);
    expect(broker.decide(session("usr_owner"), jobTools.jobsList, "spc_super", {}).allowed).toBe(true);
    facts.member("usr_member", "spc_super", "admin");
    expect(broker.decide(session("usr_member"), jobTools.jobsList, "spc_super", {}).allowed).toBe(false);
  });

  it("lets only organization admins into a local space, whatever its membership rows say", () => {
    expect(broker.decide(session("usr_owner"), jobTools.jobsStart, "spc_local", {}).allowed).toBe(true);
    expect(broker.effectiveSpaceRole("usr_owner", "spc_local")).toBe("admin");
    facts.member("usr_member", "spc_local", "admin");
    expect(broker.effectiveSpaceRole("usr_member", "spc_local")).toBeUndefined();
    expect(broker.decide(session("usr_member"), jobTools.jobsList, "spc_local", {})).toMatchObject({
      allowed: false,
      code: "not_found",
    });
  });

  it("caps API keys at their scope and spaces", () => {
    const readKey = apiKey("usr_member", "read", ["spc_alpha"]);
    expect(broker.decide(readKey, jobTools.jobsList, "spc_alpha", {}).allowed).toBe(true);
    expect(broker.decide(readKey, jobTools.jobsStart, "spc_alpha", {})).toMatchObject({
      reason: "key_scope",
    });
    const actKey = apiKey("usr_member", "act", ["spc_other"]);
    expect(broker.decide(actKey, jobTools.jobsStart, "spc_alpha", {})).toMatchObject({
      reason: "credential_spaces",
    });
  });

  it("never lets a key go beyond its person's role", () => {
    const key = apiKey("usr_viewer", "manage", ["spc_alpha"]);
    expect(broker.decide(key, jobTools.jobsStart, "spc_alpha", {})).toMatchObject({ reason: "role" });
  });

  it("refuses tools that aren't exposed to the caller kind", () => {
    const job = jobToken("usr_member", "spc_alpha");
    expect(broker.decide(job, jobTools.jobsRespond, "spc_alpha", {})).toMatchObject({
      reason: "not_exposed",
    });
    expect(
      broker.decide(apiKey("usr_owner", "manage", ["spc_alpha"]), workspaceTools.peopleList, undefined, {}),
    ).toMatchObject({
      reason: "not_exposed",
    });
  });

  it("keeps workspace-admin tools for organization admins", () => {
    expect(broker.decide(session("usr_owner"), spaceTools.spacesCreate, undefined, {}).allowed).toBe(true);
    expect(broker.decide(session("usr_member"), spaceTools.spacesCreate, undefined, {})).toMatchObject({
      reason: "role",
    });
  });

  it("refuses removed people", () => {
    expect(broker.decide(session("usr_gone"), jobTools.jobsList, "spc_alpha", {})).toMatchObject({
      reason: "person_removed",
    });
  });

  it("keeps the audit log from auditors unless the Enterprise feature is present", () => {
    facts.person("usr_auditor", "auditor");
    expect(broker.decide(session("usr_auditor"), workspaceTools.auditQuery, undefined, {}).allowed).toBe(
      false,
    );
    expect(broker.decide(session("usr_owner"), workspaceTools.auditQuery, undefined, {}).allowed).toBe(true);
  });

  it("keeps self tools inside a space to its members", () => {
    const personal = { name: "TOKEN", owner: "person", value: "x", binding: { mode: "broker" } };
    expect(
      broker.decide(session("usr_priya_outsider"), secretTools.secretsSet, "spc_alpha", personal),
    ).toMatchObject({
      allowed: false,
    });
    facts.person("usr_outsider", "member");
    expect(
      broker.decide(session("usr_outsider"), secretTools.secretsSet, "spc_alpha", personal),
    ).toMatchObject({
      reason: "not_member",
    });
  });
});

describe("the broker, where the deployment closes the host (host_access off)", () => {
  const closed = new FakeFacts()
    .person("usr_owner", "owner")
    .space("spc_alpha")
    .space("spc_super", "super")
    .space("spc_local", "local");
  closed.host = false;
  const shut = new Broker(closed);

  it("gives nobody Computer or a local space, not even the owner", () => {
    expect(shut.effectiveSpaceRole("usr_owner", "spc_super")).toBeUndefined();
    expect(shut.effectiveSpaceRole("usr_owner", "spc_local")).toBeUndefined();
    for (const space of ["spc_super", "spc_local"]) {
      expect(shut.decide(session("usr_owner"), jobTools.jobsStart, space, {})).toMatchObject({
        allowed: false,
        code: "not_found",
      });
    }
    expect(shut.decide(session("usr_owner"), jobTools.jobsStart, "spc_alpha", {}).allowed).toBe(true);
  });

  it("refuses a job's or run's token there too", () => {
    expect(shut.decide(jobToken("usr_owner", "spc_super"), jobTools.jobsList, "spc_super", {})).toMatchObject(
      {
        allowed: false,
      },
    );
    const run: Principal = { caller: "run", spaces: ["spc_local"], origin: "internal", runId: "run_x" };
    expect(shut.decide(run, jobTools.jobsList, "spc_local", {})).toMatchObject({
      allowed: false,
      reason: "credential_spaces",
    });
  });
});

describe("the broker, for work the space does as itself", () => {
  // An automation's run or job as `space-runner` has no person (automations.md section 4).
  const asSpace = (caller: "run" | "job", spaces: string[]) =>
    ({
      caller,
      spaces,
      origin: "internal",
      ...(caller === "run" ? { runId: "run_x" } : { jobId: "job_x" }),
    }) as const;

  it("may read, act and manage inside its own space", () => {
    expect(broker.decide(asSpace("run", ["spc_alpha"]), jobTools.jobsList, "spc_alpha", {}).allowed).toBe(
      true,
    );
    expect(broker.decide(asSpace("job", ["spc_alpha"]), jobTools.jobsStart, "spc_alpha", {}).allowed).toBe(
      true,
    );
  });

  it("never administers, and never leaves its space", () => {
    const adminOnly = defineTool({
      name: "test.administer",
      description:
        "A tool for space admins that jobs are offered, to check the space's own identity can't use it.",
      input: z.object({}),
      output: z.object({}),
      access: "space_admin",
      exposure: exposedTo("job"),
      scope: "space",
    });
    expect(broker.decide(asSpace("job", ["spc_alpha"]), adminOnly, "spc_alpha", {})).toMatchObject({
      allowed: false,
      reason: "space_identity",
    });
    expect(broker.decide(asSpace("run", ["spc_alpha"]), jobTools.jobsList, "spc_beta", {})).toMatchObject({
      allowed: false,
      reason: "credential_spaces",
    });
    expect(broker.decide(asSpace("run", "all" as never), jobTools.jobsList, "spc_alpha", {}).allowed).toBe(
      false,
    );
  });

  it("is still refused by tools it isn't offered, and organization tools", () => {
    expect(
      broker.decide(asSpace("run", ["spc_alpha"]), spaceTools.spacesCreate, undefined, {}),
    ).toMatchObject({
      allowed: false,
    });
  });

  it("other callers without a person are still refused", () => {
    expect(
      broker.decide(
        { caller: "key", spaces: ["spc_alpha"], origin: "outside" },
        jobTools.jobsList,
        "spc_alpha",
        {},
      ),
    ).toMatchObject({ allowed: false, reason: "no_person" });
  });
});
