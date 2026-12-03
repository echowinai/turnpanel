import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ACTION_IDS, ACTIONS, actionFromSearch, actionLink, checkAction, findAction } from "./actions.js";
import { TOOLS } from "./registry.js";

const SPACE = "spc_01hzyabcdefghjkmnpqrstvwxy";
const JOB = "job_01hzyabcdefghjkmnpqrstvwxy";

describe("the action registry", () => {
  it("has unique ids, a label and a description for each", () => {
    expect(new Set(ACTION_IDS).size).toBe(ACTION_IDS.length);
    for (const a of ACTIONS) {
      expect(a.label.length, a.id).toBeGreaterThan(1);
      expect(a.description.length, a.id).toBeGreaterThan(10);
    }
  });

  it("names only registry tools as what an action needs", () => {
    const names = new Set(TOOLS.map((t) => t.name));
    for (const a of ACTIONS) if (a.needs) expect(names.has(a.needs.name), a.id).toBe(true);
  });

  it("gives every action params of flat strings, so a tag attribute or a query string can carry them", () => {
    for (const a of ACTIONS) {
      const schema = z.toJSONSchema(a.params, { io: "input" }) as {
        properties?: Record<string, { type?: string; enum?: unknown[] }>;
      };
      for (const [key, prop] of Object.entries(schema.properties ?? {}))
        expect(prop.type === "string" || Array.isArray(prop.enum), `${a.id}.${key}`).toBe(true);
    }
  });

  it("gives every action a link once its space is known", () => {
    for (const a of ACTIONS) {
      const link = actionLink(a, requiredParams(a.id), SPACE);
      expect(link, a.id).toMatch(/^\//);
    }
  });

  it("checks params against the action's schema, and says why not", () => {
    expect(checkAction("jobs.open", { jobId: JOB })).toMatchObject({ ok: true, params: { jobId: JOB } });
    expect(checkAction("jobs.open", {})).toMatchObject({
      ok: false,
      reason: expect.stringContaining("jobId"),
    });
    expect(checkAction("settings.open", { section: "nowhere" })).toMatchObject({ ok: false });
    expect(checkAction("home.open", { surprise: "x" })).toMatchObject({ ok: false });
    expect(checkAction("spaces.fly")).toEqual({ ok: false, reason: "There is no action called spaces.fly." });
  });

  it("builds a page's address, and a dialog's link that carries its params back", () => {
    const files = findAction("files.open");
    expect(files && actionLink(files, { file: "/work/a/b.txt" }, SPACE)).toBe(
      `/spaces/${SPACE}/files?path=%2Fwork%2Fa&open=%2Fwork%2Fa%2Fb.txt`,
    );
    const newSpace = findAction("spaces.new");
    expect(newSpace && actionLink(newSpace, {})).toBe("/?action=spaces.new");
    expect(actionFromSearch(new URLSearchParams("action=jobs.open&jobId=job_x"))).toEqual({
      id: "jobs.open",
      params: { jobId: "job_x" },
    });
    // A space action with no space known has no link yet.
    const memory = findAction("memory.open");
    expect(memory && actionLink(memory, {})).toBeUndefined();
  });
});

/** The smallest params each action takes. */
function requiredParams(id: string): Record<string, string> {
  if (id === "people.open") return { personId: "usr_01hzyabcdefghjkmnpqrstvwxy" };
  if (id === "jobs.open" || id === "jobs.browser") return { jobId: JOB };
  return {};
}

it("redirects the old GitHub action through the current space's Integrations action", () => {
  const checked = checkAction("settings.open", { section: "github" });
  if (!checked.ok) throw Error(checked.reason);
  expect(checked.action.id).toBe("integrations.open");
  expect(actionLink(checked.action, checked.params, SPACE)).toBe(`/spaces/${SPACE}/settings/integrations`);
});
