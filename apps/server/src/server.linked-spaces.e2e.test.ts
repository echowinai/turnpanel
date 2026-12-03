import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Principal } from "@turnpanel/api";
import { afterEach, expect, it } from "vitest";
import { SpaceStore } from "./spaces/space-store.js";
import { type OwnerServer, startOwnerServer } from "./testing/owner-server.js";

let owner: OwnerServer;
afterEach(async () => {
  await owner?.server.stop();
});

it.skipIf(process.platform === "win32")(
  "uses standing grants, discovers future tools and revokes access",
  async () => {
    const secretKey = Buffer.alloc(32, 9);
    owner = await startOwnerServer({ secretKey });
    const store = new SpaceStore(owner.server.cluster);
    const computer = store.require(owner.server.superSpaceId);
    const personId = (await owner.tool<{ person: { id: string } }>("people.me")).body.person.id;
    const space = (name: string) => {
      const record = store.create({
        name,
        kind: "local",
        homeNodeId: owner.server.nodeId,
        createdBy: personId,
        resources: computer.resources,
        networkPolicy: computer.networkPolicy,
      });
      mkdirSync(join(owner.dataDir, "spaces", record.id, "folder"), { recursive: true });
      mkdirSync(join(owner.dataDir, "spaces", record.id, "work"), { recursive: true });
      return record.id;
    };
    const source = space("Reports");
    const destination = space("Support");
    const made = await owner.tool<{ appId: string; files: { path: string; content: string }[] }>(
      "apps.create",
      { name: "Ticketing fixture" },
      destination,
    );
    expect(made.status).toBe(200);
    const { appId, files } = made.body;
    const manifest = JSON.parse(files.find((file) => file.path === "manifest.json")?.content ?? "{}");
    const publish = async (name: string) => {
      const app = await owner.tool<{ problems: string[] }>(
        "apps.write",
        {
          appId,
          files: [
            { path: "manifest.json", content: JSON.stringify(manifest) },
            {
              path: `bin/${name}`,
              content: `#!/bin/sh\ncat >/dev/null\nprintf '{"operation":"${name}"}\\n'\n`,
            },
          ],
        },
        destination,
      );
      expect(app.body.problems).toEqual([]);
      expect((await owner.tool("apps.install", { appId }, destination)).status).toBe(200);
    };
    const add = (name: string) => ({
      name,
      description: `Fixture operation ${name}`,
      program: name,
    });
    manifest.tools = [add("create_ticket")];
    await publish("create_ticket");

    const requested = await owner.tool<{ id: string; policy: null }>(
      "integrations.linkSpace",
      { spaceId: destination },
      source,
    );
    expect(requested.status).toBe(200);
    expect(requested.body.policy).toBeNull();
    const id = requested.body.id;
    const select = { mode: "selected", tools: [`apps.${appId}.create_ticket`] };
    const approve = (spaceId: string, policy: unknown) =>
      owner.tool("integrations.setSpaceGrant", { id, policy }, spaceId);
    const principal: Principal = { caller: "run", origin: "internal", spaces: [source], runId: "run_report" };
    const jobTools = () =>
      owner.server.registry
        .visibleTo(principal, source)
        .map(({ name }) => name)
        .filter((name) => name.startsWith("spaceLink."));
    const run = (tool: string) =>
      owner.server.registry.call({
        principal,
        space: source,
        tool,
        input: {},
      });

    expect(jobTools()).toEqual([]);
    expect((await approve(source, select)).status).toBe(403);
    expect((await approve(destination, { mode: "selected", tools: ["files.read"] })).status).toBe(400);
    expect((await approve(destination, select)).status).toBe(200);
    const [create] = jobTools();
    expect(create).toMatch(/^spaceLink\.create_ticket\./);
    expect(JSON.stringify(await run(create as string))).toContain("create_ticket");

    manifest.tools.push(add("close_ticket"));
    await publish("close_ticket");
    expect(jobTools()).toEqual([create]);
    expect((await approve(destination, { mode: "all" })).status).toBe(200);
    expect(jobTools()).toEqual(
      expect.arrayContaining([create, expect.stringMatching(/^spaceLink\.close_ticket\./)]),
    );
    manifest.tools.push(add("add_note"));
    await publish("add_note");
    expect(jobTools()).toContainEqual(expect.stringMatching(/^spaceLink\.add_note\./));

    const dataDir = owner.dataDir;
    await owner.server.stop();
    owner = await startOwnerServer({ dataDir, secretKey });
    expect(jobTools()).toContain(create);
    expect(JSON.stringify(await run(create as string))).toContain("create_ticket");
    const keys = await owner.tool<{ items: { name: string }[] }>("keys.list");
    expect(keys.body.items.some((key) => key.name === "Link from Reports")).toBe(false);
    expect((await approve(destination, null)).status).toBe(200);
    expect(jobTools()).toEqual([]);
    await expect(run(create as string)).rejects.toMatchObject({ code: "not_found" });
  },
  60_000,
);
