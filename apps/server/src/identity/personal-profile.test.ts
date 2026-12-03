import { type Person, spaceTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { DirectoryFacts } from "./directory-facts.js";
import { Harness, SAM } from "./harness.js";
import { createOwner, personalOwner } from "./people.js";
import { registerPeopleTools } from "./tools.js";

let h: Harness;
afterEach(() => h?.close());

describe("public personal identity", () => {
  it.each(["", "you@personal.invalid", "another@personal.invalid", "Sam Rivera"])(
    "keeps the auth address internal even when the saved name is %j",
    async (name) => {
      h = new Harness();
      const id = await personalOwner(h.ctx, "Sam Rivera");
      h.db.run('update "user" set name = ? where id = ?', [name, id]);
      let variant: "personal" | "server" = "personal";
      const broker = new Broker(new DirectoryFacts(h.db, () => false));
      const registry = new ToolRegistry(broker, h.audit);
      registry.implement(spaceTools.spacesList, () => ({ items: [] }));
      registerPeopleTools(registry, {
        ...h.ctx,
        publicUrl: () => "https://panel.example.org",
        variant: () => variant,
        spaceRole: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId),
      });
      const call = (tool: string, input = {}, caller = h.asPerson(id), space?: string) =>
        registry.call({ tool, input, principal: caller, ...(space ? { space } : {}) });
      const expected = { id, name: name === "Sam Rivera" ? name : "You", email: null };
      expect(await call("people.me")).toMatchObject({ person: expected });
      expect(await call("people.list")).toMatchObject({ items: [expected] });
      expect(await call("people.get", { personId: id })).toMatchObject(expected);
      const app = { ...h.asPerson(id), caller: "app" as const, appId: "app_test", spaces: ["spc_one"] };
      for (const tool of ["people.myProfile", "people.inSpace"]) {
        const result = await call(tool, {}, app, "spc_one");
        expect(JSON.stringify(result)).not.toContain("personal.invalid");
        expect(result).toMatchObject(
          tool === "people.myProfile" ? { name: expected.name } : { items: [{ name: expected.name }] },
        );
      }
      expect(await call("people.updateProfile", { name: "Sam R. Rivera" })).toMatchObject({ email: null });
      // Presentation never rewrites the key Better Auth needs. Switching variants reads fresh configuration.
      expect(h.db.get<{ email: string }>('select email from "user" where id = ?', [id])?.email).toBe(
        "you@personal.invalid",
      );
      variant = "server";
      expect(await call("people.me")).toMatchObject({ person: { email: "you@personal.invalid" } });
    },
  );

  it("preserves real server emails", async () => {
    h = new Harness();
    const id = (await createOwner(h.ctx, SAM)).personId;
    const registry = new ToolRegistry(new Broker(new DirectoryFacts(h.db, () => false)), h.audit);
    registerPeopleTools(registry, {
      ...h.ctx,
      publicUrl: () => "https://panel.example.org",
      variant: () => "server",
    });
    const result = (await registry.call({ principal: h.asPerson(id), tool: "people.me", input: {} })) as {
      person: Person;
    };
    expect(result.person).toMatchObject({ name: SAM.name, email: SAM.email });
  });
});
