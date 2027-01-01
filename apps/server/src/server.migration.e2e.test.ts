import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { migrationTools, Principal } from "@turnpanel/api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AutomationService } from "./automations/service.js";
import { buildGuestBinary, findGo } from "./runtime/guest-test-binary.js";
import { HostProcessRuntime } from "./runtime/host-process-runtime.js";
import { LineHarness } from "./testing/line-harness.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Space migration through the registry (space-migration.md §9), on the host-process runtime with the real guest
 * agent in host mode: VM to container, VM to local and local to VM. Needs Go to build the agent.
 */

vi.setConfig({ testTimeout: 90_000 });

const go = findGo();
const harness = new LineHarness("pi", ["cat"]);

/** Reports containers too, so a container target can be made; the agent runs on the host either way. */
class ContainerCapableRuntime extends HostProcessRuntime {
  override capabilities() {
    return { ...super.capabilities(), containers: true };
  }
}

let owner: OwnerServer;
let runtime: ContainerCapableRuntime;
let runtimeDir = "";
let ownerUser = "";
let priyaId = "";
let alpha = "";

type View = migrationTools.MigrationView;
type Plan = migrationTools.MigrationPlan;

const status = async (id: string) => (await owner.tool<{ status: string }>("spaces.get", {}, id)).body.status;
const running = (id: string) =>
  waitFor(async () => (await status(id)) === "running", 30_000, "the space to run");

/** Where a VM space's folders are on this runtime: the host-mode agent's root. */
const vmPath = (spaceId: string, path: string) =>
  path.startsWith("/space")
    ? join(owner.dataDir, "spaces", spaceId, "folder", path.slice("/space".length))
    : join(runtimeDir, spaceId, path.slice(1));
const localPath = (spaceId: string, path: string) =>
  path.startsWith("/space")
    ? join(owner.dataDir, "spaces", spaceId, "folder", path.slice("/space".length))
    : join(owner.dataDir, "spaces", spaceId, path.slice(1));

const archivedAt = (id: string) =>
  owner.server.cluster.get<{ archived_at: string | null }>("select archived_at from spaces where id = ?", [
    id,
  ])?.archived_at;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** Starts a job and waits for its turn to end, so none is left running when the server stops. */
async function runJob(space: string, text: string): Promise<number> {
  const job = await owner.tool<{ id: string }>("jobs.start", { message: { text } }, space);
  if (job.status !== 200) return job.status;
  await waitFor(
    async () =>
      (await owner.tool<{ job: { status: string } }>("jobs.get", { jobId: job.body.id }, space)).body.job
        .status === "idle",
    20_000,
    "the job to finish",
  );
  return job.status;
}

async function migrate(source: string, input: unknown): Promise<View> {
  const started = await owner.tool<{ migrationId: string; spaceId: string; code?: string; message?: string }>(
    "space.migrate",
    input,
    source,
  );
  expect(started.status, started.body.message).toBe(200);
  return owner.server.migrations.settled(started.body.migrationId);
}

describe.skipIf(!go)("migrating a space into a new one", () => {
  beforeAll(async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "tp-migration-")));
    runtimeDir = join(dataDir, "runtime");
    runtime = new ContainerCapableRuntime({
      baseDir: runtimeDir,
      guestBinary: buildGuestBinary(go as string, mkdtempSync(join(tmpdir(), "tp-guest-bin-"))),
    });
    owner = await startOwnerServer({
      dataDir,
      server: { runtime, adapters: () => new Map([["pi", harness]]) },
    });
    alpha = (await owner.tool<{ id: string }>("spaces.create", { name: "Alpha", runtime: "vm" })).body.id;
    await running(alpha);

    const invite = await owner.tool<{ link: string; personId?: string }>("people.invite", {
      email: "priya@example.org",
      role: "member",
      spaces: [{ spaceId: alpha, role: "member" }],
    });
    const token =
      new URL(invite.body.link, "http://x").searchParams.get("token") ?? invite.body.link.split("/").pop();
    await owner.api("/api/v1/invitations/accept", {
      token,
      name: "Priya Shah",
      password: "marigold-harbour-77-lamp",
    });
    const people = owner.server.cluster.all<{ user_id: string; short_id: string; email: string }>(
      `select p.user_id, p.short_id, u.email from people p join "user" u on u.id = p.user_id`,
    );
    ownerUser = `m-${people.find((p) => p.email === "sam@example.org")?.short_id}`;
    priyaId = people.find((p) => p.email === "priya@example.org")?.user_id as string;

    // What Alpha holds.
    put(vmPath(alpha, "/space/notes/plan.md"), "the plan");
    put(vmPath(alpha, "/space/.system/cache.bin"), "TurnPanel's own");
    put(vmPath(alpha, "/space/.pi/sessions/job.jsonl"), "{}");
    put(vmPath(alpha, "/work/app/index.js"), "console.log(1)");
    put(vmPath(alpha, "/work/app/node_modules/dep/index.js"), "module.exports = 1");
    // A repository with a linked worktree, as the space sees them: its gitdir files name /work paths.
    const work = vmPath(alpha, "/work");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    mkdirSync(join(work, "repo"), { recursive: true });
    git(join(work, "repo"), "init", "-q", "-b", "main");
    git(
      join(work, "repo"),
      "-c",
      "user.name=Sam",
      "-c",
      "user.email=sam@example.org",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "start",
    );
    git(join(work, "repo"), "worktree", "add", "-q", "-b", "feature", join(work, "feature"));
    writeFileSync(join(work, "repo/.git/worktrees/feature/gitdir"), "/work/feature/.git\n");
    writeFileSync(join(work, "feature/.git"), "gitdir: /work/repo/.git/worktrees/feature\n");
    const home = (p: string) => vmPath(alpha, `/home/${ownerUser}/${p}`);
    put(home("notes.txt"), "mine");
    put(home(".codex/auth.json"), '{"token":"t"}');
    put(home(".codex/sessions/one.jsonl"), "{}");
    put(home(".claude/projects/p/s.jsonl"), "{}");
    put(home(".turnpanel-login/state"), "x");
    put(home(".cache/big"), "cache");
    expect(
      (await owner.tool("space.settings.set", { description: "Field notes", idleTimeoutMinutes: 30 }, alpha))
        .status,
    ).toBe(200);
    expect(
      (
        await owner.tool(
          "secrets.set",
          {
            name: "API_TOKEN",
            owner: "space",
            value: "s3cret-value",
            binding: { mode: "env", env: "API_TOKEN" },
          },
          alpha,
        )
      ).status,
    ).toBe(200);
    const made = await owner.tool(
      "automations.create",
      {
        file: "weekly",
        definition: {
          name: "Weekly sync",
          trigger: { schedule: "0 8 * * MON", timezone: "America/Chicago" },
          action: { type: "program", program: "sync", args: [] },
          run: { as: "space" },
        },
      },
      alpha,
    );
    expect(made.status).toBe(200);
    owner.server.spaces
      .get(alpha)
      .db.run(
        "insert into program_state (namespace, key, value, updated_at) values ('shared:sync', 'last', '\"monday\"', '2026-11-01T00:00:00Z')",
      );
    const job = await owner.tool<{ id: string }>("jobs.start", { message: { text: "hello" } }, alpha);
    expect(job.status).toBe(200);
    await waitFor(
      async () =>
        (await owner.tool<{ job: { status: string } }>("jobs.get", { jobId: job.body.id }, alpha)).body.job
          .status === "idle",
      20_000,
      "the job to finish",
    );
  }, 120_000);

  afterAll(async () => {
    await owner?.server.stop();
  });

  it("plans what comes along and what stays behind, changing nothing", async () => {
    const plan = await owner.tool<Plan>(
      "space.migrate.plan",
      { target: { name: "Beta", runtime: "container" }, options: {} },
      alpha,
    );
    expect(plan.status).toBe(200);
    const rows = Object.fromEntries(plan.body.comesAlong.map((r) => [r.id, r]));
    expect(rows.work?.detail).toMatch(/stay behind/);
    expect(plan.body.bytes.rebuildable).toBeGreaterThan(0);
    expect(plan.body.homes.map((h) => h.personId)).toHaveLength(1);
    expect(plan.body.staysBehind.find((r) => r.id === "jobs")?.detail).toMatch(/1 job stay in Alpha/);
    expect(plan.body.bytes.fits).toBe(true);
    const spaces = await owner.tool<{ items: { name: string }[] }>("spaces.list", {});
    expect(spaces.body.items.map((s) => s.name)).not.toContain("Beta");
  });

  it("plans a container when the target names no runtime, as spaces.create would make", async () => {
    const plan = await owner.tool<Plan>(
      "space.migrate.plan",
      { target: { name: "Beta" }, options: {} },
      alpha,
    );
    expect(plan.status).toBe(200);
    expect(plan.body.target.runtime).toBe("container");
  });

  it("copies a VM space into a container: files, settings, secrets, state, automations turned off; jobs stay", async () => {
    const done = await migrate(alpha, {
      target: { name: "Beta", runtime: "container" },
      options: { leaveOutRebuildable: true },
    });
    expect(done.state, done.error ?? "").toBe("done");
    const beta = done.targetSpaceId as string;
    const at = (p: string) => vmPath(beta, p);

    expect(readFileSync(at("/space/notes/plan.md"), "utf8")).toBe("the plan");
    expect(existsSync(at("/space/.system/cache.bin"))).toBe(false);
    expect(existsSync(at("/space/.pi/sessions/job.jsonl"))).toBe(false);
    expect(readFileSync(at("/work/app/index.js"), "utf8")).toBe("console.log(1)");
    expect(existsSync(at("/work/app/node_modules"))).toBe(false);
    // A member's file in the old space is in that member's home in the new one.
    expect(readFileSync(at(`/home/${ownerUser}/notes.txt`), "utf8")).toBe("mine");
    for (const left of [
      ".codex/auth.json",
      ".codex/sessions",
      ".claude/projects",
      ".turnpanel-login",
      ".cache",
    ])
      expect(existsSync(at(`/home/${ownerUser}/${left}`)), left).toBe(false);

    const settings = await owner.tool<{
      description: string;
      idleTimeoutMinutes: number;
      migratedFrom: migrationTools.MigratedFrom | null;
    }>("space.settings.get", {}, beta);
    expect(settings.body).toMatchObject({ description: "Field notes", idleTimeoutMinutes: 30 });
    expect(settings.body.migratedFrom).toMatchObject({ spaceId: alpha, name: "Alpha" });
    const old = await owner.tool<{ migratedTo: migrationTools.MigratedTo | null }>(
      "space.settings.get",
      {},
      alpha,
    );
    expect(old.body.migratedTo).toMatchObject({ spaceId: beta, name: "Beta" });

    const secrets = await owner.tool<{ items: { name: string }[] }>("secrets.list", {}, beta);
    expect(secrets.body.items.map((s) => s.name)).toContain("API_TOKEN");
    expect(
      owner.server.spaces.get(beta).db.get("select value from program_state where key = 'last'"),
    ).toEqual({
      value: '"monday"',
    });

    const automations = await owner.tool<{ items: { file: string; enabled: boolean }[] }>(
      "automations.list",
      {},
      beta,
    );
    expect(automations.body.items).toMatchObject([{ file: "weekly.toml", enabled: false }]);
    const before = await owner.tool<{ items: { enabled: boolean }[] }>("automations.list", {}, alpha);
    expect(before.body.items).toMatchObject([{ enabled: true }]);

    const jobs = await owner.tool<{ items: unknown[] }>("jobs.list", {}, beta);
    expect(jobs.body.items).toHaveLength(0);
    // Priya was a member of Alpha and is one of Beta now, with her role.
    const members = await owner.tool<{ items: { personId: string; role: string }[] }>(
      "space.members.list",
      {},
      beta,
    );
    expect(members.body.items).toContainEqual(expect.objectContaining({ personId: priyaId, role: "member" }));
    // Recorded in both spaces.
    for (const space of [alpha, beta]) {
      const events = await owner.tool<{ items: { action: string }[] }>("audit.query", {
        action: "space.migration_finished",
        space,
      });
      expect(events.status).toBe(200);
      expect(events.body.items.length, space).toBeGreaterThan(0);
    }
  });

  it("switches a VM space to a container: the same name, everything handed over, the VM archived last", async () => {
    const vm = (
      await owner.tool<{ id: string }>("spaces.create", { name: "Gamma", icon: "G", runtime: "vm" })
    ).body.id;
    await running(vm);
    put(vmPath(vm, "/space/skills/brief/SKILL.md"), "# Brief");
    const payload = Buffer.alloc(4 * 1024 * 1024 + 317);
    for (let offset = 0; offset + 4 < payload.length; offset += 4096) payload.writeUInt32LE(offset, offset);
    writeFileSync(vmPath(vm, "/work/atlas.bin"), payload);
    put(vmPath(vm, "/work/site/node_modules/dep/index.js"), "module.exports = 2");
    expect(
      (
        await owner.tool(
          "automations.create",
          {
            file: "daily",
            definition: {
              name: "Daily",
              trigger: { schedule: "0 9 * * *", timezone: "America/Chicago" },
              action: { type: "program", program: "sync", args: [] },
              run: { as: "space" },
            },
          },
          vm,
        )
      ).status,
    ).toBe(200);

    const input = {
      target: { name: "Gamma", icon: "G", runtime: "container" },
      options: { leaveOutRebuildable: false, handOver: true, archiveSource: true },
    };
    const locked = vmPath(vm, "/work/locked.txt");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // A switch that fails leaves the VM space running, unarchived, with its automation still on.
      put(locked, "can't be read");
      chmodSync(locked, 0o000);
      const failed = await migrate(vm, input);
      expect(failed.state).toBe("failed");
      expect((await owner.tool("space.migrate", input, vm)).status).toBe(409);
      expect(archivedAt(vm)).toBeNull();
      expect(await status(vm)).toBe("running");
      const still = await owner.tool<{ items: { enabled: boolean }[] }>("automations.list", {}, vm);
      expect(still.body.items).toMatchObject([{ enabled: true }]);
      expect(await runJob(vm, "still on the VM")).toBe(200);
      expect((await owner.tool("space.migrations.cancel", { migrationId: failed.id })).status).toBe(200);
      chmodSync(locked, 0o644);
    }

    const toggle = AutomationService.prototype.setEnabled;
    const handoff = vi.spyOn(AutomationService.prototype, "setEnabled").mockImplementation(function (
      this: AutomationService,
      ...args
    ) {
      if (args[1]) {
        handoff.mockRestore();
        throw new Error("synthetic failure enabling the target");
      }
      return toggle.apply(this, args);
    });
    try {
      const stopped = await migrate(vm, input);
      expect(stopped).toMatchObject({ state: "failed", error: "synthetic failure enabling the target" });
      expect(archivedAt(vm)).toBeNull();
      expect((await owner.tool("automations.list", {}, vm)).body).toMatchObject({
        items: [{ enabled: true }],
      });
      expect((await owner.tool("space.migrations.cancel", { migrationId: stopped.id })).status).toBe(200);
    } finally {
      handoff.mockRestore();
    }
    const done = await migrate(vm, input);
    expect(done.state, done.error ?? "").toBe("done");
    expect(done.options.archiveSource).toBe(true);
    const container = done.targetSpaceId as string;
    const made = await owner.tool<{ name: string; icon: string; sandbox: string; archivedAt: string | null }>(
      "spaces.get",
      {},
      container,
    );
    expect(container).not.toBe(vm);
    for (const id of [vm, container])
      expect(readFileSync(vmPath(id, "/work/atlas.bin")).equals(payload)).toBe(true);
    expect(made.body).toMatchObject({ name: "Gamma", icon: "G", sandbox: "container", archivedAt: null });
    expect(readFileSync(vmPath(container, "/space/skills/brief/SKILL.md"), "utf8")).toBe("# Brief");
    // Nothing needs rebuilding: the container runs the same Linux.
    expect(readFileSync(vmPath(container, "/work/site/node_modules/dep/index.js"), "utf8")).toBe(
      "module.exports = 2",
    );
    const automations = await owner.tool<{ items: { enabled: boolean }[] }>(
      "automations.list",
      {},
      container,
    );
    expect(automations.body.items).toMatchObject([{ enabled: true }]);
    // The VM space is archived, with its data kept.
    expect(archivedAt(vm)).toBeTruthy();
    expect(readFileSync(vmPath(vm, "/space/skills/brief/SKILL.md"), "utf8")).toBe("# Brief");
  });

  it("serializes concurrent starts, aborts a blocked writer and retries deletion safely", async () => {
    const boot = runtime.start.bind(runtime);
    const entered = Promise.withResolvers<void>();
    const start = vi.spyOn(runtime, "start").mockImplementationOnce(async (id) => {
      await boot(id);
      vi.spyOn(runtime.agent(id).pack, "write").mockImplementationOnce(async (_root, _pieces, signal) => {
        entered.resolve();
        return new Promise<never>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      });
    });
    const input = { target: { name: "Hazel", runtime: "container" }, options: { archiveSource: true } };
    const begin = () => owner.tool<{ migrationId: string; spaceId: string }>("space.migrate", input, alpha);
    try {
      const results = await Promise.all([begin(), begin()]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const success = results.find((r) => r.status === 200);
      if (!success) throw new Error("No target");
      const { migrationId, spaceId } = success.body;
      await entered.promise;
      const stop = vi.spyOn(runtime, "destroy").mockRejectedValueOnce(new Error("synthetic stop failure"));
      try {
        expect((await owner.tool("space.migrations.cancel", { migrationId })).status).toBe(409);
        expect((await owner.tool("space.migrations.retry", { migrationId })).status).toBe(409);
        expect((await begin()).status).toBe(409);
      } finally {
        stop.mockRestore();
      }
      expect((await owner.tool("space.migrations.cancel", { migrationId })).status).toBe(200);
      expect((await owner.tool("spaces.get", {}, spaceId)).status).toBe(404);
      expect(await runJob(alpha, "resumed")).toBe(200);
      expect(archivedAt(alpha)).toBeNull();
    } finally {
      start.mockRestore();
    }
  });

  it("binds the target before boot and retries a crashed boot without a second space", async () => {
    let crashed = "";
    const original = runtime.status.bind(runtime);
    const statusSpy = vi
      .spyOn(runtime, "status")
      .mockImplementation((id) => (id === crashed ? "crashed" : original(id)));
    const start = vi.spyOn(runtime, "start").mockImplementationOnce(async (id) => {
      crashed = id;
      throw new Error("synthetic boot failure");
    });
    try {
      const response = await owner.tool(
        "space.migrate",
        { target: { name: "Aspen", runtime: "container" } },
        alpha,
      );
      expect(response.status).not.toBe(200);
      const row = owner.server.cluster.get<{ id: string; state: string }>(
        "select id,state from space_migrations where to_space=?",
        [crashed],
      );
      expect(row?.state).toBe("failed");
      statusSpy.mockRestore();
      start.mockRestore();
      const migrationId = row?.id as string;
      expect((await owner.tool("space.migrations.retry", { migrationId })).status).toBe(200);
      expect(await owner.server.migrations.settled(migrationId)).toMatchObject({
        state: "done",
        targetSpaceId: crashed,
      });
    } finally {
      statusSpy.mockRestore();
      start.mockRestore();
    }
  });

  it("isolates staging, retains its id on failed unpack, and permits cleanup after admin loss", async () => {
    const cluster = owner.server.cluster;
    const starter = cluster.get<{ user_id: string }>("select user_id from people where role='owner'")
      ?.user_id as string;
    const principal = (personId: string): Principal => ({
      caller: "session",
      origin: "local",
      spaces: "all",
      personId,
    });
    const boot = runtime.start.bind(runtime);
    const start = vi.spyOn(runtime, "start").mockImplementationOnce(async (id) => {
      await boot(id);
      vi.spyOn(runtime.agent(id).pack, "write").mockRejectedValueOnce(new Error("synthetic unpack failure"));
    });
    const input = { target: { name: "Birch", runtime: "container" }, options: { archiveSource: true } };
    try {
      expect((await migrate(alpha, input)).state).toBe("failed");
      const row = cluster.get<{ id: string; to_space: string }>(
        "select id,to_space from space_migrations where from_space=? and state='failed'",
        [alpha],
      );
      if (!row) throw new Error("missing failed migration");
      const space = row.to_space;
      expect(
        cluster
          .all<{ detail: string }>(
            "explain query plan select started_by from space_migrations where to_space=? and state not in ('done','cancelled')",
            [space],
          )
          .some((r) => r.detail.includes("space_migrations_to_idx")),
      ).toBe(true);
      expect(space).toBeTruthy();
      const call = (p: Principal, tool: string) =>
        owner.server.registry.call({ principal: p, tool, space, input: {} });
      const listed = async (p: Principal) =>
        (
          (await owner.server.registry.call({ principal: p, tool: "spaces.list", input: {} })) as {
            items: { id: string }[];
          }
        ).items.some((s) => s.id === space);
      expect(await listed(principal(starter))).toBe(true);
      expect(await listed(principal(priyaId))).toBe(false);
      await expect(call(principal(priyaId), "spaces.get")).rejects.toMatchObject({ code: "not_found" });
      await expect(call(principal(starter), "jobs.list")).rejects.toMatchObject({ code: "not_found" });
      const service = { ...principal(starter), service: { id: "svc", launchId: "one" } };
      await expect(call(service, "spaces.get")).rejects.toMatchObject({ code: "not_found" });
      await expect(
        owner.server.registry.call({ principal: service, tool: "spaces.list", input: {} }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        call({ caller: "run", origin: "internal", spaces: [space] }, "jobs.list"),
      ).rejects.toThrow();
      cluster.run("update people set role='admin' where user_id=?", [priyaId]);
      expect(await listed(principal(priyaId))).toBe(false);
      await expect(call(principal(priyaId), "spaces.get")).rejects.toMatchObject({ code: "not_found" });
      await expect(
        owner.server.registry.call({
          principal: principal(priyaId),
          tool: "space.migrations.get",
          input: { migrationId: row.id },
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      cluster.run("update people set role='member' where user_id=?", [starter]);
      expect(await listed(principal(starter))).toBe(false);
      expect(await listed(principal(priyaId))).toBe(true);
      await expect(call(principal(priyaId), "jobs.list")).rejects.toMatchObject({ code: "not_found" });
      await owner.server.registry.call({
        principal: principal(priyaId),
        tool: "space.migrations.cancel",
        input: { migrationId: row.id },
      });
      expect(await listed(principal(priyaId))).toBe(false);
      expect(archivedAt(alpha)).toBeNull();
    } finally {
      start.mockRestore();
      cluster.run("update people set role='owner' where user_id=?", [starter]);
      cluster.run("update people set role='member' where user_id=?", [priyaId]);
    }
  });

  it("refuses to switch Computer, which can't be archived", async () => {
    const spaces = await owner.tool<{ items: { id: string; kind: string }[] }>("spaces.list", {});
    const computer = spaces.body.items.find((s) => s.kind === "super");
    if (!computer) return;
    const refused = await owner.tool<{ code: string }>(
      "space.migrate.plan",
      { target: { name: "Computer box", runtime: "container" }, options: { archiveSource: true } },
      computer.id,
    );
    expect(refused.status).toBe(409);
  });

  it("refuses a local target without the no-sandbox confirmation, and drops members who aren't admins", async () => {
    const refused = await owner.tool<{ code: string }>(
      "space.migrate",
      { target: { name: "Gamma", runtime: "host" }, options: {} },
      alpha,
    );
    expect(refused.status).toBe(400);
    const plan = await owner.tool<Plan>(
      "space.migrate.plan",
      { target: { name: "Gamma", runtime: "host" } },
      alpha,
    );
    expect(plan.body.notMembers.map((p) => p.personId)).toEqual([priyaId]);

    const done = await migrate(alpha, {
      target: { name: "Gamma", runtime: "host", hostRisksAccepted: true },
      options: { handOver: true, leaveOutRebuildable: false },
    });
    expect(done.state, done.error ?? "").toBe("done");
    const gamma = done.targetSpaceId as string;
    expect(readFileSync(localPath(gamma, "/work/app/node_modules/dep/index.js"), "utf8")).toBe(
      "module.exports = 1",
    );
    expect(readFileSync(localPath(gamma, `/home/${ownerUser}/notes.txt`), "utf8")).toBe("mine");
    expect(existsSync(localPath(gamma, `/home/${ownerUser}/.codex/auth.json`))).toBe(false);
    // /work is another path in a local space, so the worktree's gitdir files were repaired.
    expect(readFileSync(localPath(gamma, "/work/repo/.git/worktrees/feature/gitdir"), "utf8").trim()).toBe(
      `${localPath(gamma, "/work/feature")}/.git`,
    );
    expect(readFileSync(localPath(gamma, "/work/feature/.git"), "utf8").trim()).toBe(
      `gitdir: ${localPath(gamma, "/work/repo/.git/worktrees/feature")}`,
    );
    const members = await owner.tool<{ items: { personId: string }[] }>("space.members.list", {}, gamma);
    expect(members.body.items.map((m) => m.personId)).not.toContain(priyaId);
    // Handed over: off in Alpha, on in Gamma.
    const there = await owner.tool<{ items: { enabled: boolean }[] }>("automations.list", {}, gamma);
    expect(there.body.items).toMatchObject([{ enabled: true }]);
    const here = await owner.tool<{ items: { enabled: boolean }[] }>("automations.list", {}, alpha);
    expect(here.body.items).toMatchObject([{ enabled: false }]);
    // Back on for the tests that follow.
    const id = (await owner.tool<{ items: { id: string }[] }>("automations.list", {}, alpha)).body.items[0]
      ?.id;
    await owner.tool("automations.enable", { id, enabled: true }, alpha);
  });

  it("copies a local space into a VM", async () => {
    const local = (
      await owner.tool<{ id: string }>("spaces.create", {
        name: "Delta",
        runtime: "host",
        hostRisksAccepted: true,
      })
    ).body.id;
    put(localPath(local, "/work/readme.md"), "from the host");
    put(localPath(local, "/space/skills/hello/SKILL.md"), "---\nname: hello\ndescription: hi\n---\nHello");
    const done = await migrate(local, { target: { name: "Epsilon", runtime: "vm" } });
    expect(done.state, done.error ?? "").toBe("done");
    const epsilon = done.targetSpaceId as string;
    expect(readFileSync(vmPath(epsilon, "/work/readme.md"), "utf8")).toBe("from the host");
    expect(readFileSync(vmPath(epsilon, "/space/skills/hello/SKILL.md"), "utf8")).toContain("Hello");
  });

  it("refuses a plan that doesn't fit", async () => {
    const big = vmPath(alpha, "/work/huge.bin");
    writeFileSync(big, "");
    truncateSync(big, 2 * 2 ** 30);
    try {
      const plan = await owner.tool<Plan>(
        "space.migrate.plan",
        { target: { name: "Tiny", runtime: "vm", resources: { diskGiB: 1 } } },
        alpha,
      );
      expect(plan.body.bytes.fits).toBe(false);
      const refused = await owner.tool<{ code: string }>(
        "space.migrate",
        { target: { name: "Tiny", runtime: "vm", resources: { diskGiB: 1 } } },
        alpha,
      );
      expect(refused.body.code).toBe("conflict");
    } finally {
      writeFileSync(big, "");
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves the old space running and unchanged when it fails, and carries on with Retry",
    async () => {
      const obsolete = vmPath(alpha, "/space/obsolete.txt");
      put(obsolete, "only in first attempt");
      const locked = vmPath(alpha, "/work/locked.txt");
      put(locked, "can't be read");
      chmodSync(locked, 0o000);
      const failed = await migrate(alpha, { target: { name: "Zeta", runtime: "vm" } });
      expect(failed.state).toBe("failed");
      expect(failed.error).toBeTruthy();
      expect(await status(alpha)).toBe("running");
      expect(readFileSync(vmPath(alpha, "/work/app/index.js"), "utf8")).toBe("console.log(1)");
      // Alpha takes jobs again.
      expect(await runJob(alpha, "still here")).toBe(200);
      const zeta = failed.targetSpaceId as string;
      const chip = await owner.tool<{ migration: { state: string } | null }>("spaces.get", {}, zeta);
      expect(chip.body.migration?.state).toBe("failed");

      chmodSync(locked, 0o644);
      expect(readFileSync(vmPath(zeta, "/space/obsolete.txt"), "utf8")).toBe("only in first attempt");
      unlinkSync(obsolete);
      // Neither a failed stop nor failed storage removal may boot or publish a dirty target.
      for (const operation of ["destroy", "removeData"] as const) {
        const fault = vi
          .spyOn(runtime, operation)
          .mockRejectedValueOnce(new Error("synthetic cleanup failure"));
        const boot = vi.spyOn(runtime, "start");
        try {
          await owner.tool("space.migrations.retry", { migrationId: failed.id });
          expect((await owner.server.migrations.settled(failed.id)).state).toBe("failed");
          expect(fault).toHaveBeenCalled();
          expect(boot).not.toHaveBeenCalledWith(zeta);
          expect(archivedAt(alpha)).toBeNull();
          expect(readFileSync(vmPath(alpha, "/work/locked.txt"), "utf8")).toBe("can't be read");
        } finally {
          boot.mockRestore();
          fault.mockRestore();
        }
      }
      const retried = await owner.tool<View>("space.migrations.retry", { migrationId: failed.id });
      expect(retried.status).toBe(200);
      const done = await owner.server.migrations.settled(failed.id);
      expect(done.state, done.error ?? "").toBe("done");
      expect(done.targetSpaceId).toBe(zeta);
      expect(existsSync(vmPath(zeta, "/space/obsolete.txt"))).toBe(false);
      expect(readFileSync(vmPath(zeta, "/work/locked.txt"), "utf8")).toBe("can't be read");
      expect((await owner.tool<{ migration: unknown }>("spaces.get", {}, zeta)).body.migration).toBeNull();
    },
  );

  it.each(["creating", "pausing", "copying", "installing", "starting"] as const)(
    "carries on after a restart from %s",
    async (state) => {
      const first = await migrate(alpha, { target: { name: `Restart ${state}`, runtime: "container" } });
      expect(first.state).toBe("done");
      const target = first.targetSpaceId as string;
      // As if the node had stopped in that state.
      owner.server.cluster.run(
        "update space_migrations set state = ?, finished_at = null, report = null, to_space = ? where id = ?",
        [state, state === "creating" ? null : target, first.id],
      );
      owner.server.migrations.resume();
      const done = await owner.server.migrations.settled(first.id);
      expect(done.state, done.error ?? "").toBe("done");
      const now = done.targetSpaceId as string;
      expect(readFileSync(vmPath(now, "/space/notes/plan.md"), "utf8")).toBe("the plan");
      expect(done.report?.comesAlong.length).toBeGreaterThan(0);
    },
  );

  it("cancels a migration, deleting the new space and resuming the old one", async () => {
    const started = await owner.tool<{ migrationId: string; spaceId: string }>(
      "space.migrate",
      { target: { name: "Eta", runtime: "vm" } },
      alpha,
    );
    expect(started.status).toBe(200);
    const cancelled = await owner.tool<View>("space.migrations.cancel", {
      migrationId: started.body.migrationId,
    });
    expect(cancelled.body.state === "cancelled" || cancelled.body.state === "done").toBe(true);
    if (cancelled.body.state === "cancelled") {
      expect((await owner.tool("spaces.get", {}, started.body.spaceId)).status).toBe(404);
    }
    expect(await runJob(alpha, "after cancel")).toBe(200);
  });
});
