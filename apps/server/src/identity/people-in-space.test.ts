import { type Principal, workspaceTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { DirectoryFacts } from "./directory-facts.js";
import { Harness, PRIYA, SAM } from "./harness.js";
import { acceptInvitation, createInvitation, createOwner } from "./people.js";
import { registerPeopleTools } from "./tools.js";

const LEE = { name: "Lee Okafor", email: "lee@example.org", password: "copper meadow lantern 58" };
const ADA = { name: "Ada Brandt", email: "ada@example.org", password: "harbour violet kettle 13" };
const MO = { name: "Mo Lindqvist", email: "mo@example.org", password: "orchard silver bridge 77" };

let h: Harness;
let registry: ToolRegistry;
let broker: Broker;
const ids: Record<string, string> = {};

const join = async (who: typeof PRIYA, role: "member" | "admin") => {
  const inv = createInvitation(h.ctx, { by: h.asPerson(ids.sam as string), email: who.email, role });
  return (await acceptInvitation(h.ctx, { token: inv.token, name: who.name, password: who.password }))
    .personId;
};
const addTo = (spaceId: string, personId: string, role: "member" | "viewer") =>
  h.db.run("insert into space_members (space_id, user_id, role, added_at) values (?, ?, ?, ?)", [
    spaceId,
    personId,
    role,
    "2030-01-01T00:00:00Z",
  ]);

beforeEach(async () => {
  h = new Harness();
  h.db.run(
    "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_two', 'Two', 'regular', 'node_a', ?)",
    ["2030-01-01T00:00:00Z"],
  );
  ids.sam = (await createOwner(h.ctx, SAM)).personId;
  ids.priya = await join(PRIYA, "member");
  ids.lee = await join(LEE, "member");
  ids.ada = await join(ADA, "member");
  ids.mo = await join(MO, "member");
  // spc_one: Priya and Lee (a viewer). spc_two: Ada only. Mo is in the organization but in no space.
  addTo("spc_one", ids.priya, "member");
  addTo("spc_one", ids.lee, "viewer");
  addTo("spc_two", ids.ada, "member");

  broker = new Broker(new DirectoryFacts(h.db, () => false));
  registry = new ToolRegistry(broker, h.audit, [workspaceTools.peopleInSpace]);
  registerPeopleTools(registry, {
    ...h.ctx,
    publicUrl: () => "https://panel.example.org",
    spaceRole: (personId, spaceId) => broker.effectiveSpaceRole(personId, spaceId),
  });
});
afterEach(() => h.close());

const asApp = (personId: string): Principal => ({
  caller: "app",
  personId,
  appId: "app_01m6b0r3dmyq0a9fhv5t08dsvw",
  spaces: ["spc_one"],
  origin: "local",
});
const inSpace = async (principal: Principal, space: string) =>
  (
    (await registry.call({ principal, tool: "people.inSpace", space, input: {} })) as {
      items: { id: string; name: string; image: string | null }[];
    }
  ).items;

describe("people.inSpace", () => {
  it("gives an app every person who reaches its space, whatever their role, with only id, name and photo", async () => {
    const items = await inSpace(asApp(ids.priya as string), "spc_one");
    // The owner reaches every space as an organization admin; the viewer counts as much as a member.
    expect(items.map((p) => p.name).sort()).toEqual(["Lee Okafor", "Priya Shah", "Sam Rivera"]);
    for (const p of items) expect(Object.keys(p).sort()).toEqual(["id", "image", "name"]);
  });

  it("never includes people from other spaces or people in no space", async () => {
    const one = (await inSpace(asApp(ids.lee as string), "spc_one")).map((p) => p.id);
    expect(one).not.toContain(ids.ada);
    expect(one).not.toContain(ids.mo);
    const two = (await inSpace(h.asPerson(ids.ada as string, "member"), "spc_two")).map((p) => p.name);
    expect(two.sort()).toEqual(["Ada Brandt", "Sam Rivera"]);
  });

  it("refuses someone outside the space", async () => {
    await expect(inSpace(asApp(ids.ada as string), "spc_one")).rejects.toMatchObject({ code: "not_found" });
  });
});
