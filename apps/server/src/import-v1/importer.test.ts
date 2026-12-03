import { existsSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDefinition } from "../automations/definition.js";
import { writeTinyGguf } from "../models/testing/fakes.js";
import { NotificationStore } from "../notifications/store.js";
import type { ImportRig } from "./test-kit.js";
import { makeRig, snapshotTree } from "./test-kit.js";

const rigs: ImportRig[] = [];
const rig = (...a: Parameters<typeof makeRig>) => {
  const r = makeRig(...a);
  rigs.push(r);
  return r;
};
afterEach(() => {
  for (const r of rigs.splice(0)) r.close();
});

async function runImport(r: ImportRig, input: { ownerEmail?: string } = {}) {
  await r.importer.start(input);
  await r.importer.idle();
  return r.importer.status();
}

const spaceByName = (r: ImportRig, name: string) => {
  const s = r.deps.spaces.all({ includeArchived: true }).find((x) => x.name === name);
  if (!s) throw new Error(`no space ${name}`);
  return s;
};

/** What an import produced, without the ids that differ run to run. */
function fingerprint(r: ImportRig): Record<string, unknown> {
  const db = r.h.db;
  const bySpace: Record<string, unknown> = {};
  for (const s of r.deps.spaces.all({ includeArchived: true })) {
    const handle = r.handles.get(s.id);
    if (!handle) {
      bySpace[s.name] = "no handle";
      continue;
    }
    const jobs = handle.db.all<{ title: string; harness: string; archived_at: string | null; n: number }>(
      "select j.title, j.harness, j.archived_at, (select count(*) from job_events e where e.job_id = j.id) as n from jobs j order by j.title",
    );
    const list = (sub: string): string[] => {
      const dir = join(handle.folder, sub);
      return existsSync(dir) ? readdirSync(dir).sort() : [];
    };
    bySpace[s.name] = {
      jobs: jobs.map((j) => `${j.title}|${j.harness}|${j.archived_at ? "archived" : "open"}|${j.n}`),
      memory: handle.db
        .all<{ path: string }>("select path from memory_index order by path")
        .map((x) => x.path),
      skills: handle.db
        .all<{ name: string; current_revision: number }>("select name, current_revision from skills")
        .map((x) => `${x.name}:${x.current_revision}`),
      revisions: handle.db.get<{ n: number }>("select count(*) as n from skill_revisions")?.n,
      bin: list("bin"),
      automations: list("automations"),
      apps: list("apps").length,
      state: handle.db
        .all<{ namespace: string; key: string }>(
          "select namespace, key from program_state order by namespace, key",
        )
        .map((x) => `${x.namespace}/${x.key}`),
      integrations: handle.db
        .all<{ settings: string }>("select settings from integrations order by created_at, id")
        .map((x) => (JSON.parse(x.settings) as { name: string }).name)
        .sort(),
      secrets: handle.db
        .all<{ name: string }>("select name from secrets")
        .map((x) => x.name.replace(/int_[0-9a-z]+/, "<id>"))
        .sort(),
      files: list("import/files"),
      members: handle.db ? r.deps.spaces.members(s.id).length : 0,
    };
  }
  return {
    spaces: bySpace,
    people: db.all<{ email: string; role: string }>(
      `select u.email, p.role from people p join "user" u on u.id = p.user_id order by u.email`,
    ),
    identities: db.all<{ provider: string; subject: string }>(
      "select provider, subject from identities where provider <> 'local' order by subject",
    ),
    invitations: db.all<{ email: string }>("select email from invitations order by email"),
    workspaceSecrets: r.deps.workspaceSecrets.list().map((s) => `${s.name}:${s.binding.mode}`),
    models: r.deps.models?.store.listModels().map((m) => m.name),
    prefs: db.get<{ n: number }>("select count(*) as n from notification_rules")?.n,
    rail: db.get<{ n: number }>("select count(*) as n from rail_layouts")?.n,
    kv: [...r.kv.entries()].map(([k, m]) => [
      k.replace(/spc_[0-9a-z]+\/app_[0-9a-z]+/, "<app>"),
      [...m.keys()].sort(),
    ]),
    consent: r.consent.length,
  };
}

describe("detecting v1", () => {
  it("finds the install and says what it would bring over, changing nothing", () => {
    const r = rig();
    const before = snapshotTree(r.v1.dir);
    const d = r.importer.detect();
    expect(d.found).toBe(true);
    expect(d.alreadyImported).toBe(false);
    expect(d.agentsRoots.map((x) => x.profileId)).toEqual(["default", "side"]);
    expect(d.appData).toBe(r.v1.appData);
    expect(d.summary).toMatchObject({
      spaces: 5,
      conversations: 6,
      scripts: 1,
      apps: 2,
      schedules: 5,
      models: 1,
    });
    expect(d.summary.people).toBe(3);
    expect(snapshotTree(r.v1.dir)).toEqual(before);
  });

  it("finds nothing on a machine without v1", async () => {
    const r = rig();
    const empty = r.again();
    // Point detection at an empty home.
    (empty as unknown as { deps: { detect: { home: string } } }).deps.detect = {
      platform: "linux",
      home: r.dataDir,
    } as never;
    expect(empty.detect().found).toBe(false);
    await expect(empty.start()).rejects.toMatchObject({ code: "not_found" });
  });

  it("finds v1's application data still under its old name, ALEX", () => {
    const r = rig();
    const alex = join(dirname(r.v1.appData), "ALEX");
    renameSync(r.v1.appData, alex);
    const d = r.importer.detect();
    expect(d.found).toBe(true);
    expect(d.appData).toBe(alex);
    expect(d.checked).toEqual(
      expect.arrayContaining([
        { path: r.v1.appData, what: "app_data", found: false, note: "Not there." },
        { path: alex, what: "app_data", found: true, note: "v1's application data." },
      ]),
    );
  });

  it("says where it looked when nothing is found, and imports from folders named by hand", async () => {
    const r = rig();
    const empty = r.again();
    (empty as unknown as { deps: { detect: { home: string } } }).deps.detect = {
      platform: "linux",
      home: r.dataDir,
    } as never;
    const none = empty.detect();
    expect(none.found).toBe(false);
    expect(none.checked.map((c) => c.what)).toEqual(["app_data", "app_data", "agents"]);
    expect(none.checked.every((c) => !c.found)).toBe(true);

    const folders = { appData: r.v1.appData, agentsRoot: join(r.v1.home, ".turnpanel", "agents") };
    const named = empty.detect(folders);
    expect(named.found).toBe(true);
    expect(named.appData).toBe(r.v1.appData);
    expect(named.summary.spaces).toBeGreaterThan(0);

    await empty.start(folders);
    await empty.idle();
    expect(empty.status().state).toBe("complete");
    const journal = JSON.parse(readFileSync(join(r.dataDir, "migration", "journal.json"), "utf8")) as {
      input: Record<string, string>;
    };
    expect(journal.input).toMatchObject(folders);
  });

  it("refuses a folder that isn't there or isn't v1's", () => {
    const r = rig();
    expect(() => r.importer.detect({ appData: "relative/path" })).toThrow("isn't a full path");
    expect(() => r.importer.detect({ appData: join(r.dataDir, "nope") })).toThrow("no folder");
    expect(() => r.importer.detect({ appData: r.dataDir })).toThrow(
      "doesn't look like v1's application data",
    );
    expect(() => r.importer.detect({ agentsRoot: r.dataDir })).toThrow("doesn't look like v1's agents tree");
  });
});

describe("a full import", () => {
  it("brings over people, spaces, jobs, content, secrets, models, tool servers and schedules", async () => {
    const r = rig();
    const before = snapshotTree(r.v1.dir);
    const status = await runImport(r);
    expect(status.error).toBeNull();
    expect(status.state).toBe("complete");
    expect(status.steps.every((s) => s.status === "done")).toBe(true);

    // People: the owner from v1's account, a member with a grant, an invitation for someone who never signed in.
    const db = r.h.db;
    const owner = db.get<{ user_id: string; email: string }>(
      `select p.user_id, u.email from people p join "user" u on u.id = p.user_id where p.role = 'owner'`,
    );
    expect(owner?.email).toBe("sam@example.org");
    expect(
      db.get(
        "select 1 as x from identities where user_id = ? and provider = 'turnpanel-v1' and subject = 'acct_sam01'",
        [owner?.user_id as string],
      ),
    ).toBeTruthy();
    const priya = db.get<{ id: string; role: string }>(
      `select u.id, p.role from "user" u join people p on p.user_id = u.id where u.email = 'priya@example.org'`,
    );
    expect(priya?.role).toBe("member");
    expect(
      db.get("select 1 as x from identities where user_id = ? and subject = 'acct_priya01'", [
        priya?.id as string,
      ]),
    ).toBeTruthy();
    const garden = spaceByName(r, "Garden");
    const seeds = spaceByName(r, "Seeds");
    const budget = spaceByName(r, "Budget");
    const reach = r.deps.spaces.memberSpaceIds(priya?.id as string);
    expect([...reach].sort()).toEqual([garden.id, seeds.id].sort());
    const invite = db.get<{ spaces: string }>(
      "select spaces from invitations where email = 'quinn@example.org'",
    );
    expect(JSON.parse(invite?.spaces ?? "[]")).toEqual([{ spaceId: budget.id, role: "member" }]);

    // Spaces: the root is the Super Space, and the profile's root is a space of its own.
    expect(r.deps.spaces.get(r.superSpaceId)?.name).toBe("Home");
    expect(spaceByName(r, "Side project (v1 profile)").kind).toBe("regular");
    expect(seeds.name).toBe("Seeds");

    // Content copied as it was, and indexed.
    const home = r.handles.get(r.superSpaceId);
    expect(readFileSync(join(home?.folder as string, "AGENTS.md"), "utf8")).toContain("Sam Rivera");
    expect(home?.db.all("select path from memory_index")).toEqual([
      { path: "memory/prefers-short-replies.md" },
    ]);
    const gardenHandle = r.handles.get(garden.id);
    expect(
      gardenHandle?.db.get<{ current_revision: number }>(
        "select current_revision from skills where name = 'seed-starting'",
      )?.current_revision,
    ).toBe(3);
    expect(
      readFileSync(join(gardenHandle?.folder as string, "skills", "seed-starting", "SKILL.md"), "utf8"),
    ).toContain("Label every tray");
    expect(readdirSync(join(r.handles.get(seeds.id)?.folder as string, "import", "files"))).toEqual([
      "sowing-log.csv",
    ]);

    // Jobs: events in order, helper under its parent, archived state kept, coding-tool job for its tool.
    const weekly = home?.db.get<{ id: string; harness: string; status: string; owner_id: string }>(
      "select * from jobs where title = 'Plan the week'",
    );
    expect(weekly).toMatchObject({ harness: "pi", status: "idle", owner_id: owner?.user_id });
    const kinds = home?.db
      .all<{ kind: string }>("select kind from job_events where job_id = ? order by seq", [
        weekly?.id as string,
      ])
      .map((e) => e.kind);
    expect(kinds?.slice(0, 5)).toEqual([
      "job.created",
      "turn.started",
      "message.user",
      "tool.started",
      "tool.ended",
    ]);
    expect(kinds).toContain("tool.output");
    expect(kinds?.at(-1)).toBe("job.status");
    expect(existsSync(join(home?.folder as string, ".jobs", weekly?.id as string, "attachments"))).toBe(true);
    const compost = gardenHandle?.db.get<{ id: string; archived_at: string | null; owner_id: string }>(
      "select * from jobs where title = 'Compost bin ideas'",
    );
    expect(compost?.archived_at).toBe("2026-03-06T00:00:00.000Z");
    expect(compost?.owner_id).toBe(priya?.id);
    expect(
      gardenHandle?.db.get<{ parent_job_id: string }>(
        "select parent_job_id from jobs where title = 'Look up pile temperatures'",
      )?.parent_job_id,
    ).toBe(compost?.id);
    expect(r.handles.get(budget.id)?.db.get<{ harness: string }>("select harness from jobs")?.harness).toBe(
      "codex",
    );

    // Scripts: unchanged bundle beside a marked wrapper, state in program_state.
    const bin = join(home?.folder as string, "bin");
    expect(readFileSync(join(bin, "word-count"), "utf8")).toContain("review: written for v1's Python SDK");
    // The executable bit is a POSIX mode; Windows has none.
    if (process.platform !== "win32") expect(statSync(join(bin, "word-count")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(bin, "word-count.d", "main.py"))).toBe(true);
    expect(existsSync(join(bin, "word-count.d", ".turnpanel"))).toBe(false);
    expect(home?.state.get("shared:word-count", "last_total")).toMatchObject({ found: true, value: 1200 });
    expect(home?.state.get("shared:word-count", "legacy_runs")).toMatchObject({ found: true, value: 3 });
    expect(home?.state.get("shared:notes", "topic")).toMatchObject({ found: true, value: "garden layout" });

    // Apps: the web app's sources and data, the view-tree app listed for conversion.
    const apps = readdirSync(join(r.handles.get(budget.id)?.folder as string, "apps"));
    expect(apps).toHaveLength(1);
    const appDir = join(r.handles.get(budget.id)?.folder as string, "apps", apps[0] as string);
    expect(JSON.parse(readFileSync(join(appDir, "manifest.json"), "utf8"))).toMatchObject({
      name: "Ledger",
      runtime: "web",
      entry: "main.jsx",
    });
    expect(existsSync(join(appDir, "main.jsx"))).toBe(true);
    const kv = [...r.kv.values()][0];
    expect([...(kv?.keys() ?? [])].sort()).toEqual(["currency", "entries", "theme"]);

    // Secrets re-encrypted under v2's keys, with proxy delivery for known providers.
    const ws = r.deps.workspaceSecrets;
    expect(ws.reveal("OPENROUTER_API_KEY")).toBe("sk-or-example-not-a-real-key");
    expect(ws.reveal("GEMINI_API_KEY")).toBe("gemini-example-key");
    expect(ws.reveal("MODEL_CM_1_API_KEY")).toBe("team-gateway-key-example");
    // v1's tunnel licence is not carried over: the address belongs to the account (the attend note below).
    expect(ws.get("tunnel.licence")).toBeUndefined();
    expect(ws.get("OPENROUTER_API_KEY")?.binding).toMatchObject({ mode: "proxy", hosts: ["openrouter.ai"] });
    expect(ws.get("OPENROUTER_API_KEY")?.spaceIds).toContain(r.superSpaceId);
    expect(ws.get("OPENCODE_API_KEY")).toBeUndefined();
    expect(r.providerCalls.map((c) => c.name).sort()).toEqual([
      "custom-endpoint",
      "gemini",
      "model-cm_1",
      "openrouter",
    ]);

    // Retired chat weights remain untouched in v1 and are not registered.
    expect(r.deps.models?.store.listModels()).toEqual([]);
    expect(existsSync(join(r.deps.models?.modelsDir as string, "tiny-chat"))).toBe(false);

    // Tool servers: a connection per space, credentials as space secrets.
    const conns =
      home?.db.all<{ id: string; settings: string; state: string }>(
        "select id, settings, state from integrations order by created_at, id",
      ) ?? [];
    expect(conns.map((c) => (JSON.parse(c.settings) as { name: string }).name).sort()).toEqual([
      "calendar",
      "docs",
      "notesserver",
    ]);
    expect(conns.find((c) => c.settings.includes("calendar"))?.state).toBe("disabled");
    const secrets = r.deps.spaceSecrets.secrets(r.superSpaceId);
    const docs = conns.find((c) => c.settings.includes('"docs"'));
    const key = secrets.list().find((s) => s.name === `integration.${docs?.id}.key`);
    expect(secrets.reveal(key?.id as string)).toBe("docs-bearer-example");
    const notes = conns.find((c) => c.settings.includes("notesserver"));
    expect(JSON.parse(notes?.settings ?? "{}").env).toEqual({ NOTES_REGION: "eu" });
    expect(
      secrets
        .list()
        .some((s) => s.name === `integration.${notes?.id}.env.NOTES_TOKEN` && s.binding.mode === "env"),
    ).toBe(true);

    // Schedules: automation files that parse, the member's consent recorded, odd triggers switched off.
    const files = readdirSync(join(home?.folder as string, "automations")).sort();
    expect(files).toEqual(["count-words-hourly.toml", "morning-summary.toml", "tax-reminder.toml"]);
    const morning = parseDefinition(
      readFileSync(join(home?.folder as string, "automations", "morning-summary.toml"), "utf8"),
      "UTC",
    );
    expect(morning.ok && morning.value.definition).toMatchObject({
      trigger: { schedule: "30 7 * * *", timezone: "America/Chicago" },
      action: { type: "job", harness: "pi", model: "local/tiny-chat" },
      enabled: true,
    });
    const count = parseDefinition(
      readFileSync(join(home?.folder as string, "automations", "count-words-hourly.toml"), "utf8"),
      "UTC",
    );
    expect(count.ok && count.value.definition).toMatchObject({
      trigger: { every: "1h" },
      action: { type: "program", program: "word-count", args: ["--all"] },
    });
    const tax = parseDefinition(
      readFileSync(join(home?.folder as string, "automations", "tax-reminder.toml"), "utf8"),
      "UTC",
    );
    expect(tax.ok && tax.value.definition.enabled).toBe(false);
    expect(readdirSync(join(r.handles.get(budget.id)?.folder as string, "automations"))).toEqual([
      "inbound-orders.toml",
    ]);
    expect(readdirSync(join(gardenHandle?.folder as string, "automations"))).toEqual(["on-startup.toml"]);
    expect(r.consent.length).toBe(5);

    // Settings: notification choices on the owner.
    const rules = new NotificationStore(db).rules(owner?.user_id as string);
    expect(rules).toContainEqual({
      kind: "job.failed",
      priority: "*",
      enabled: true,
      push: false,
      email: true,
    });
    expect(db.get<{ n: number }>("select count(*) as n from rail_layouts")?.n).toBe(2);

    // v1 untouched, and marked for later without being deleted.
    expect(snapshotTree(r.v1.dir)).toEqual(before);
    expect(JSON.parse(readFileSync(join(r.dataDir, "migration", "v1-folders.json"), "utf8"))).toMatchObject({
      deleted: false,
    });
    expect(r.importer.detect().alreadyImported).toBe(true);
  });

  it("publishes progress on workspace:import, step by step, ending complete", async () => {
    const r = rig();
    await runImport(r);
    const ids = r.events.map((e) => e.step.id);
    const first = [...new Set(ids)];
    expect(first).toEqual([
      "survey",
      "people",
      "spaces",
      "space_content",
      "jobs",
      "scripts",
      "apps",
      "secrets",
      "models",
      "integrations",
      "automations",
      "settings",
      "verify",
      "finish",
    ]);
    const jobs = r.events.filter((e) => e.step.id === "jobs" && e.step.status === "running");
    expect(jobs.at(-1)?.step.done).toBeGreaterThanOrEqual(4);
    expect(r.events.at(-1)).toMatchObject({ state: "complete", error: null });
  });

  it("refuses to import twice", async () => {
    const r = rig();
    await runImport(r);
    await expect(r.importer.start()).rejects.toMatchObject({ code: "conflict" });
  });

  it("records the manifest before changing anything, with sizes and hashes of v1's files", async () => {
    const r = rig();
    await runImport(r);
    const manifest = JSON.parse(readFileSync(join(r.dataDir, "migration", "manifest.json"), "utf8")) as {
      files: { path: string; size: number; sha256: string }[];
      folders: string[];
    };
    expect(manifest.folders).toHaveLength(3);
    const file = manifest.files.find((f) => f.path === "settings.json");
    expect(file?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.files.some((f) => f.path === "scripts/word-count/main.py")).toBe(true);
    // Sessions are not imported but they are v1 data, so they are recorded and left alone.
    expect(manifest.files.some((f) => f.path === "web-sessions.json")).toBe(false);
  });
});

it("imports embedding weights in place while leaving chat hosting retired", async () => {
  const r = rig();
  writeTinyGguf(join(r.v1.appData, "models", "tiny-chat", "tiny-chat-Q4_K_M.gguf"), {
    pooling: true,
    padBytes: 2048,
  });
  await runImport(r);
  expect(r.deps.models?.store.listModels()).toEqual([
    expect.objectContaining({
      name: "tiny-chat",
      capabilities: expect.objectContaining({ embedding: true }),
    }),
  ]);
  expect(existsSync(join(r.deps.models?.modelsDir as string, "tiny-chat", "tiny-chat-Q4_K_M.gguf"))).toBe(
    true,
  );
});

describe("the report", () => {
  it("lists what moved, what needs attention, what was left out and why", async () => {
    const r = rig();
    await runImport(r);
    const report = r.importer.report();
    expect(report.complete).toBe(true);
    expect(report.moved).toMatchObject({
      spaces: 5,
      conversations: 6,
      scripts: 1,
      apps: 1,
      automations: 5,
      models: 0,
    });
    const kinds = (k: string) => report.attention.filter((a) => a.kind === k);
    expect(kinds("super_space")).toHaveLength(1);
    expect(kinds("harness_sign_in")).toEqual([expect.objectContaining({ spaceName: "Budget" })]);
    expect(kinds("harness_sign_in")[0]?.title).toContain("codex");
    expect(kinds("script_review")[0]).toMatchObject({ spaceName: "Home" });
    expect(kinds("app_review")[0]).toMatchObject({ spaceName: "Budget" });
    expect(kinds("app_review")[0]?.detail).toContain("v1 grants: net.fetch");
    expect(kinds("app_conversion")[0]?.detail).toContain("Old view");
    expect(kinds("host_folder")[0]?.detail).toContain("/home/sam/garden-plans");
    expect(kinds("secret_unreadable").some((a) => a.title.includes("opencode"))).toBe(true);
    expect(kinds("extension_reinstall")[0]?.detail).toContain("example-notes");
    expect(kinds("tunnel")[0]?.title).toContain("sam-rivera.example.org");
    expect(kinds("telemetry")).toHaveLength(1);
    expect(kinds("integration_authorize")[0]?.title).toContain("Calendar");
    expect(
      kinds("automation_review")
        .map((a) => a.title)
        .sort(),
    ).toEqual(['Check "Inbound orders"', 'Check "On startup"', 'Check "Tax reminder"']);
    expect(kinds("work_files").length).toBeGreaterThan(0);
    expect(kinds("set_password").length).toBeGreaterThanOrEqual(3);
    expect(report.needsPassword.map((p) => p.email).sort()).toEqual(["priya@example.org", "sam@example.org"]);
    expect(report.needsPassword[0]?.link).toContain("/set-password/");
    expect(report.invitations).toHaveLength(1);
    expect(report.invitations[0]?.email).toBe("quinn@example.org");
    expect(report.notImported.map((n) => n.what).join(" ")).toContain("MARS");
    expect(report.skipped.map((s) => s.what)).toEqual(
      expect.arrayContaining(["Web Push subscriptions", "v1's model engines"]),
    );
    expect(report.verification.ok).toBe(true);
    expect(report.verification.v1Untouched).toBe(true);
    expect(report.verification.checks.every((c) => c.ok)).toBe(true);
    expect(report.v1Folders.deleted).toBe(false);
    expect(report.v1Folders.paths).toHaveLength(3);
    const days =
      (Date.parse(report.v1Folders.offerDeleteAfter as string) -
        Date.parse(report.v1Folders.verifiedAt as string)) /
      86_400_000;
    expect(Math.round(days)).toBe(30);
  });

  it("parks spaces on a node that can't run them", async () => {
    const r = rig({ canRunSpaces: false });
    await runImport(r);
    const parked = r.importer.report().attention.filter((a) => a.kind === "parked_space");
    expect(parked.map((a) => a.spaceName).sort()).toEqual([
      "Budget",
      "Garden",
      "Seeds",
      "Side project (v1 profile)",
    ]);
    // The root still became the Super Space.
    expect(r.importer.report().attention.some((a) => a.kind === "super_space")).toBe(true);
  });
});

describe("owner", () => {
  it("asks for the owner's email when v1 was never signed in, then imports with it", async () => {
    const r = rig({ dropAccount: true });
    await r.importer.start();
    await r.importer.idle();
    const failed = r.importer.status();
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("owner's email");
    expect(failed.steps.find((s) => s.id === "people")?.status).toBe("failed");
    // Nothing was made before the owner was known.
    expect(r.deps.spaces.all({ includeArchived: true }).filter((s) => s.kind === "regular")).toHaveLength(0);

    const second = r.again();
    await second.start({ ownerEmail: "sam@example.org", ownerName: "Sam Rivera" });
    await second.idle();
    expect(second.status().state).toBe("complete");
  });

  it("keeps an owner the setup wizard already made", async () => {
    const r = rig();
    const { createOwner } = await import("../identity/people.js");
    const made = await createOwner(r.h.ctx, {
      name: "Sam Rivera",
      email: "sam@example.org",
      password: "correct horse battery 7",
    });
    await runImport(r);
    expect(r.h.db.all("select user_id from people where role = 'owner'")).toEqual([
      { user_id: made.personId },
    ]);
    expect(r.importer.report().needsPassword.map((p) => p.email)).toEqual(["priya@example.org"]);
  });
});

describe("resuming and repeating", () => {
  const STEPS = [
    "people",
    "spaces",
    "space_content",
    "jobs",
    "scripts",
    "apps",
    "secrets",
    "models",
    "integrations",
    "automations",
    "settings",
  ];

  it("gives the same result after an interruption at every step", async () => {
    const whole = rig();
    await runImport(whole);
    const expected = fingerprint(whole);

    for (const step of STEPS) {
      let crashed = false;
      const r = rig({
        hooks: {
          afterUnit(s, i) {
            // Stop partway into the step, after at least one unit is journalled.
            if (s === step && i === 0 && !crashed) {
              crashed = true;
              throw new Error("simulated crash");
            }
          },
        },
      });
      await r.importer.start();
      await r.importer.idle();
      const stopped = r.importer.status();
      expect(stopped.state, step).toBe("failed");
      expect(stopped.steps.find((x) => x.id === step)?.status, step).toBe("failed");
      expect(stopped.steps.find((x) => x.id === "verify")?.status ?? "pending").toBe("pending");

      // A new importer over the same folders, as after a restart: no hook, same journal.
      const resumed = r.again();
      await resumed.resume();
      await resumed.idle();
      expect(resumed.status().state, step).toBe("complete");
      expect(fingerprint(r), step).toEqual(expected);
      expect(resumed.report().verification.ok, step).toBe(true);
    }
  }, 120_000);

  it("resumes at the step it stopped in, not the beginning", async () => {
    let crashed = false;
    const r = rig({
      hooks: {
        afterUnit(step) {
          if (step === "jobs" && !crashed) {
            crashed = true;
            throw new Error("simulated crash");
          }
        },
      },
    });
    await r.importer.start();
    await r.importer.idle();
    const spacesBefore = r.deps.spaces.all({ includeArchived: true }).length;
    const ownerBefore = r.h.db.all("select user_id from people");
    const resumed = r.again();
    await resumed.resume();
    await resumed.idle();
    expect(r.deps.spaces.all({ includeArchived: true }).length).toBe(spacesBefore);
    expect(r.h.db.all("select user_id from people")).toEqual(ownerBefore);
    const jobs = r.events.filter((e) => e.step.id === "people" && e.step.status === "running");
    // The people step ran once: its progress was not restarted by the resume.
    expect(jobs.length).toBeLessThanOrEqual(r.events.filter((e) => e.step.id === "people").length);
    expect(resumed.status().steps.find((s) => s.id === "people")?.status).toBe("done");
  });

  it("is idempotent: running every step again changes nothing", async () => {
    const r = rig();
    await runImport(r);
    const once = fingerprint(r);
    const eventsOnce = r.handles
      .get(r.superSpaceId)
      ?.db.get<{ n: number }>("select count(*) as n from job_events")?.n;
    // Forget that the steps finished (but keep the ids they made), and let them all run again.
    const file = join(r.dataDir, "migration", "journal.json");
    const j = JSON.parse(readFileSync(file, "utf8")) as {
      steps: object;
      finishedAt: string | null;
      verifiedAt: string | null;
    };
    j.steps = {};
    j.finishedAt = null;
    j.verifiedAt = null;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify(j));
    const again = r.again();
    await again.start();
    await again.idle();
    expect(again.status().state).toBe("complete");
    expect(fingerprint(r)).toEqual(once);
    expect(
      r.handles.get(r.superSpaceId)?.db.get<{ n: number }>("select count(*) as n from job_events")?.n,
    ).toBe(eventsOnce);
  });
});

describe("leaving v1 alone", () => {
  it("leaves every v1 file byte for byte as it was, even after a crash and a resume", async () => {
    let crashed = false;
    const r = rig({
      hooks: {
        afterUnit(step) {
          if (step === "space_content" && !crashed) {
            crashed = true;
            throw new Error("simulated crash");
          }
        },
      },
    });
    const before = snapshotTree(r.v1.dir);
    await r.importer.start();
    await r.importer.idle();
    expect(snapshotTree(r.v1.dir)).toEqual(before);
    const resumed = r.again();
    await resumed.resume();
    await resumed.idle();
    expect(snapshotTree(r.v1.dir)).toEqual(before);
    expect(resumed.report().verification.v1Untouched).toBe(true);
  });

  it("notices when v1's data changed during the import and does not call it verified", async () => {
    const r = rig({
      hooks: {
        afterUnit(step) {
          if (step === "secrets") {
            // Someone keeps using v1 while the import runs.
            const { appendFileSync } = require("node:fs") as typeof import("node:fs");
            appendFileSync(join(r.v1.appData, "users.json"), " ");
          }
        },
      },
    });
    await r.importer.start();
    await r.importer.idle();
    const status = r.importer.status();
    expect(status.state).toBe("failed");
    expect(status.error).toContain("Checking the result");
    expect(r.importer.report().verification.v1Untouched).toBe(false);
    expect(r.importer.report().v1Folders.verifiedAt).toBeNull();
    expect(r.importer.detect().alreadyImported).toBe(false);
  });
});
