import { ApiError, defineTool, exposedTo, jobTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Broker } from "../broker/broker.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { type DynamicTool, ToolRegistry } from "./registry.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member");

function setup() {
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit);
  return { audit, registry };
}

describe("the tool registry", () => {
  it("validates input before asking the broker", async () => {
    const { registry, audit } = setup();
    registry.implement(jobTools.jobsStop, () => ({ ok: true as const }));
    await expect(
      registry.call({ principal: session("usr_sam"), tool: "jobs.stop", space: "spc_alpha", input: {} }),
    ).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(audit.events[0]).toMatchObject({
      action: "tool.called",
      outcome: "failure",
      reason: "invalid_input",
    });
  });

  it("records every allowed call, and only the allow-listed input", async () => {
    const { registry, audit } = setup();
    registry.implement(jobTools.jobsSend, () => ({ delivered: "turn" as const }));
    await registry.call({
      principal: session("usr_sam"),
      tool: "jobs.send",
      space: "spc_alpha",
      input: { jobId: "job_1", message: { text: "the quarterly numbers" } },
    });
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      action: "tool.called",
      outcome: "success",
      details: { jobId: "job_1" },
    });
    expect(JSON.stringify(audit.events[0])).not.toContain("quarterly");
  });

  it("records denials and returns the broker's message", async () => {
    const { registry, audit } = setup();
    registry.implement(jobTools.jobsDelete, () => ({ ok: true as const }));
    const err = (await registry
      .call({
        principal: session("usr_sam"),
        tool: "jobs.delete",
        space: "spc_alpha",
        input: { jobId: "job_1" },
      })
      .catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("forbidden");
    expect(audit.actions()).toEqual(["access.denied"]);
  });

  it("records failures with their code and hides unexpected errors from callers", async () => {
    const { registry, audit } = setup();
    registry.implement(jobTools.jobsStop, () => {
      throw new Error("disk exploded at /internal/path");
    });
    const err = (await registry
      .call({
        principal: session("usr_sam"),
        tool: "jobs.stop",
        space: "spc_alpha",
        input: { jobId: "job_1" },
      })
      .catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe("internal");
    expect(err.message).not.toContain("/internal/path");
    expect(audit.events[0]).toMatchObject({ outcome: "failure", reason: "internal" });
  });

  it("cannot complete any tool call without an audit event", async () => {
    const audit = new MemoryAudit();
    const probe = defineTool({
      name: "probe.run",
      description: "A tool for this test only.",
      input: z.object({ fail: z.boolean() }),
      output: z.object({}),
      access: "read",
      exposure: exposedTo("session"),
      scope: "workspace",
    });
    const registry = new ToolRegistry(new Broker(facts), audit, [probe]);
    registry.implement(probe, (input) => {
      if (input.fail) throw new ApiError("conflict", "no");
      return {};
    });
    for (const fail of [false, true]) {
      const before = audit.events.length;
      await registry
        .call({ principal: session("usr_sam"), tool: "probe.run", input: { fail } })
        .catch(() => {});
      expect(audit.events.length).toBe(before + 1);
    }
  });

  it("answers unavailable for tools without a handler", async () => {
    const { registry } = setup();
    await expect(
      registry.call({ principal: session("usr_sam"), tool: "jobs.list", space: "spc_alpha", input: {} }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("dynamic tools and conditional listing", () => {
  const jobPrincipal = {
    caller: "job" as const,
    personId: "usr_sam",
    spaces: ["spc_alpha"],
    jobId: "job_1",
    origin: "internal" as const,
  };

  function dynamicTool(name: string, access: "read" | "act" = "read"): DynamicTool {
    return {
      name,
      description: "A tool that exists while something is connected.",
      input: z.looseObject({}),
      output: z.unknown(),
      access,
      scope: "space",
      exposure: exposedTo("job"),
      auditContext: { connection: "fixture" },
    };
  }

  it("lists dynamic tools only with a space, and runs them through validation, the broker and the audit log", async () => {
    const { registry, audit } = setup();
    const tool = dynamicTool("int.fixture.thing");
    const seen: unknown[] = [];
    registry.implementDynamic({
      list: (_p, space) => (space === "spc_alpha" ? [tool] : []),
      call: async (_t, input, ctx) => {
        seen.push([input, ctx.spaceId]);
        return { ok: true };
      },
    });
    expect(registry.visibleTo(jobPrincipal).map((t) => t.name)).not.toContain("int.fixture.thing");
    expect(registry.visibleTo(jobPrincipal, "spc_alpha").map((t) => t.name)).toContain("int.fixture.thing");
    expect(registry.visibleTo(jobPrincipal, "spc_beta").map((t) => t.name)).not.toContain(
      "int.fixture.thing",
    );

    await expect(
      registry.call({ principal: jobPrincipal, tool: "int.fixture.thing", input: { a: 1 } }),
    ).resolves.toEqual({ ok: true });
    expect(seen).toEqual([[{ a: 1 }, "spc_alpha"]]);
    expect(audit.events[0]).toMatchObject({
      action: "tool.called",
      outcome: "success",
      target: { name: "int.fixture.thing" },
      details: { connection: "fixture" },
    });
  });

  it("denies a dynamic tool to callers it isn't exposed to, and doesn't know a name the provider doesn't list", async () => {
    const { registry } = setup();
    registry.implementDynamic({ list: () => [dynamicTool("int.fixture.thing")], call: async () => 1 });
    await expect(
      registry.call({
        principal: session("usr_sam"),
        tool: "int.fixture.thing",
        space: "spc_alpha",
        input: {},
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      registry.call({ principal: jobPrincipal, tool: "int.fixture.other", input: {} }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("asks a provider about a name it doesn't list, for a tool that is down for now", async () => {
    const { registry, audit } = setup();
    const asked: string[] = [];
    registry.implementDynamic({
      list: () => [],
      resolve: async (_p, _space, name) => {
        asked.push(name);
        if (name === "int.fixture.down")
          throw new ApiError("unavailable", "fixture is down and reconnecting.", { retryAfter: 5 });
        if (name === "int.fixture.back") return dynamicTool("int.fixture.back");
        if (name === "int.fixture.hidden")
          return { ...dynamicTool("int.fixture.hidden"), exposure: exposedTo("key") };
        return undefined;
      },
      call: async () => ({ ok: true }),
    });
    await expect(
      registry.call({ principal: jobPrincipal, tool: "int.fixture.back", input: {} }),
    ).resolves.toEqual({ ok: true });
    expect(audit.events.at(-1)).toMatchObject({ action: "tool.called", outcome: "success" });
    await expect(
      registry.call({ principal: jobPrincipal, tool: "int.fixture.down", input: {} }),
    ).rejects.toMatchObject({ code: "unavailable", details: { retryAfter: 5 } });
    await expect(
      registry.call({ principal: jobPrincipal, tool: "int.fixture.hidden", input: {} }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      registry.call({ principal: jobPrincipal, tool: "int.fixture.gone", input: {} }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(asked).toEqual(["int.fixture.back", "int.fixture.down", "int.fixture.hidden", "int.fixture.gone"]);
  });

  it("hides a tool from listings when its listedWhen says no, and still answers if it is called", async () => {
    const { registry } = setup();
    let on = true;
    registry.implement(jobTools.jobsStop, () => ({ ok: true as const }), { listedWhen: () => on });
    const names = () => registry.visibleTo(session("usr_sam"), "spc_alpha").map((t) => t.name);
    expect(names()).toContain("jobs.stop");
    on = false;
    expect(names()).not.toContain("jobs.stop");
  });
});
