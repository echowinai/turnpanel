import { existsSync } from "node:fs";
import { join } from "node:path";
import { extensionTools as t } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { type Kit, pack, setup } from "./test-kit.js";
import { registerExtensionTools } from "./tools.js";

let kit: Kit;
afterEach(() => kit?.close());

const SAM = "usr_sam"; // space admin
const PRIYA = "usr_priya"; // space member
const ROBIN = "usr_robin"; // viewer
const ADA = "usr_ada"; // workspace admin

async function build() {
  kit = await setup();
  const facts = new FakeFacts()
    .person(SAM, "member")
    .person(PRIYA, "member")
    .person(ROBIN, "member")
    .person(ADA, "admin")
    .space("spc_alpha")
    .member(SAM, "spc_alpha", "admin")
    .member(PRIYA, "spc_alpha", "member")
    .member(ROBIN, "spc_alpha", "viewer");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(
    new Broker(facts),
    audit,
    Object.values(t).filter((v) => typeof v === "object" && "exposure" in v) as ConstructorParameters<
      typeof ToolRegistry
    >[2],
  );
  registerExtensionTools(registry, { service: kit.service });
  const call = (
    principal: Parameters<typeof session>[0] extends string ? ReturnType<typeof session> : never,
    tool: string,
    input: unknown = {},
    space: string | undefined = "spc_alpha",
  ) => registry.call({ principal, tool, input, ...(space ? { space } : {}) });
  return { call, audit };
}

const source = () => ({ kind: "upload" as const, packageBase64: Buffer.from(pack()).toString("base64") });

describe("extensions.* tools", () => {
  it("lets a space admin plan, install, update and remove, auditing each with the version, space and resources", async () => {
    const { call, audit } = await build();
    const plan = (await call(session(SAM), "extensions.plan", { source: source() })) as t.ExtensionPlan;
    expect(plan.mode).toBe("install");

    await call(session(SAM), "extensions.install", { source: source(), expectedDigest: plan.digest });
    const installed = audit.events.find((e) => e.action === "extension.installed");
    expect(installed).toMatchObject({
      actor: { type: "person", id: SAM },
      target: { type: "extension", id: "org.example.sales-desk", space: "spc_alpha" },
      details: { version: "1.0.0", space: "spc_alpha" },
    });
    expect(((installed?.details?.resources ?? []) as string[]).sort()).toEqual([
      "crm-notes",
      "extra-notes",
      "house-rules",
      "pull-leads",
      "weekly",
    ]);

    const listed = (await call(session(PRIYA), "extensions.list", {})) as {
      items: { extensionId: string }[];
    };
    expect(listed.items.map((i) => i.extensionId)).toEqual(["org.example.sales-desk"]);

    const newer = {
      kind: "upload" as const,
      packageBase64: Buffer.from(pack({ version: "1.1.0" })).toString("base64"),
    };
    await call(session(SAM), "extensions.update", { extensionId: "org.example.sales-desk", source: newer });
    expect(audit.events.find((e) => e.action === "extension.updated")?.details).toMatchObject({
      version: "1.1.0",
      fromVersion: "1.0.0",
    });

    const removed = (await call(session(SAM), "extensions.remove", {
      extensionId: "org.example.sales-desk",
    })) as { removed: string[] };
    expect(removed.removed).toHaveLength(5);
    expect(audit.actions()).toEqual(
      expect.arrayContaining(["extension.installed", "extension.updated", "extension.removed"]),
    );
    expect(existsSync(join(kit.folder("spc_alpha"), "skills/crm-notes"))).toBe(false);
  });

  it("keeps changes to people who aren't space admins and to everything but sessions", async () => {
    const { call, audit } = await build();
    for (const tool of ["extensions.install", "extensions.update", "extensions.remove"]) {
      await expect(
        call(session(PRIYA), tool, { source: source(), extensionId: "org.example.sales-desk" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        call(session(ROBIN), tool, { source: source(), extensionId: "org.example.sales-desk" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        call(apiKey(SAM, "manage", ["spc_alpha"]), tool, {
          source: source(),
          extensionId: "org.example.sales-desk",
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        call(jobToken(SAM, "spc_alpha"), tool, { source: source(), extensionId: "org.example.sales-desk" }),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(audit.actions()).not.toContain("extension.installed");
    expect(existsSync(join(kit.folder("spc_alpha"), "skills"))).toBe(false);
  });

  it("lets viewers, keys and jobs read: list, plan and export", async () => {
    const { call } = await build();
    await expect(call(session(ROBIN), "extensions.plan", { source: source() })).resolves.toMatchObject({
      extensionId: "org.example.sales-desk",
    });
    await expect(call(apiKey(PRIYA, "read", ["spc_alpha"]), "extensions.list", {})).resolves.toMatchObject({
      items: [],
    });
    await expect(
      call(jobToken(PRIYA, "spc_alpha"), "extensions.list", { from: "catalogue" }),
    ).resolves.toMatchObject({ items: [] });
    await expect(
      call(session(ROBIN), "extensions.export", {
        extensionId: "org.example.x",
        version: "1.0.0",
        name: "X",
        description: "d",
        resources: [{ kind: "skill", name: "ghost" }],
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("limits publishing to organization admins and records where it went", async () => {
    const { call, audit } = await build();
    await expect(
      call(session(SAM), "extensions.publish", { source: source() }, undefined),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(session(ADA), "extensions.publish", { source: source() }, undefined),
    ).resolves.toMatchObject({ extensionId: "org.example.sales-desk", replaced: false });
    expect(audit.events.find((e) => e.action === "extension.published")).toMatchObject({
      actor: { id: ADA },
      details: { version: "1.0.0", destination: "workspace_catalogue" },
    });
    // The package bytes are never copied into the audit record.
    expect(JSON.stringify(audit.events)).not.toContain(source().packageBase64.slice(0, 40));
    const listed = (await call(session(SAM), "extensions.list", { from: "catalogue" })) as {
      items: unknown[];
    };
    expect(listed.items).toHaveLength(1);
  });

  it("answers in plain words when the marketplace is off", async () => {
    kit = await setup({ TURNPANEL_AIR_GAP: "on" });
    const facts = new FakeFacts().person(SAM, "member").space("spc_alpha").member(SAM, "spc_alpha", "admin");
    const registry = new ToolRegistry(
      new Broker(facts),
      new MemoryAudit(),
      Object.values(t).filter((v) => typeof v === "object" && "exposure" in v) as ConstructorParameters<
        typeof ToolRegistry
      >[2],
    );
    registerExtensionTools(registry, { service: kit.service });
    const out = (await registry.call({
      principal: session(SAM),
      tool: "extensions.list",
      space: "spc_alpha",
      input: { from: "marketplace" },
    })) as { unavailable: string };
    expect(out.unavailable).toMatch(/air-gapped/);
  });
});
