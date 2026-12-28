import { defineTool, exposedTo, jobTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Broker } from "../broker/broker.js";
import { directorOf, FakeFacts, MemoryAudit } from "../testing/fakes.js";
import { canonicalJson, inputHash } from "./director-rule.js";
import { ToolRegistry } from "./registry.js";

const facts = new FakeFacts()
  .person("usr_dana", "owner")
  .space("spc_alpha")
  .director("spc_dana_director", "usr_dana");

const never = defineTool({
  name: "test.secret",
  description: "Stores a secret.",
  input: z.object({ value: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "never",
});
const confirm = defineTool({
  name: "test.remove",
  description: "Removes a thing.",
  input: z.object({ name: z.string(), hard: z.boolean().optional() }),
  output: z.object({ removed: z.string() }),
  access: "space_admin",
  exposure: exposedTo("session"),
  scope: "space",
  director: (input) => (input.hard ? "confirm" : "allow"),
});

function setup() {
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit, [never, confirm, jobTools.jobsList]);
  registry.implement(never, () => ({ ok: true as const }));
  registry.implement(confirm, (input) => ({ removed: input.name }));
  registry.implement(jobTools.jobsList, () => ({ items: [], nextCursor: null }) as never);
  const asked: { tool: string; spaceId?: string; inputHash: string; summary: string }[] = [];
  registry.onDirectorConfirm({
    confirm: (c) => {
      asked.push({ tool: c.tool.name, spaceId: c.spaceId, inputHash: c.inputHash, summary: c.summary });
      return "req_confirm_1";
    },
  });
  return { audit, registry, asked };
}

const dana = directorOf("usr_dana", "spc_dana_director");

describe("the registry for a Director", () => {
  it("leaves never tools out of its listing and hands them to the person", async () => {
    const { registry, audit } = setup();
    expect(registry.visibleTo(dana).map((t) => t.name)).not.toContain("test.secret");
    const err = await registry
      .call({ principal: dana, tool: "test.secret", input: { value: "hunter" } })
      .catch((e) => e);
    expect(err).toMatchObject({ code: "forbidden", details: { reason: "director_never" } });
    expect(audit.events.at(-1)).toMatchObject({ action: "access.denied", reason: "director_never" });
  });

  it("asks the person before a confirm call, then runs exactly that call once allowed", async () => {
    const { registry, audit, asked } = setup();
    await expect(
      registry.call({ principal: dana, tool: "test.remove", space: "spc_alpha", input: { name: "x" } }),
    ).resolves.toEqual({ removed: "x" });

    const err = await registry
      .call({ principal: dana, tool: "test.remove", space: "spc_alpha", input: { hard: true, name: "y" } })
      .catch((e) => e);
    expect(err).toMatchObject({ code: "confirmation_pending", details: { requestId: "req_confirm_1" } });
    expect(asked).toEqual([
      {
        tool: "test.remove",
        spaceId: "spc_alpha",
        inputHash: inputHash("test.remove", "spc_alpha", { name: "y", hard: true }),
        summary: expect.any(String),
      },
    ]);
    expect(audit.actions()).toContain("director.confirm_requested");

    const result = await registry.runConfirmed({
      principal: dana,
      tool: "test.remove",
      space: "spc_alpha",
      input: { hard: true, name: "y" },
      confirmRequestId: "req_confirm_1",
    });
    expect(result).toEqual({ removed: "y" });
    expect(audit.events.at(-1)).toMatchObject({
      action: "tool.called",
      outcome: "success",
      details: { confirmRequestId: "req_confirm_1" },
    });
  });

  it("is audited as its person, via Director, with its job", async () => {
    const { registry, audit } = setup();
    await registry.call({ principal: dana, tool: "jobs.list", input: {} });
    expect(audit.events.at(-1)?.actor).toMatchObject({
      type: "person",
      id: "usr_dana",
      via: "director",
      job: "job_director",
    });
    // With no space named, a space tool works in the Director's own space.
    expect(audit.events.at(-1)?.context).toMatchObject({ space: "spc_dana_director" });
  });

  it("hashes the same input the same whatever its key order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(inputHash("t.x", "spc_a", { a: 1, b: 2 })).toBe(inputHash("t.x", "spc_a", { b: 2, a: 1 }));
  });
});
