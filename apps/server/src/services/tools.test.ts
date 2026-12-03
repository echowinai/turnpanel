import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnyTool, type Principal, portTools, serviceTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLauncher } from "../automations/test-kit.js";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { ServiceSupervisor } from "./supervisor.js";
import { registerServiceTools } from "./tools.js";

const facts = new FakeFacts()
  .person("usr_sam", "member")
  .person("usr_priya", "member")
  .person("usr_viewer", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "member")
  .member("usr_priya", "spc_alpha", "member")
  .member("usr_viewer", "spc_alpha", "viewer");

const SHORT: Record<string, string> = { usr_sam: "sam01", usr_priya: "pri02", usr_viewer: "vie03" };

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup) c();
  cleanup = [];
});

function build() {
  const launcher = new FakeLauncher();
  const db = Database.openMemory("space");
  const dir = mkdtempSync(join(tmpdir(), "tp-service-tools-"));
  const audit = new MemoryAudit();
  const sup = new ServiceSupervisor({
    spaceId: "spc_alpha",
    db,
    hub: { publish: () => {} },
    processes: () => ({ start: (o) => launcher.start({ ...o, jobId: o.key }) }),
    online: () => true,
    mayActAs: (id) => id === "usr_sam" || id === "usr_priya",
    prepare: async () => ({ env: {}, redact: [] }),
    linuxUser: (r) => (r === "space" ? "space-runner" : `m-${r}`),
    defaultCwd: "/work",
    logDir: dir,
    probe: async () => true,
    actorName: (a) => (a.type === "job" ? "Set up the site" : null),
  });
  cleanup.push(() => {
    for (const p of launcher.processes) p.exit(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tools = [
    ...Object.values(serviceTools).filter((t) => typeof t === "object" && t !== null && "exposure" in t),
    portTools.portsForward,
  ] as AnyTool[];
  const registry = new ToolRegistry(new Broker(facts), audit, tools);
  const forwards: number[] = [];
  registry.implement(portTools.portsForward, (input) => {
    forwards.push(input.port);
    return { needsConfirmation: true } as never;
  });
  registerServiceTools(registry, { space: () => sup, shortIdOf: (p) => SHORT[p] });
  const call = (principal: Principal, tool: string, input: unknown = {}) =>
    registry.call({ principal, tool, space: "spc_alpha", input });
  return { call, launcher, audit, forwards };
}

describe("services.* tools", () => {
  it("lets a job draft a service that starts after its member consents", async () => {
    const { call, launcher, audit } = build();
    const out = (await call(jobToken("usr_sam", "spc_alpha", "job_site"), "services.create", {
      definition: { name: "site", command: "npm start", port: 3000 },
    })) as { service: serviceTools.ServiceView; forward: unknown };
    expect(out.service).toMatchObject({
      status: "stopped",
      authorization: { state: "pending" },
      runAs: "sam01",
      user: "m-sam01",
      port: 3000,
      previewPath: "/spaces/spc_alpha/ports/3000/",
      createdBy: { type: "job", id: "job_site", personId: "usr_sam", name: "Set up the site" },
    });
    expect(out.forward).toBeNull();
    expect(launcher.processes).toHaveLength(0);
    expect(audit.events.find((e) => e.action === "service.created")?.actor).toMatchObject({ type: "job" });

    // A person sees and changes the same service.
    const listed = (await call(session("usr_priya"), "services.list")) as { items: { name: string }[] };
    expect(listed.items.map((s) => s.name)).toEqual(["site"]);
    const updated = (await call(session("usr_priya"), "services.update", {
      id: "site",
      changes: { startOnBoot: false },
    })) as { service: serviceTools.ServiceView; restarted: boolean };
    expect(updated).toMatchObject({ restarted: false, service: { definition: { startOnBoot: false } } });
    const got = (await call(jobToken("usr_sam", "spc_alpha", "job_site"), "services.get", {
      id: "site",
    })) as {
      service: serviceTools.ServiceView;
      logs: { text: string }[];
    };
    expect(got.service.definition.startOnBoot).toBe(false);
    expect(got.logs.map((l) => l.text)).toContain("Its settings were changed.");
    const approval = { id: "site", grant: true, revision: got.service.authorization.revision };
    await expect(
      call(session("usr_sam"), "services.consent", {
        ...approval,
        revision: out.service.authorization.revision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(call(jobToken("usr_sam", "spc_alpha"), "services.consent", approval)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(session("usr_priya"), "services.consent", approval)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(session("usr_sam"), "services.start", { id: "site" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(session("usr_sam"), "services.consent", approval)).resolves.toMatchObject({
      service: { status: "running", authorization: { state: "member", personId: "usr_sam" } },
    });
    expect(launcher.last.user).toBe("m-sam01");
    await expect(
      call(session("usr_priya"), "services.update", {
        id: "site",
        changes: { command: "./unreviewed" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(session("usr_sam"), "services.consent", { id: "site", grant: false }),
    ).resolves.toMatchObject({ service: { status: "stopped", authorization: { state: "pending" } } });
    expect(launcher.last.signals).toContain("SIGTERM");
  });

  it("forwards the port for the caller when asked", async () => {
    const { call, forwards } = build();
    const out = (await call(jobToken("usr_sam", "spc_alpha"), "services.create", {
      definition: { name: "api", command: "./api", port: 8080, forward: true },
    })) as { forward: { ok: boolean; message: string | null } };
    expect(forwards).toEqual([8080]);
    expect(out.forward).toMatchObject({ ok: true, message: expect.stringContaining("allow") });
  });

  it("never runs a service as someone else", async () => {
    const { call } = build();
    await expect(
      call(jobToken("usr_sam", "spc_alpha"), "services.create", {
        definition: { name: "x", command: "true", runAs: "pri02" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const asSpace = (await call(jobToken("usr_sam", "spc_alpha"), "services.create", {
      definition: { name: "y", command: "true", runAs: "space" },
    })) as { service: { user: string } };
    expect(asSpace.service.user).toBe("space-runner");
    await expect(
      call(session("usr_priya"), "services.update", { id: "y", changes: { runAs: "sam01" } }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("lets viewers read services and their logs but not change them", async () => {
    const { call } = build();
    await call(session("usr_sam"), "services.create", {
      definition: { name: "web", command: "serve", runAs: "space" },
    });
    const logs = (await call(session("usr_viewer"), "services.logs", { id: "web" })) as { lines: unknown[] };
    expect(logs.lines.length).toBeGreaterThan(0);
    await expect(call(session("usr_viewer"), "services.stop", { id: "web" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("stops, starts, restarts and deletes through the registry", async () => {
    const { call, launcher, audit } = build();
    await call(session("usr_sam"), "services.create", {
      definition: { name: "web", command: "serve", runAs: "space" },
    });
    let out = (await call(session("usr_sam"), "services.stop", { id: "web" })) as {
      service: { status: string };
    };
    expect(out.service.status).toBe("stopped");
    out = (await call(session("usr_sam"), "services.start", { id: "web" })) as {
      service: { status: string };
    };
    expect(out.service.status).toBe("running");
    await call(session("usr_sam"), "services.restart", { id: "web" });
    expect(launcher.processes).toHaveLength(3);
    await call(session("usr_sam"), "services.delete", { id: "web" });
    expect(launcher.processes.every((p) => p.signals.length > 0)).toBe(true);
    expect(((await call(session("usr_sam"), "services.list")) as { items: unknown[] }).items).toEqual([]);
    expect(audit.events.map((e) => e.action)).toEqual(
      expect.arrayContaining(["service.stopped", "service.started", "service.deleted"]),
    );
    await expect(call(session("usr_sam"), "services.get", { id: "web" })).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
