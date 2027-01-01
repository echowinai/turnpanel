import { defineTool, exposedTo, jobTools, spaceTools, workspaceTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { directorOf, FakeFacts, jobToken, session } from "../testing/fakes.js";
import { Broker } from "./broker.js";

function setup() {
  const facts = new FakeFacts()
    .person("usr_dana", "owner")
    .person("usr_lee", "admin")
    .person("usr_kim", "member")
    .space("spc_alpha")
    .space("spc_beta")
    .member("usr_kim", "spc_alpha", "member")
    .director("spc_dana_director", "usr_dana")
    .director("spc_lee_director", "usr_lee");
  return { facts, broker: new Broker(facts) };
}

const jobOnly = defineTool({
  name: "test.jobOnly",
  description: "A tool only jobs see.",
  input: z.object({}),
  output: z.object({}),
  access: "act",
  exposure: exposedTo("job"),
  scope: "space",
});
const keyOnly = defineTool({
  name: "test.keyOnly",
  description: "A tool only keys see.",
  input: z.object({}),
  output: z.object({}),
  access: "read",
  exposure: exposedTo("key"),
  scope: "space",
});

describe("the broker for a Director", () => {
  it("reaches what sessions or jobs reach, and nothing exposed only to keys", () => {
    const { broker } = setup();
    const d = directorOf("usr_dana", "spc_dana_director");
    expect(broker.decide(d, spaceTools.spacesCreate, undefined, {}).allowed).toBe(true);
    expect(broker.decide(d, jobOnly, "spc_alpha", {}).allowed).toBe(true);
    expect(broker.decide(d, keyOnly, "spc_alpha", {})).toMatchObject({
      allowed: false,
      reason: "not_exposed",
    });
  });

  it("decides as its person's session would", () => {
    const { broker } = setup();
    const d = directorOf("usr_dana", "spc_dana_director");
    for (const [tool, space] of [
      [jobTools.jobsStart, "spc_beta"],
      [jobTools.jobsDelete, "spc_alpha"],
      [workspaceTools.peopleInvite, undefined],
    ] as const) {
      expect(broker.decide(d, tool, space, {}).allowed).toBe(
        broker.decide(session("usr_dana"), tool, space, {}).allowed,
      );
    }
  });

  it("stops acting once its person is no longer an organization admin", () => {
    const { broker, facts } = setup();
    facts.person("usr_lee", "member");
    expect(
      broker.decide(directorOf("usr_lee", "spc_lee_director"), jobTools.jobsList, "spc_alpha", {}),
    ).toMatchObject({ allowed: false, reason: "director_unavailable" });
  });

  it("gives a Director space to its person alone, other organization admins included", () => {
    const { broker } = setup();
    expect(broker.effectiveSpaceRole("usr_dana", "spc_dana_director")).toBe("admin");
    expect(broker.effectiveSpaceRole("usr_lee", "spc_dana_director")).toBeUndefined();
    expect(broker.decide(session("usr_lee"), jobTools.jobsList, "spc_dana_director", {})).toMatchObject({
      allowed: false,
      code: "not_found",
    });
    expect(
      broker.decide(directorOf("usr_lee", "spc_lee_director"), jobTools.jobsGet, "spc_dana_director", {}),
    ).toMatchObject({ allowed: false, code: "not_found" });
  });

  it("closes a Director space when its person stops being an admin or the host is closed", () => {
    const { broker, facts } = setup();
    facts.person("usr_dana", "member");
    expect(broker.effectiveSpaceRole("usr_dana", "spc_dana_director")).toBeUndefined();
    facts.person("usr_dana", "owner");
    facts.host = false;
    expect(broker.effectiveSpaceRole("usr_dana", "spc_dana_director")).toBeUndefined();
  });

  it("lets a job inside a Director space act in it like any job", () => {
    const { broker } = setup();
    expect(
      broker.decide(jobToken("usr_dana", "spc_dana_director"), jobTools.jobsList, "spc_dana_director", {})
        .allowed,
    ).toBe(true);
  });
});
