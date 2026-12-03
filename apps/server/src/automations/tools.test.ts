import type { Principal } from "@turnpanel/api";
import { automationTools, stateTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { apiKey, FakeFacts, jobToken, session } from "../testing/fakes.js";
import { ProgramState } from "./state.js";
import { type Harness, MEMBERS, setup } from "./test-kit.js";
import { registerAutomationTools, registerStateTools } from "./tools.js";

let h: Harness;
afterEach(async () => {
  if (!h) return;
  for (const p of h.launcher.processes) p.exit(0);
  await h.svc.stop();
  h.close();
});

const facts = new FakeFacts()
  .person(MEMBERS.sam, "member")
  .person(MEMBERS.priya, "member")
  .person("usr_viewer", "member")
  .space("spc_alpha")
  .member(MEMBERS.sam, "spc_alpha", "member")
  .member(MEMBERS.priya, "spc_alpha", "member")
  .member("usr_viewer", "spc_alpha", "viewer");

function build() {
  h = setup();
  const tools = [
    ...Object.values(automationTools).filter((t) => typeof t === "object" && "exposure" in t),
    ...Object.values(stateTools).filter((t) => typeof t === "object" && "exposure" in t),
  ] as ConstructorParameters<typeof ToolRegistry>[2];
  const registry = new ToolRegistry(new Broker(facts), h.audit, tools);
  const state = new ProgramState(h.db, h.clock.now);
  registerAutomationTools(registry, { space: () => h.svc });
  registerStateTools(registry, { space: () => ({ state, programOfRun: (id) => h.svc.programOfRun(id) }) });
  const call = (principal: Principal, tool: string, input: unknown = {}) =>
    registry.call({ principal, tool, space: "spc_alpha", input });
  return { registry, call };
}

const DEF = {
  name: "Weekly sync",
  trigger: { schedule: "0 8 * * MON", timezone: "America/Chicago" },
  action: { type: "program", program: "sync-notes", args: ["--since", "7d"] },
};

const runPrincipal = (personId: string | undefined, runId = "run_x"): Principal => ({
  caller: "run",
  ...(personId ? { personId } : {}),
  spaces: ["spc_alpha"],
  runId,
  origin: "internal",
});

describe("automations.* tools", () => {
  it("creates, lists, updates, enables, runs and deletes through the registry, auditing as the caller", async () => {
    const { call } = build();
    const created = (await call(session(MEMBERS.sam), "automations.create", {
      file: "weekly",
      definition: DEF,
    })) as {
      id: string;
      status: string;
      webhookSecret: string | null;
    };
    expect(created).toMatchObject({ status: "active", webhookSecret: null });
    expect(h.audit.events.find((e) => e.action === "automation.created")?.actor).toMatchObject({
      type: "person",
      id: MEMBERS.sam,
    });

    const listed = (await call(session(MEMBERS.sam), "automations.list")) as { items: { id: string }[] };
    expect(listed.items.map((i) => i.id)).toEqual([created.id]);

    const updated = (await call(apiKey(MEMBERS.sam, "manage", ["spc_alpha"]), "automations.update", {
      id: created.id,
      changes: { run: { overlap: "queue" } },
    })) as { definition: { run: { overlap: string } } };
    expect(updated.definition.run.overlap).toBe("queue");

    await call(session(MEMBERS.sam), "automations.enable", { id: created.id, enabled: false });
    expect(h.svc.get(created.id).status).toBe("disabled");
    await call(session(MEMBERS.sam), "automations.enable", { id: created.id, enabled: true });

    const run = (await call(session(MEMBERS.sam), "automations.run", { id: created.id })) as {
      runId: string;
      status: string;
    };
    expect(run.status).toBe("running");
    expect(h.audit.events.find((e) => e.action === "automation.run_started")?.actor).toMatchObject({
      id: MEMBERS.sam,
    });
    const runs = (await call(session(MEMBERS.sam), "automations.runs", { id: created.id })) as {
      items: { id: string }[];
    };
    expect(runs.items[0]?.id).toBe(run.runId);

    await call(session(MEMBERS.sam), "automations.delete", { id: created.id });
    expect(h.svc.list()).toEqual([]);
  });

  it("returns a webhook's secret once, and can make a new one", async () => {
    const { call } = build();
    const created = (await call(session(MEMBERS.sam), "automations.create", {
      file: "hook",
      definition: {
        name: "Hook",
        trigger: { webhook: true },
        action: { type: "program", program: "handle" },
      },
    })) as { id: string; webhookSecret: string; webhookPath: string; hasWebhookSecret: boolean };
    expect(created.webhookSecret).toMatch(/^tp_hook_/);
    expect(created.webhookPath).toBe(`/hooks/spc_alpha/${created.id}`);
    const listed = (await call(session(MEMBERS.sam), "automations.list")) as {
      items: Record<string, unknown>[];
    };
    expect(JSON.stringify(listed)).not.toContain(created.webhookSecret);
    expect(listed.items[0]?.hasWebhookSecret).toBe(true);
    const rotated = (await call(session(MEMBERS.sam), "automations.rotateSecret", { id: created.id })) as {
      secret: string;
    };
    expect(rotated.secret).not.toBe(created.webhookSecret);
  });

  it("stores a sender's own secret for people and keys, never for jobs, and keeps it out of the audit log", async () => {
    const { call } = build();
    const created = (await call(session(MEMBERS.sam), "automations.create", {
      file: "desk",
      definition: {
        name: "Desk",
        trigger: {
          webhook: true,
          verify: { header: "X-Desk-Signature", algorithm: "sha1", encoding: "base64" },
        },
        action: { type: "program", program: "handle" },
      },
    })) as { id: string; webhookSecret: string | null; hasWebhookSecret: boolean };
    // A sender that checks its own way brings its own key: none is made, and calls are refused until it is set.
    expect(created.webhookSecret).toBeNull();
    expect(created.hasWebhookSecret).toBe(false);
    const sender = "desk-signing-key-0001";
    await expect(
      call(session(MEMBERS.sam), "automations.setWebhookSecret", { id: created.id, secret: sender }),
    ).resolves.toEqual({ ok: true, path: `/hooks/spc_alpha/${created.id}` });
    await expect(
      call(jobToken(MEMBERS.sam, "spc_alpha"), "automations.setWebhookSecret", {
        id: created.id,
        secret: sender,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call(session("usr_viewer"), "automations.setWebhookSecret", { id: created.id, secret: sender }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(h.svc.store.get(created.id)?.webhook_secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(h.audit.events)).not.toContain(sender);
    expect(
      h.audit.events.filter((e) => (e.details as { change?: string })?.change === "webhook_secret_set"),
    ).toHaveLength(1);
  });

  it("says what is wrong with a definition", async () => {
    const { call } = build();
    await expect(
      call(session(MEMBERS.sam), "automations.create", {
        file: "bad",
        definition: { ...DEF, trigger: { schedule: "every monday" } },
      }),
    ).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("five fields") });
    await expect(
      call(session(MEMBERS.sam), "automations.create", { file: "Bad Name", definition: DEF }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("follows api.md section 7: viewers and read keys read, only manage changes, runs can read and not change", async () => {
    const { call } = build();
    const viewer = session("usr_viewer");
    await expect(call(viewer, "automations.list")).resolves.toBeDefined();
    await expect(call(viewer, "automations.create", { file: "x", definition: DEF })).rejects.toMatchObject({
      code: "forbidden",
    });
    const readKey = apiKey(MEMBERS.sam, "read", ["spc_alpha"]);
    await expect(call(readKey, "automations.list")).resolves.toBeDefined();
    await expect(call(readKey, "automations.create", { file: "x", definition: DEF })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(runPrincipal(MEMBERS.sam), "automations.list")).resolves.toBeDefined();
    await expect(
      call(runPrincipal(MEMBERS.sam), "automations.create", { file: "x", definition: DEF }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("lets only the member an automation runs as consent, and only through a session", async () => {
    const { call } = build();
    // Priya sets it to run as Sam, so it waits for Sam.
    const created = (await call(session(MEMBERS.priya), "automations.create", {
      file: "mine",
      definition: { ...DEF, run: { as: "sam" } },
    })) as { id: string; status: string; consented: boolean };
    expect(created).toMatchObject({ status: "needs_consent", consented: false });
    await expect(
      call(session(MEMBERS.priya), "automations.consent", { id: created.id, grant: true }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call(apiKey(MEMBERS.sam, "manage", ["spc_alpha"]), "automations.consent", {
        id: created.id,
        grant: true,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const granted = (await call(session(MEMBERS.sam), "automations.consent", {
      id: created.id,
      grant: true,
    })) as {
      status: string;
    };
    expect(granted.status).toBe("active");
    // Someone else editing what it does asks again.
    const edited = (await call(session(MEMBERS.priya), "automations.update", {
      id: created.id,
      changes: { action: { type: "program", program: "other" } },
    })) as { status: string };
    expect(edited.status).toBe("needs_consent");
    expect(
      h.audit.events.some(
        (e) => e.action === "automation.changed" && e.details?.change === "consent_granted",
      ),
    ).toBe(true);
  });
});

describe("who a new automation runs as (automations.md section 4)", () => {
  it("runs as the person who makes it in the app, and making it is their consent", async () => {
    const { call } = build();
    const created = (await call(session(MEMBERS.sam), "automations.create", {
      file: "mine",
      definition: DEF,
    })) as {
      id: string;
      runAs: string;
      status: string;
      consented: boolean;
    };
    expect(created).toMatchObject({ runAs: "sam", status: "active", consented: true });
    expect(
      h.audit.events.some(
        (e) =>
          e.action === "automation.changed" &&
          e.details?.change === "consent_granted" &&
          e.details?.by === "own_change",
      ),
    ).toBe(true);
    // Their own later edit keeps it going; nobody needs to approve their own change.
    const edited = (await call(session(MEMBERS.sam), "automations.update", {
      id: created.id,
      changes: { action: { type: "program", program: "other" } },
    })) as { status: string };
    expect(edited.status).toBe("active");
    // Someone else's edit asks them again.
    const byPriya = (await call(session(MEMBERS.priya), "automations.update", {
      id: created.id,
      changes: { action: { type: "program", program: "third" } },
    })) as { status: string };
    expect(byPriya.status).toBe("needs_consent");
  });

  it("runs as the person whose agent makes it, who approves it once in the app", async () => {
    const { call } = build();
    const created = (await call(jobToken(MEMBERS.sam, "spc_alpha"), "automations.create", {
      file: "from-agent",
      definition: DEF,
    })) as { id: string; runAs: string; status: string };
    expect(created).toMatchObject({ runAs: "sam", status: "needs_consent" });
    const granted = (await call(session(MEMBERS.sam), "automations.consent", {
      id: created.id,
      grant: true,
    })) as {
      status: string;
    };
    expect(granted.status).toBe("active");
  });

  it("runs as the space when no person is behind the call, or when it says so", async () => {
    const { call } = build();
    const spaceRun = (await call(runPrincipal(undefined), "automations.list")) as { items: unknown[] };
    expect(spaceRun.items).toEqual([]);
    const said = (await call(session(MEMBERS.sam), "automations.create", {
      file: "for-everyone",
      definition: { ...DEF, run: { as: "space" } },
    })) as { runAs: string; status: string };
    expect(said).toMatchObject({ runAs: "space", status: "active" });
  });
});

describe("state tools", () => {
  it("defaults the namespace to the program an automation run executes", async () => {
    const { call } = build();
    const created = (await call(session(MEMBERS.sam), "automations.create", {
      file: "w",
      definition: DEF,
    })) as { id: string };
    const run = (await call(session(MEMBERS.sam), "automations.run", { id: created.id })) as {
      runId: string;
    };
    const asRun = runPrincipal(undefined, run.runId);
    await expect(call(asRun, "state.get", { key: "cursor" })).resolves.toMatchObject({ found: false });
    await call(asRun, "state.set", { key: "cursor", value: { since: "2026-06-01" } });
    await expect(call(asRun, "state.get", { key: "cursor" })).resolves.toMatchObject({
      found: true,
      value: { since: "2026-06-01" },
    });
    // The same values are there under the explicit name, for a person's job to read.
    const asJob: Principal = {
      caller: "job",
      personId: MEMBERS.sam,
      spaces: ["spc_alpha"],
      jobId: "job_1",
      origin: "internal",
    };
    await expect(
      call(asJob, "state.get", { namespace: "shared:sync-notes", key: "cursor" }),
    ).resolves.toMatchObject({ found: true });
    await expect(call(asRun, "state.delete", { key: "cursor" })).resolves.toEqual({ removed: true });
    await expect(call(asRun, "state.get", { key: "cursor" })).resolves.toMatchObject({ found: false });
  });

  it("needs a namespace when nothing implies one, and keeps namespaces apart", async () => {
    const { call } = build();
    const asJob: Principal = {
      caller: "job",
      personId: MEMBERS.sam,
      spaces: ["spc_alpha"],
      jobId: "job_1",
      origin: "internal",
    };
    await expect(call(asJob, "state.get", { key: "k" })).rejects.toMatchObject({ code: "invalid_input" });
    await call(asJob, "state.set", { namespace: "shared:a", key: "k", value: 1 });
    await expect(call(asJob, "state.get", { namespace: "shared:b", key: "k" })).resolves.toMatchObject({
      found: false,
    });
    await expect(call(asJob, "state.set", { namespace: "apps:x", key: "k", value: 1 })).rejects.toMatchObject(
      {
        code: "invalid_input",
      },
    );
  });

  it("caps a value's size", async () => {
    const { call } = build();
    const asJob: Principal = {
      caller: "job",
      personId: MEMBERS.sam,
      spaces: ["spc_alpha"],
      jobId: "job_1",
      origin: "internal",
    };
    await expect(
      call(asJob, "state.set", { namespace: "shared:a", key: "big", value: "x".repeat(70_000) }),
    ).rejects.toMatchObject({ code: "quota_exceeded" });
  });

  it("is for programs and jobs, not sessions or other spaces", async () => {
    const { call } = build();
    await expect(
      call(session(MEMBERS.sam), "state.get", { namespace: "shared:a", key: "k" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    const elsewhere: Principal = { caller: "run", spaces: ["spc_other"], runId: "run_y", origin: "internal" };
    await expect(call(elsewhere, "state.get", { namespace: "shared:a", key: "k" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
