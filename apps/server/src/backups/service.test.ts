import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, backupTools } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { backupsRecent } from "../health/checks.js";
import { ToolRegistry } from "../registry/registry.js";
import type { GuestAgentClient } from "../runtime/types.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { backupFixture } from "../testing/backup-fixture.js";
import { FakeRestic } from "../testing/fake-restic.js";
import { FakeFacts, MemoryAudit, seedPeople, session } from "../testing/fakes.js";
import { normalizeRecoveryKey } from "./recovery-key.js";
import { BackupService, type BackupServiceDeps } from "./service.js";
import { passwordName, secretKeyName } from "./targets.js";
import { registerBackupTools } from "./tools.js";

const S3 = {
  name: "Office bucket",
  endpoint: "https://s3.example.test",
  region: "eu-west-1",
  bucket: "harbour-backups",
  prefix: "office",
  accessKeyId: "AKIDFICTIONAL",
  secretAccessKey: "fictional-secret-access-key",
};

function setup(over: Partial<BackupServiceDeps> = {}) {
  const fixture = backupFixture();
  const db = Database.openMemory("cluster");
  let now = new Date("2026-11-12T01:00:00Z");
  const clock = () => now;
  const secrets = new WorkspaceSecrets(db, Buffer.alloc(32, 3), clock);
  const fake = new FakeRestic();
  fake.clock = clock;
  const notes: { title: string; body: string }[] = [];
  const s3Calls: string[] = [];
  const service = new BackupService({
    db,
    secrets,
    dataDir: fixture.dataDir,
    nodeId: "node_fixture",
    version: "1.2.3",
    organization: () => ({ id: "wsp_fixture", name: "Harbour Light Studio" }),
    runner: fake,
    baseEnv: { PATH: "/usr/bin" },
    spaces: () => fixture.spaces,
    fetch: async (url, init) => {
      s3Calls.push(`${init.method} ${url}`);
      return { status: 200, text: async () => "" };
    },
    notifyAdmins: (n) => notes.push(n),
    clock,
    ...over,
  });
  return {
    ...fixture,
    db,
    secrets,
    fake,
    service,
    notes,
    s3Calls,
    setNow: (iso: string) => {
      now = new Date(iso);
    },
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

const MINUTE = 60_000;

describe("targets", () => {
  it("are checked, get a new repository with a recovery key, and keep their secrets out of the row", async () => {
    const t = setup();
    const added = await t.service.addTarget(S3, "usr_ada");
    expect(added.joined).toBe(false);
    expect(added.checks.map((c) => [c.step, c.ok])).toEqual([
      ["list", true],
      ["write", true],
      ["repository", true],
    ]);
    expect(t.s3Calls[0]).toContain("https://harbour-backups.s3.example.test/?list-type=2");
    const words = added.recoveryKey as string;
    expect(normalizeRecoveryKey(words)).toBe(words);
    // The recovery key is a key slot of its own; the repository password is another.
    expect(t.fake.keys.has(words)).toBe(true);
    const password = t.secrets.reveal(passwordName(added.target.id)) as string;
    expect(Buffer.from(password, "base64")).toHaveLength(32);
    expect(t.fake.keys.has(password)).toBe(true);
    expect(t.secrets.reveal(secretKeyName(added.target.id))).toBe(S3.secretAccessKey);
    const row = JSON.stringify(t.db.get("select * from backup_targets where id = ?", [added.target.id]));
    expect(row).not.toContain(S3.secretAccessKey);
    expect(row).not.toContain(password);
    expect(t.fake.last("init")?.env.RESTIC_REPOSITORY).toBe(
      "s3:https://s3.example.test/harbour-backups/office/turnpanel/wsp_fixture",
    );
    expect(added.target).toMatchObject({
      kind: "s3",
      endpoint: "https://s3.example.test",
      bucket: "harbour-backups",
      prefix: "office",
      locked: false,
      planEditable: true,
      hasRecoveryKey: true,
      state: { health: "info", restorePoints: 0, unreadable: [] },
    });
    expect(backupTools.backupTarget.parse(added.target)).toBeTruthy();
    expect(t.service.planView(added.target.id)).toMatchObject({
      enabled: true,
      schedule: { kind: "daily", at: "02:30" },
      retention: { daily: 14, weekly: 8, monthly: 0 },
      scope: { spaces: "all" },
      managed: false,
    });
  });

  it("ask for the password when a repository is already there, and join it with a key of their own", async () => {
    const t = setup();
    const words = "abandon ".repeat(23).concat("art");
    t.fake.seed([words]);
    t.fake.snapshots.push({
      id: "c".repeat(64),
      time: "2026-11-10T02:30:00Z",
      hostname: "node_old",
      tags: ["turnpanel", "run:bkr_old", "node:node_old", "space:spc_container"],
      paths: [],
      files: new Map([
        [
          "/manifest.json",
          Buffer.from(
            JSON.stringify({
              format: 1,
              runId: "bkr_old",
              at: "2026-11-10T02:30:00Z",
              spaces: [
                {
                  id: "spc_container",
                  name: "Pier",
                  kind: "regular",
                  sandbox: "container",
                  icon: null,
                  paths: {},
                  files: [],
                  bytes: 10,
                  crashConsistent: false,
                },
              ],
              databases: [],
              unreadable: [],
            }),
          ),
        ],
      ]),
    });
    const refused = await t.service.addTarget(S3, "usr_ada").catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).details).toMatchObject({
      reason: "repository_exists",
      checks: [
        { step: "list", ok: true },
        { step: "write", ok: true },
        { step: "repository", ok: false },
      ],
    });
    expect(t.service.listTargets()).toEqual([]);
    const wrong = await t.service
      .addTarget({ ...S3, existingPassword: "not it" }, "usr_ada")
      .catch((e: unknown) => e);
    expect((wrong as ApiError).details?.reason).toBe("wrong_password");

    const joined = await t.service.addTarget({ ...S3, existingPassword: words.toUpperCase() }, "usr_ada");
    expect(joined.joined).toBe(true);
    expect(joined.recoveryKey).toBeNull();
    expect(joined.target.hasRecoveryKey).toBe(true);
    const own = t.secrets.reveal(passwordName(joined.target.id)) as string;
    expect(own).not.toBe(words);
    expect(t.fake.keys.has(own)).toBe(true);
    // The index is rebuilt from the repository.
    await new Promise((r) => setTimeout(r, 50));
    const points = t.service.listSnapshots({ targetId: joined.target.id });
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      nodeId: "node_old",
      at: "2026-11-10T02:30:00Z",
      targetName: "Office bucket",
    });
    expect(points[0]?.spaces.map((s) => s.id)).toEqual(["spc_container"]);
  });

  it("aren't saved when the bucket refuses the check", async () => {
    const t = setup({
      fetch: async () => ({ status: 403, text: async () => "<Code>InvalidAccessKeyId</Code>" }),
    });
    const e = await t.service.addTarget(S3, "usr_ada").catch((x: unknown) => x);
    expect(e).toMatchObject({
      code: "invalid_input",
      details: { reason: "connection_check", checks: [{ step: "list", ok: false }] },
    });
    expect(t.fake.calls).toEqual([]);
  });

  it("replace the recovery key and remove the old slot", async () => {
    const t = setup();
    const added = await t.service.addTarget(S3, "usr_ada");
    const next = await t.service.replaceRecoveryKey(added.target.id);
    expect(next).not.toBe(added.recoveryKey);
    expect(t.fake.keys.has(next)).toBe(true);
    expect(t.fake.keys.has(added.recoveryKey as string)).toBe(false);
  });

  it("are removed only by name, leaving the repository", async () => {
    const t = setup();
    const added = await t.service.addTarget(S3, "usr_ada");
    expect(() => t.service.removeTarget(added.target.id, "Office")).toThrow(/Type the target's name/);
    t.service.removeTarget(added.target.id, "Office bucket");
    expect(t.service.listTargets()).toEqual([]);
    expect(t.secrets.reveal(secretKeyName(added.target.id))).toBeUndefined();
    expect(t.fake.exists).toBe(true);
  });
});

describe("managed targets", () => {
  function managedFiles(dir: string, extra: Record<string, unknown> = {}) {
    const creds = join(dir, "creds.json");
    const pw = join(dir, "password");
    writeFileSync(
      creds,
      JSON.stringify({
        accessKeyId: "AKIDMANAGED",
        secretAccessKey: "managed-secret",
        sessionToken: "tok",
        expiresAt: "2026-11-12T03:00:00Z",
      }),
    );
    writeFileSync(pw, "managed-password\n");
    chmodSync(pw, 0o600);
    const file = join(dir, "managed.json");
    writeFileSync(
      file,
      JSON.stringify({
        id: "cloud-backup",
        name: "TurnPanel Cloud backups",
        repository: "s3:https://r2.example.test/fleet/cmp_1",
        regionHint: "auto",
        credentialsFile: creds,
        passwordFile: pw,
        locked: true,
        note: "Managed by TurnPanel Cloud",
        plan: {
          schedule: { kind: "daily", at: "03:15", timeZone: "Europe/Lisbon" },
          retention: { daily: 14, weekly: 8, monthly: 0 },
        },
        ...extra,
      }),
    );
    return file;
  }

  it("come from the machine's file, read-only, with their plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-managed-"));
    const file = managedFiles(dir);
    const t = setup({ managedTargetFile: file });
    t.fake.seed(["managed-password"]);
    await t.service.tick();
    const [target] = t.service.listTargets();
    expect(target).toMatchObject({
      id: "cloud-backup",
      kind: "managed",
      locked: true,
      note: "Managed by TurnPanel Cloud",
      planEditable: false,
      endpoint: "s3:https://r2.example.test/fleet/cmp_1",
    });
    expect(t.service.planView("cloud-backup")).toMatchObject({
      managed: true,
      timeZone: "Europe/Lisbon",
      schedule: { kind: "daily", at: "03:15", timeZone: "Europe/Lisbon" },
    });
    await expect(
      t.service.updateTarget({ targetId: "cloud-backup", name: "Mine" }, "usr_ada"),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(() => t.service.removeTarget("cloud-backup")).toThrow(/managed/);
    expect(() => t.service.setPlan({ targetId: "cloud-backup", enabled: false }, "usr_ada")).toThrow(
      /managed/,
    );
    // Its credentials are read from the files for each command.
    const result = await t.service.testTarget("cloud-backup");
    expect(result.ok).toBe(true);
    const call = t.fake.last("cat");
    expect(call?.env).toMatchObject({
      AWS_ACCESS_KEY_ID: "AKIDMANAGED",
      AWS_SESSION_TOKEN: "tok",
      AWS_DEFAULT_REGION: "auto",
    });
    expect(call?.password).toBe("managed-password");
  });

  it("make their repository on the first run, with the managed password, and only then", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-managed-"));
    const t = setup({ managedTargetFile: managedFiles(dir) });
    await t.service.tick();
    for (const _ of [1, 2]) {
      expect((await t.service.startRun("cloud-backup", "manual").wait).state).toBe("ok");
    }
    const inits = t.fake.calls.filter((c) => c.command === "init");
    expect(inits).toHaveLength(1);
    expect(inits[0]?.password).toBe("managed-password");
    expect(t.fake.calls.filter((c) => c.command === "backup")).toHaveLength(2);
  });

  it("let the plan be changed when the file says planEditable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-managed-"));
    const t = setup({ managedTargetFile: managedFiles(dir, { planEditable: true, plan: undefined }) });
    await t.service.tick();
    expect(t.service.setPlan({ targetId: "cloud-backup", enabled: false }, "usr_ada").enabled).toBe(false);
  });

  it("say what is wrong with a broken file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-managed-"));
    const file = join(dir, "managed.json");
    writeFileSync(file, "{ not json");
    const t = setup({ managedTargetFile: file });
    await t.service.tick();
    expect(t.service.healthFacts().problem).toMatch(/can't be used/);
  });
});

describe("a run", () => {
  it("copies the databases, backs up the layout with its manifest and tags, then applies retention and checks", async () => {
    const t = setup();
    const { target } = await t.service.addTarget(S3, "usr_ada");
    t.setNow("2026-11-12T02:30:10Z");
    const { run, wait } = t.service.startRun(target.id, "manual");
    expect(run.state).toBe("running");
    const done = await wait;
    expect(done).toMatchObject({ state: "ok", trigger: "manual", attempt: 1, error: null });
    expect(done.snapshotId).toMatch(/^rsp_/);
    const backup = t.fake.last("backup");
    expect(backup?.args).toEqual(
      expect.arrayContaining([
        "--host",
        "node_fixture",
        "--tag",
        "turnpanel",
        "--tag",
        "org:wsp_fixture",
        "--tag",
        `run:${run.id}`,
        "--tag",
        "node:node_fixture",
        "--tag",
        "space:spc_container",
        "--tag",
        "space:spc_vm",
        "--tag",
        "space:spc_computer",
        "--ignore-ctime",
      ]),
    );
    expect(backup?.cwd).toBe(join(t.dataDir, "backup-staging", target.id, "view"));
    const snap = t.fake.snapshots[0];
    const files = [...(snap?.files.keys() ?? [])].sort();
    expect(files).toEqual(
      expect.arrayContaining([
        "/manifest.json",
        "/org/cluster.db",
        "/org/node/node.json",
        "/org/node/logs/server.log",
        "/org/audit/node_fixture/index.sqlite",
        "/org/turnpanel.toml",
        "/spaces/spc_container/space.db",
        "/spaces/spc_container/folder/plan.md",
        "/spaces/spc_container/disks/data/projects/site/index.html",
        "/spaces/spc_container/apps/app_tides.sqlite",
        "/spaces/spc_vm/disks/data.img",
        "/spaces/spc_computer/work/report.txt",
      ]),
    );
    expect(
      files.some((f) => f.includes("/addon/") || f.includes("server.log.9") || f.includes("/images/")),
    ).toBe(false);
    const manifest = JSON.parse(
      snap?.files.get("/manifest.json")?.toString() ?? "{}",
    ) as backupTools.BackupManifest;
    expect(backupTools.backupManifest.parse(manifest)).toBeTruthy();
    expect(manifest).toMatchObject({
      format: 1,
      runId: run.id,
      nodeId: "node_fixture",
      turnpanelVersion: "1.2.3",
      organization: { id: "wsp_fixture" },
    });
    expect(manifest.consistentAt).not.toBe("per-database");
    expect(manifest.spaces.find((s) => s.id === "spc_container")?.paths).toEqual({
      "/space": "/spaces/spc_container/folder",
      "/data": "/spaces/spc_container/disks/data",
    });
    const db = manifest.databases.find((d) => d.path === "/org/cluster.db");
    expect(db).toMatchObject({ quickCheck: "ok", schemaVersion: 1 });
    expect(db?.sha256).toBe(t.fake.sha256(snap?.id as string, "/org/cluster.db"));
    // Retention, the weekly prune, the size, the daily check and the weekly verification.
    expect(t.fake.last("forget")?.args).toEqual(
      expect.arrayContaining([
        "--tag",
        "turnpanel",
        "--host",
        "node_fixture",
        "--keep-daily",
        "14",
        "--keep-weekly",
        "8",
        "--keep-tag",
        "pinned",
        "--prune",
      ]),
    );
    expect(t.fake.last("check")?.args).toContain("--read-data-subset=1/28");
    expect(t.fake.last("restore")?.args).toEqual(expect.arrayContaining(["--include", "/org/cluster.db"]));
    const point = t.service.listSnapshots({ targetId: target.id })[0];
    expect(point).toMatchObject({ status: "ok", pinned: false, nodeId: "node_fixture" });
    expect(point?.verifiedAt).not.toBeNull();
    expect(t.service.targetView(t.service.targets.require(target.id))).toMatchObject({
      lastOkAt: "2026-11-12T02:30:10.000Z",
      state: { health: "pass", restorePoints: 1, lastOkAt: point?.at, bytesUsed: 4096 },
    });
    // The staging folder is emptied.
    expect(existsSync(join(t.dataDir, "backup-staging", target.id, "view"))).toBe(false);
    // The next day's check reads the next 28th.
    t.advance(24 * 60 * MINUTE);
    await t.service.startRun(target.id).wait;
    expect(t.fake.last("check")?.args).toContain("--read-data-subset=2/28");
  });

  it("drops restore points retention removed from the index, and keeps pinned ones by tag", async () => {
    const t = setup();
    const { target } = await t.service.addTarget(S3, "usr_ada");
    await t.service.startRun(target.id).wait;
    const [first] = t.service.listSnapshots({ targetId: target.id });
    const pinned = await t.service.pinSnapshot(first?.id as string, true);
    expect(pinned.pinned).toBe(true);
    expect(pinned.resticId).not.toBe(first?.resticId);
    expect(t.fake.snapshots[0]?.tags).toContain("pinned");
    await t.service.startRun(target.id).wait;
    const second = t.service.listSnapshots({ targetId: target.id })[0];
    t.fake.forgetRemoves = [second?.resticId as string];
    await t.service.startRun(target.id).wait;
    expect(t.service.listSnapshots({ targetId: target.id }).map((s) => s.id)).not.toContain(second?.id);
  });

  it("is retried 10 and 30 minutes after failing, then the admins are told", async () => {
    const t = setup();
    const { target } = await t.service.addTarget(S3, "usr_ada");
    t.fake.failNext("backup", 1, "Fatal: unable to save snapshot: connection reset\n");
    t.fake.failNext("backup", 1, "Fatal: unable to save snapshot: connection reset\n");
    t.fake.failNext("backup", 1, "Fatal: unable to save snapshot: connection reset\n");
    const first = await t.service.startRun(target.id).wait;
    expect(first).toMatchObject({ state: "failed", attempt: 1, nextRetryAt: "2026-11-12T01:10:00.000Z" });
    expect(first.error).toContain("connection reset");
    expect(await t.service.tick()).toEqual([]);
    t.advance(10 * MINUTE);
    const [retry] = await t.service.tick();
    const second = await t.service.waitRun(retry as string);
    expect(second).toMatchObject({ state: "failed", attempt: 2, trigger: "retry" });
    expect(second.nextRetryAt).toBe(new Date(Date.parse("2026-11-12T01:10:00Z") + 30 * MINUTE).toISOString());
    t.advance(30 * MINUTE);
    const [again] = await t.service.tick();
    const third = await t.service.waitRun(again as string);
    expect(third).toMatchObject({ state: "failed", attempt: 3, nextRetryAt: null });
    expect(t.notes).toEqual([expect.objectContaining({ title: "Backups to Office bucket are failing" })]);
    expect(t.service.targetView(t.service.targets.require(target.id)).lastError).toContain(
      "connection reset",
    );
  });

  it("can be cancelled, and nothing is kept of it", async () => {
    const t = setup();
    const { target } = await t.service.addTarget(S3, "usr_ada");
    t.fake.backupDelayMs = 200;
    const { run, wait } = t.service.startRun(target.id);
    expect(() => t.service.startRun(target.id)).toThrow(/already running/);
    await new Promise((r) => setTimeout(r, 50));
    t.service.cancelRun(run.id);
    const done = await wait;
    expect(done).toMatchObject({ state: "cancelled", nextRetryAt: null });
    expect(t.service.listSnapshots({ targetId: target.id })).toEqual([]);
    expect(() => t.service.cancelRun(run.id)).toThrow(/isn't running/);
  });

  it("freezes a small running VM's disk while copying it, and marks a larger one crash consistent", async () => {
    const calls: string[] = [];
    const agent = (caps: string[]) =>
      ({
        hello: async () => ({
          agentVersion: "1",
          protocol: 1,
          imageVersion: "1",
          mode: "vm",
          capabilities: caps,
        }),
        sync: async () => {
          calls.push("sync");
        },
        freeze: async (i: { path: string; seconds: number }) => {
          calls.push(`freeze ${i.path} ${i.seconds}`);
          return { frozen: true, until: "" };
        },
        thaw: async (p: string) => {
          calls.push(`thaw ${p}`);
        },
      }) as unknown as GuestAgentClient;
    let caps = ["fs", "fs.freeze"];
    const t = setup({ agent: (id) => (id === "spc_vm" ? agent(caps) : undefined) });
    const { target } = await t.service.addTarget(S3, "usr_ada");
    await t.service.startRun(target.id).wait;
    expect(calls).toEqual(["freeze /data 20", "thaw /data"]);
    const bound = t.fake.snapshots[0]?.files.get("/spaces/spc_vm/disks/data.img");
    expect(bound?.length).toBe(8 * 1024 * 1024);
    let manifest = JSON.parse(
      t.fake.snapshots[0]?.files.get("/manifest.json")?.toString() ?? "{}",
    ) as backupTools.BackupManifest;
    expect(manifest.spaces.find((s) => s.id === "spc_vm")?.crashConsistent).toBe(false);
    expect(manifest.spaces.find((s) => s.id === "spc_vm")?.paths).toEqual({
      "/space": "/spaces/spc_vm/folder",
      "/data": { image: "/spaces/spc_vm/disks/data.img" },
    });
    calls.length = 0;
    caps = ["fs"];
    await t.service.startRun(target.id).wait;
    expect(calls).toEqual(["sync"]);
    manifest = JSON.parse(
      t.fake.snapshots[1]?.files.get("/manifest.json")?.toString() ?? "{}",
    ) as backupTools.BackupManifest;
    expect(manifest.spaces.find((s) => s.id === "spc_vm")?.crashConsistent).toBe(true);
  });

  it("binds the layout in place through the user-namespace helper", async () => {
    const t = setup();
    t.fake.userNamespace = true;
    const { target } = await t.service.addTarget(S3, "usr_ada");
    await t.service.startRun(target.id).wait;
    const backup = t.fake.last("backup");
    const view = join(t.dataDir, "backup-staging", target.id, "view");
    expect(backup?.binds).toContainEqual({
      source: join(t.dataDir, "spaces/spc_container/disks/data"),
      target: join(view, "spaces/spc_container/disks/data"),
    });
    expect(backup?.args).not.toContain("--ignore-ctime");
    expect(backup?.args).toEqual(expect.arrayContaining(["--exclude", join(view, "org/node/addon")]));
    expect(t.fake.snapshots[0]?.files.has("/spaces/spc_container/disks/data/projects/site/index.html")).toBe(
      true,
    );
  });

  it("backs up the node key when it is a credential or in a keychain, not a file, and leaves no copy behind", async () => {
    // Seen on Flatcar 2026-11-12: a systemd install hands the key over as a credential, secret_key_file is unset,
    // and a full restore on a new machine couldn't re-key without it.
    const key = Buffer.alloc(32, 7);
    const t = setup({ nodeSecretKey: () => key });
    const { target } = await t.service.addTarget(S3, "usr_ada");
    expect((await t.service.startRun(target.id).wait).state).toBe("ok");
    expect(t.fake.snapshots[0]?.files.get("/org/.node-secret-key")?.toString()).toBe(
      `${key.toString("base64")}\n`,
    );
    expect(existsSync(join(t.dataDir, "backup-staging", target.id, "copies", "node-secret-key"))).toBe(false);
  });

  it("doesn't back up a second key when the key file is already in the layout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-key-"));
    const keyFile = join(dir, "secret.key");
    writeFileSync(keyFile, "ZmlsZS1rZXk=\n");
    const t = setup({ secretKeyFile: keyFile, nodeSecretKey: () => Buffer.alloc(32, 9) });
    const { target } = await t.service.addTarget(S3, "usr_ada");
    await t.service.startRun(target.id).wait;
    expect(t.fake.snapshots[0]?.files.get("/org/.node-secret-key")?.toString()).toBe("ZmlsZS1rZXk=\n");
  });

  it('includes a shared folder whose "Back up this folder" is on', async () => {
    const share = mkdtempSync(join(tmpdir(), "tp-share-"));
    writeFileSync(join(share, "photo.txt"), "dunes");
    const folders = [{ id: "fld_1", mountName: "photos", hostPath: share, backup: false }];
    const t = setup({
      shareStore: {
        list: (id) => (id === "spc_vm" ? folders : []),
        setBackup: (_s, id, on) => {
          const f = folders.find((x) => x.id === id);
          if (f) f.backup = on;
        },
      },
    });
    expect(t.service.listShares("spc_vm")).toEqual([
      { shareId: "fld_1", backup: false, name: "photos", hostPath: share },
    ]);
    expect(t.service.setShare("spc_vm", "fld_1", true).backup).toBe(true);
    expect(() => t.service.setShare("spc_vm", "fld_2", true)).toThrow(/no such shared folder/);
    const { target } = await t.service.addTarget(S3, "usr_ada");
    await t.service.startRun(target.id).wait;
    expect(t.fake.snapshots[0]?.files.get("/shares/spc_vm/fld_1/photo.txt")?.toString()).toBe("dunes");
  });
});

describe("the scheduler", () => {
  it("runs a plan when it comes due, and a missed run once at the next start", async () => {
    const t = setup();
    const { target } = await t.service.addTarget(S3, "usr_ada");
    t.service.setPlan(
      { targetId: target.id, schedule: { kind: "daily", at: "02:30", timeZone: "UTC" } },
      "usr_ada",
    );
    t.setNow("2026-11-12T02:00:00Z");
    expect(await t.service.tick()).toEqual([]);
    t.setNow("2026-11-12T02:30:30Z");
    const [scheduled] = await t.service.tick();
    expect((await t.service.waitRun(scheduled as string)).trigger).toBe("schedule");
    expect(await t.service.tick()).toEqual([]);
    // The machine was off at 02:30 the next day and starts at 09:00.
    t.setNow("2026-11-13T09:00:00Z");
    const [caught] = await t.service.tick();
    expect((await t.service.waitRun(caught as string)).trigger).toBe("catch_up");
    expect(await t.service.tick()).toEqual([]);
    // Off is off.
    t.service.setPlan({ targetId: target.id, enabled: false }, "usr_ada");
    t.setNow("2026-11-14T03:00:00Z");
    expect(await t.service.tick()).toEqual([]);
  });

  it("fails runs a stopped server left running and retries them", async () => {
    const t = setup();
    const { target } = await t.service.addTarget(S3, "usr_ada");
    t.db.run(
      "insert into backup_runs (id, target_id, node_id, trigger, attempt, started_at, state) values ('bkr_left', ?, 'node_fixture', 'schedule', 1, '2026-11-12T00:59:00Z', 'running')",
      [target.id],
    );
    t.service.start();
    await t.service.stop();
    expect(t.service.getRun("bkr_left")).toMatchObject({
      state: "failed",
      error: "TurnPanel stopped while this backup ran.",
    });
    const runs = t.service.listRuns({ targetId: target.id, limit: 10 });
    expect(runs[0]?.trigger).toBe("retry");
  });

  /** A restore cut short leaves `restore-<id>/spaces/<id>/...` with members' files the service account can't remove. */
  const stuckStaging = (dataDir: string) => {
    const locked = join(
      dataDir,
      "run",
      "backups",
      "restore-rst_cut",
      "spaces",
      "spc_harbour",
      "disks",
      "data",
    );
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "a.txt"), "a member's file\n");
    chmodSync(locked, 0o555);
    writeFileSync(join(dataDir, "run", "backups", "pw-old"), "old password file\n");
    return join(dataDir, "run", "backups", "restore-rst_cut");
  };

  it.skipIf(process.getuid?.() === 0)(
    "starts when a restore's leftovers can't be removed, removing them through the helper",
    async () => {
      const removed: string[] = [];
      const t = setup({
        removeTree: async (path) => {
          removed.push(path);
          // As `turnpanel-sandbox remove` does, as namespace root.
          chmodSync(join(path, "spaces", "spc_harbour", "disks", "data"), 0o755);
          rmSync(path, { recursive: true, force: true });
        },
      });
      const staging = stuckStaging(t.dataDir);
      expect(() => t.service.start()).not.toThrow();
      await t.service.stop();
      await vi.waitFor(() => expect(existsSync(staging)).toBe(false));
      expect(removed).toEqual([staging]);
      expect(readdirSync(join(t.dataDir, "run", "backups"))).toEqual([]);
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "starts when leftovers can't be removed at all, leaving them and saying so",
    async () => {
      const warned: string[] = [];
      const t = setup({
        removeTree: async () => {
          throw new Error("turnpanel-sandbox remove: permission denied");
        },
        log: { info: () => {}, warn: (m) => warned.push(m) },
      });
      const staging = stuckStaging(t.dataDir);
      expect(() => t.service.start()).not.toThrow();
      await t.service.stop();
      await vi.waitFor(() => expect(warned).toHaveLength(1));
      expect(warned[0]).toContain(staging);
      expect(existsSync(staging)).toBe(true);
      expect(existsSync(join(t.dataDir, "run", "backups", "pw-old"))).toBe(false);
      chmodSync(join(staging, "spaces", "spc_harbour", "disks", "data"), 0o755);
    },
  );
});

describe("health", () => {
  it("is info without a target, pass while recent, then warn and critical as the newest restore point ages", async () => {
    const t = setup();
    expect(backupsRecent({ backups: t.service.healthFacts() } as never).status).toBe("info");
    const { target } = await t.service.addTarget(S3, "usr_ada");
    expect(backupsRecent({ backups: t.service.healthFacts() } as never).status).toBe("info");
    await t.service.startRun(target.id).wait;
    expect(backupsRecent({ backups: t.service.healthFacts() } as never).status).toBe("pass");
    t.advance(3 * 24 * 60 * MINUTE);
    const warn = backupsRecent({ backups: t.service.healthFacts() } as never);
    expect(warn).toMatchObject({
      id: "workspace.backups",
      status: "warn",
      fix: { route: "/settings/backups" },
    });
    t.advance(2 * 24 * 60 * MINUTE);
    expect(backupsRecent({ backups: t.service.healthFacts() } as never).status).toBe("critical");
    expect(t.service.statusSummary().targets[0]).toMatchObject({
      id: target.id,
      kind: "s3",
      lastRun: { state: "ok" },
    });
  });
});

describe("the tools", () => {
  const facts = new FakeFacts()
    .person("usr_ada", "admin")
    .person("usr_sam", "member")
    .person("usr_lee", "member")
    .space("spc_container")
    .member("usr_sam", "spc_container", "admin")
    .member("usr_lee", "spc_container", "member");

  function tools() {
    const t = setup();
    seedPeople(t.db, ["usr_ada", "usr_sam", "usr_lee"]);
    const audit = new MemoryAudit();
    const registry = new ToolRegistry(
      new Broker(facts),
      audit,
      Object.values(backupTools).filter(
        (x): x is (typeof backupTools)["backupsRun"] =>
          typeof x === "object" && x !== null && "exposure" in x,
      ),
    );
    registerBackupTools(registry, t.service);
    const call = (who: string, tool: string, input: unknown) =>
      registry.call({ principal: session(who), tool, input });
    return { ...t, registry, audit, call };
  }

  it("are for organization admins, and a space's admin sees only that space's part of restore points", async () => {
    const t = tools();
    const added = (await t.call("usr_ada", "backups.targets.add", S3)) as {
      target: { id: string };
      recoveryKey: string;
    };
    expect(added.recoveryKey.split(" ")).toHaveLength(24);
    await t.call("usr_ada", "backups.run", { targetId: added.target.id });
    // The run finishes in the background; a fixed sleep raced it on slow CI runners.
    await vi.waitFor(async () => {
      const runs = (await t.call("usr_ada", "backups.runs.list", {})) as { items: { state: string }[] };
      expect(runs.items[0]?.state).toBe("ok");
    });
    await expect(t.call("usr_sam", "backups.targets.list", {})).rejects.toMatchObject({ code: "forbidden" });
    await expect(t.call("usr_sam", "backups.snapshots.list", {})).rejects.toMatchObject({
      code: "forbidden",
    });
    const mine = (await t.call("usr_sam", "backups.snapshots.list", { spaceId: "spc_container" })) as {
      items: { spaces: { id: string }[] }[];
    };
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]?.spaces.map((s) => s.id)).toEqual(["spc_container"]);
    await expect(
      t.call("usr_lee", "backups.snapshots.list", { spaceId: "spc_container" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      t.call("usr_sam", "backups.snapshot.pin", { snapshotId: "rsp_x", pinned: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const all = (await t.call("usr_ada", "backups.snapshots.list", {})) as { items: { spaces: unknown[] }[] };
    expect(all.items[0]?.spaces).toHaveLength(3);
    const runs = (await t.call("usr_ada", "backups.runs.list", {})) as { items: { state: string }[] };
    expect(runs.items[0]?.state).toBe("ok");
    const listed = (await t.call("usr_ada", "backups.targets.list", {})) as { items: unknown[] };
    expect(JSON.stringify(listed)).not.toContain(S3.secretAccessKey);
    expect(t.audit.events.map((e) => e.action)).toEqual(
      expect.arrayContaining(["backup.target_added", "backup.run_started"]),
    );
    expect(JSON.stringify(t.audit.events)).not.toContain(S3.secretAccessKey);
  });
});

it("keeps nothing in the run folder between commands", async () => {
  const t = setup();
  await t.service.addTarget(S3, "usr_ada");
  expect(readdirSync(join(t.dataDir, "run", "backups"))).toEqual([]);
});
