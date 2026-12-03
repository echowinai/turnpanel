import { describe, expect, it } from "vitest";
import { z } from "zod";
import { UsageError } from "./errors.js";
import { buildInput, commandWords, kebab, planFlags } from "./flags.js";

const schemaOf = (shape: z.ZodRawShape) =>
  z.toJSONSchema(z.object(shape), { io: "input", unrepresentable: "any" });

describe("command words", () => {
  it("splits tool names on dots and kebab-cases each part", () => {
    expect(commandWords("jobs.list")).toEqual(["jobs", "list"]);
    expect(commandWords("space.members.set")).toEqual(["space", "members", "set"]);
    expect(commandWords("people.setRole")).toEqual(["people", "set-role"]);
  });

  it("turns camelCase fields into kebab-case flags", () => {
    expect(kebab("includeArchived")).toBe("include-archived");
    expect(kebab("afterSeq")).toBe("after-seq");
    expect(kebab("query")).toBe("query");
  });
});

describe("planFlags", () => {
  const plan = planFlags(
    schemaOf({
      query: z.string().describe("Words to look for"),
      includeArchived: z.boolean().default(false),
      limit: z.number().int().min(1).max(50).default(10),
      ratio: z.number().optional(),
      mode: z.enum(["fast", "slow"]).optional(),
      note: z.string().nullable().optional(),
      tags: z.array(z.string()).optional(),
      policy: z.object({ mode: z.string() }).optional(),
      json: z.string().optional(),
    }),
  );

  it("makes a flag for each simple field and leaves structured ones to --json", () => {
    expect(plan.flags.map((f) => f.flag)).toEqual([
      "query",
      "include-archived",
      "limit",
      "ratio",
      "mode",
      "note",
    ]);
    expect(plan.jsonOnly.map((f) => f.field)).toEqual(["tags", "policy", "json"]);
  });

  it("knows what is required and what is a boolean, number or enum", () => {
    const by = Object.fromEntries(plan.flags.map((f) => [f.flag, f]));
    expect(by.query?.required).toBe(true);
    expect(by.limit?.required).toBe(false);
    expect(by["include-archived"]?.kind).toBe("boolean");
    expect(by.limit?.kind).toBe("integer");
    expect(by.ratio?.kind).toBe("number");
    expect(by.mode?.values).toEqual(["fast", "slow"]);
  });
});

describe("buildInput", () => {
  const plan = planFlags(
    schemaOf({
      query: z.string(),
      includeArchived: z.boolean().default(false),
      limit: z.number().int().min(1).max(50).optional(),
      mode: z.enum(["fast", "slow"]).optional(),
    }),
  );

  it("parses numbers and keeps booleans", () => {
    expect(buildInput(plan, { query: "release", limit: "20", "include-archived": true })).toEqual({
      query: "release",
      limit: 20,
      includeArchived: true,
    });
    expect(buildInput(plan, { query: "x", "include-archived": false })).toEqual({
      query: "x",
      includeArchived: false,
    });
  });

  it("lets flags override --json input", () => {
    expect(buildInput(plan, { query: "new" }, { query: "old", limit: 5 })).toEqual({
      query: "new",
      limit: 5,
    });
  });

  it("reports bad numbers, bad enum values and out-of-range values as usage errors", () => {
    expect(() => buildInput(plan, { query: "x", limit: "many" })).toThrow(UsageError);
    expect(() => buildInput(plan, { query: "x", limit: "1.5" })).toThrow(/whole number/);
    expect(() => buildInput(plan, { query: "x", limit: "99" })).toThrow(/at most 50/);
    expect(() => buildInput(plan, { query: "x", mode: "medium" })).toThrow(/one of: fast, slow/);
  });

  it("reports missing required fields as a usage error naming each one", () => {
    expect(() => buildInput(plan, {})).toThrow(UsageError);
    expect(() => buildInput(plan, {})).toThrow(/--query/);
  });
});
