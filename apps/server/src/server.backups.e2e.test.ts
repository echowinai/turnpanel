import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { backupRestoreTools, backupTools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyStagedRestore } from "./backups/setup-restore.js";
import { type RunningServer, startServer } from "./server.js";
import { Database, MEMORY_PATH } from "./storage/database.js";
import { FakeRestic } from "./testing/fake-restic.js";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";
import { ownProxyPort } from "./testing/proxy-env.js";

/**
 * Backups end to end through the real tools and routes (backups.md section 11), with the engine's fake restic and a
 * fake S3 endpoint: add a target, back up, list and browse restore points, download a file, restore files, restore a
 * space as a new one and in place of itself, then restore everything into an empty data folder through setup.
 * Spaces' databases need sqlite-vec, so this is skipped where it can't load (a musl machine without glibc shims).
 */

vi.setConfig({ testTimeout: 60_000 });

const vecLoads = (() => {
  try {
    Database.open(MEMORY_PATH, { kind: "space" }).close();
    return true;
  } catch {
    return false;
  }
})();

const restic = new FakeRestic();
let organizationId = "";
/** A fake S3: every request answers 200; a listing names the organization's folder under the prefix. */
const s3 = async (url: string) => {
  const u = new URL(url);
  if (u.searchParams.get("list-type") === "2" && u.searchParams.get("delimiter"))
    return new Response(
      `<?xml version="1.0"?><ListBucketResult><Prefix>office/turnpanel/</Prefix><CommonPrefixes><Prefix>office/turnpanel/${organizationId}/</Prefix></CommonPrefixes><IsTruncated>false</IsTruncated></ListBucketResult>`,
      { status: 200 },
    );
  return new Response("<ListBucketResult></ListBucketResult>", { status: 200 });
};

const TARGET = {
  name: "Harbour bucket",
  endpoint: "https://s3.example.test",
  region: "eu-west-1",
  bucket: "harbour-backups",
  prefix: "office",
  pathStyle: true,
  accessKeyId: "AKIDFICTIONAL",
  secretAccessKey: "fictional-secret-access-key",
};

type Browsed = { path: string; entries: backupRestoreTools.BackupEntry[] };

const secretKey = randomBytes(32);
let owner: OwnerServer;
let space = "";
/** The space restored as a new one. */
let other = "";
let targetId = "";
let recoveryKey = "";
let point: backupTools.RestorePointView;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const folder = (spaceId: string) => join(owner.dataDir, "spaces", spaceId, "folder");
const work = (spaceId: string) => join(owner.dataDir, "spaces", spaceId, "work");

async function ok<T>(name: string, input: unknown, spaceId?: string): Promise<T> {
  const r = await owner.tool<T & { message?: string }>(name, input, spaceId);
  expect(r.status, `${name}: ${r.body?.message}`).toBe(200);
  return r.body;
}

async function settled(restoreId: string): Promise<backupRestoreTools.RestoreStatus> {
  return owner.server.restores.settled(restoreId);
}

describe.skipIf(!vecLoads)("backups through the real tools", () => {
  beforeAll(async () => {
    owner = await startOwnerServer({
      secretKey,
      server: { backups: { restic, fetch: s3 } },
    });
    organizationId = owner.server.workspaceId;
    space = (
      await ok<{ id: string }>("spaces.create", {
        name: "Harbour",
        runtime: "host",
        hostRisksAccepted: true,
      })
    ).id;
    put(join(folder(space), "notes.md"), "# Tides\nhigh at six\n");
    put(join(work(space), "site", "index.html"), "<h1>Lighthouse</h1>\n");
    await ok(
      "secrets.set",
      {
        name: "HARBOUR_TOKEN",
        value: "fictional-token-value",
        owner: "space",
        binding: { mode: "env", env: "HARBOUR_TOKEN" },
      },
      space,
    );
  });

  afterAll(async () => {
    await owner?.server.stop();
  });

  it("adds a target, runs a backup and lists the space's restore point", async () => {
    const added = await ok<{ target: { id: string }; recoveryKey: string | null }>(
      "backups.targets.add",
      TARGET,
    );
    targetId = added.target.id;
    recoveryKey = added.recoveryKey as string;
    expect(recoveryKey.split(" ")).toHaveLength(24);
    const run = await ok<{ id: string }>("backups.run", { targetId });
    await waitFor(
      async () =>
        (await ok<{ items: { id: string; state: string }[] }>("backups.runs.list", { targetId })).items.find(
          (r) => r.id === run.id,
        )?.state === "ok",
      20_000,
      "the backup to finish",
    );
    const listed = await ok<{ items: backupTools.RestorePointView[] }>("backups.snapshots.list", {
      spaceId: space,
    });
    expect(listed.items).toHaveLength(1);
    point = listed.items[0] as backupTools.RestorePointView;
    expect(point.spaces.map((s) => s.id)).toContain(space);
  });

  it("browses the restore point under the space's own paths and downloads a file", async () => {
    const top = await ok<Browsed>("backups.snapshot.browse", {
      snapshotId: point.id,
      spaceId: space,
      path: "/",
    });
    expect(top.entries.map((e) => e.name)).toEqual(expect.arrayContaining(["space", "work"]));
    const listed = await ok<Browsed>("backups.snapshot.browse", {
      snapshotId: point.id,
      spaceId: space,
      path: "/space",
    });
    expect(listed.entries.map((e) => e.name)).toContain("notes.md");
    const res = await fetch(
      `${owner.server.url}/api/v1/backups/snapshots/${point.id}/download?space=${space}&path=${encodeURIComponent("/space/notes.md")}`,
      { headers: { cookie: owner.cookie(), origin: owner.server.url } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/notes\.md/);
    expect(await res.text()).toBe("# Tides\nhigh at six\n");
  });

  it("restores a file, keeping what was there beside it", async () => {
    writeFileSync(join(folder(space), "notes.md"), "edited since\n");
    const started = await ok<backupRestoreTools.RestoreStatus>("backups.restore.files", {
      snapshotId: point.id,
      spaceId: space,
      paths: ["/space/notes.md"],
    });
    const done = await settled(started.restoreId);
    expect(done).toMatchObject({
      state: "done",
      result: { keptBeside: ["/space/notes (before restore).md"] },
    });
    expect(readFileSync(join(folder(space), "notes.md"), "utf8")).toBe("# Tides\nhigh at six\n");
    expect(readFileSync(join(folder(space), "notes (before restore).md"), "utf8")).toBe("edited since\n");
    // The status is kept: it answers through the tool too.
    const status = await ok<backupRestoreTools.RestoreStatus>("backups.restore.status", {
      restoreId: started.restoreId,
    });
    expect(status.state).toBe("done");
  });

  it("restores the space as a new, paused one, its secrets sealed again", async () => {
    const started = await ok<backupRestoreTools.RestoreStatus>("backups.restore.space", {
      snapshotId: point.id,
      spaceId: space,
      mode: "new",
    });
    const done = await settled(started.restoreId);
    expect(done.state, done.error ?? "").toBe("done");
    const made = done.result?.spaceId as string;
    expect(made).not.toBe(space);
    expect(done.result?.spaceName).toMatch(/^Harbour \(\d{1,2} \w{3} \d{4}\)$/);
    expect(readFileSync(join(folder(made), "notes.md"), "utf8")).toBe("# Tides\nhigh at six\n");
    expect(readFileSync(join(work(made), "site", "index.html"), "utf8")).toBe("<h1>Lighthouse</h1>\n");
    const settings = owner.server.spaces
      .get(made)
      .db.get<{ value: string }>("select value from space_settings where key = 'restored_from'");
    expect(JSON.parse(settings?.value ?? "{}")).toMatchObject({
      how: "new",
      paused: true,
      snapshotId: point.id,
    });
    // The secret opens under the new space's id: copying it reads its value.
    const secrets = await ok<{ items: { id: string; name: string }[] }>("secrets.list", {}, made);
    const secret = secrets.items.find((s) => s.name === "HARBOUR_TOKEN");
    expect(secret).toBeDefined();
    const copied = await ok<{ results: { status: string }[] }>(
      "secrets.copy",
      { secretIds: [secret?.id], toSpaces: [space], replace: true },
      made,
    );
    expect(copied.results.map((r) => r.status)).toEqual(["replaced"]);
    other = made;
    const resumed = await ok<{ resumed: string[] }>("backups.restore.resume", { spaceId: made }, made);
    expect(resumed.resumed).toEqual([made]);
  });

  it("restores the space in place of itself, the current one set aside archived", async () => {
    put(join(folder(space), "later.md"), "written after the backup\n");
    const started = await ok<backupRestoreTools.RestoreStatus>("backups.restore.space", {
      snapshotId: point.id,
      spaceId: space,
      mode: "replace",
    });
    const done = await settled(started.restoreId);
    expect(done.state, done.error ?? "").toBe("done");
    expect(done.result?.spaceId).toBe(space);
    const aside = done.result?.setAsideSpaceId as string;
    expect(existsSync(join(folder(space), "later.md"))).toBe(false);
    expect(readFileSync(join(folder(space), "notes.md"), "utf8")).toBe("# Tides\nhigh at six\n");
    expect(readFileSync(join(folder(aside), "later.md"), "utf8")).toBe("written after the backup\n");
    const asideRecord = owner.server.cluster.get<{ name: string; archived_at: string | null }>(
      "select name, archived_at from spaces where id = ?",
      [aside],
    );
    expect(asideRecord?.name).toBe("Harbour (before restore)");
    expect(asideRecord?.archived_at).not.toBeNull();
    // The restored space's secrets still open: they were sealed for its own id.
    const secrets = await ok<{ items: { id: string; name: string }[] }>("secrets.list", {}, space);
    const secret = secrets.items.find((s) => s.name === "HARBOUR_TOKEN");
    expect(
      secret,
      JSON.stringify({
        listed: secrets.items,
        stored: owner.server.spaces.get(space).db.all("select id, name from secrets"),
      }),
    ).toBeDefined();
    const copied = await ok<{ results: { status: string }[] }>(
      "secrets.copy",
      { secretIds: [secret?.id], toSpaces: [other], replace: true },
      space,
    );
    expect(copied.results.map((r) => r.status)).toEqual(["replaced"]);
  });

  it("replaces a space whose automations watch its folder, and the server stays up", async () => {
    // An automation on new files: its folder watcher sees the restore swap the folder under it.
    put(
      join(folder(space), "automations", "on-file.toml"),
      'name = "On a new file"\n[trigger]\non = ["file.created"]\n[action]\ntype = "program"\nprogram = "react"\n',
    );
    await ok("automations.list", {}, space);
    const started = await ok<backupRestoreTools.RestoreStatus>("backups.restore.space", {
      snapshotId: point.id,
      spaceId: space,
      mode: "replace",
    });
    // While the restore closes the space's database and moves its folder, people keep using the space.
    let n = 0;
    const busy = (async () => {
      while (owner.server.restores.status(started.restoreId, "", true).state === "running") {
        n += 1;
        await owner.tool("automations.list", {}, space);
        try {
          put(join(folder(space), `dropped-${n}.txt`), "a new file\n");
        } catch {
          // The folder is being moved.
        }
      }
    })();
    const done = await settled(started.restoreId);
    await busy;
    expect(done.state, done.error ?? "").toBe("done");
    // Late file events from the swap arrive after it.
    put(join(folder(space), "after.txt"), "after the restore\n");
    await new Promise((r) => setTimeout(r, 500));
    const health = await owner.api("/api/v1/health");
    expect(health.status).toBe(200);
    await ok("automations.list", {}, space);
  });

  it("restores everything into an empty data folder through setup, then starts as that organization", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tp-setup-restore-"));
    const config = loadServerConfig({
      env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort },
      platform: "darwin",
      home: dataDir,
    });
    let restarted = false;
    const start = () =>
      startServer({
        config,
        secretKey,
        listen: "127.0.0.1:0",
        log: () => {},
        backups: {
          restic,
          fetch: s3,
          restart: () => {
            restarted = true;
          },
        },
      });
    let fresh: RunningServer = await start();
    const post = (path: string, body: unknown) =>
      fetch(`${fresh.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: fresh.url },
        body: JSON.stringify(body),
      });
    const opened = await post("/api/v1/setup/restore/open", { ...TARGET, recoveryKey });
    const body = (await opened.json()) as {
      openId: string;
      organizations: { id: string; restorePoints: { id: string }[] }[];
    };
    expect(opened.status, JSON.stringify(body)).toBe(200);
    expect(body.organizations.map((o) => o.id)).toEqual([organizationId]);
    const startedRestore = await post("/api/v1/setup/restore/start", {
      openId: body.openId,
      organizationId,
      snapshotId: "latest",
    });
    expect(startedRestore.status).toBe(202);
    await waitFor(() => restarted, 20_000, "the restore to ask for a restart");
    await fresh.stop();
    expect(applyStagedRestore(dataDir)).toMatchObject({ at: expect.any(String) });
    fresh = await start();
    try {
      expect(fresh.workspaceId).toBe(organizationId);
      const status = (await (await fetch(`${fresh.url}/api/v1/setup/restore`)).json()) as {
        state: string;
        restoredFrom: string | null;
      };
      expect(status.state).toBe("done");
      expect(status.restoredFrom).toBeTruthy();
      expect(readdirSync(join(dataDir, "spaces"))).toContain(space);
      expect(readFileSync(join(dataDir, "spaces", space, "folder", "notes.md"), "utf8")).toBe(
        "# Tides\nhigh at six\n",
      );
    } finally {
      await fresh.stop();
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "starts again after a replace was cut short with members' files in its staging, putting the space back",
    async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "tp-cut-short-"));
      const key = randomBytes(32);
      let first: OwnerServer | undefined = await startOwnerServer({
        dataDir,
        secretKey: key,
        server: { backups: { restic, fetch: s3 } },
      });
      const current = (
        await first.tool<{ id: string }>("spaces.create", {
          name: "Quay",
          runtime: "host",
          hostRisksAccepted: true,
        })
      ).body.id;
      const aside = (
        await first.tool<{ id: string }>("spaces.create", {
          name: "Quay (before restore)",
          runtime: "host",
          hostRisksAccepted: true,
        })
      ).body.id;
      // Where a replace stops when the server dies in the import: the space as it was is in the set-aside one, the
      // current one is half made, and the staging folder holds files the service account can't remove.
      put(join(dataDir, "spaces", aside, "folder", "notes.md"), "as it was\n");
      put(join(dataDir, "spaces", current, "folder", "notes.md"), "half restored\n");
      const locked = join(
        dataDir,
        "run",
        "backups",
        "restore-rst_cutshort",
        "spaces",
        current,
        "disks",
        "data",
      );
      put(join(locked, "a.txt"), "a member's file\n");
      first.server.cluster.run(
        `insert into backup_restores (id, node_id, kind, mode, snapshot_id, space_id, space_name, state, step, done,
           total, started_by, started_at, set_aside_space_id)
         values ('rst_cutshort', ?, 'space', 'replace', 'bsn_fixture', ?, 'Quay', 'running', 'Putting it in place', 2,
           3, 'usr_fixture', '2026-11-12T07:20:00Z', ?)`,
        [first.server.nodeId, current, aside],
      );
      await first.server.stop();
      first = undefined;
      chmodSync(locked, 0o555);
      let again: OwnerServer | undefined;
      try {
        again = await startOwnerServer({
          dataDir,
          secretKey: key,
          server: { backups: { restic, fetch: s3 } },
        });
        const server = again.server;
        await waitFor(
          () =>
            server.cluster.get<{ state: string }>(
              "select state from backup_restores where id = 'rst_cutshort'",
            )?.state === "failed",
          10_000,
          "the cut-short restore to be settled",
        );
        const status = server.restores.status("rst_cutshort", "usr_admin", true);
        expect(status).toMatchObject({ state: "failed", phase: null, result: null });
        expect(status.error).toBe(
          "TurnPanel stopped while this restore ran, so Quay was put back as it was. Start the restore again.",
        );
        expect(readFileSync(join(dataDir, "spaces", current, "folder", "notes.md"), "utf8")).toBe(
          "as it was\n",
        );
        expect(server.cluster.get("select id from spaces where id = ?", [aside])).toBeUndefined();
        expect((await again.api("/api/v1/health")).status).toBe(200);
        // No helper here to enter the user namespace: the folder stays, and the server runs anyway.
        expect(existsSync(locked)).toBe(true);
      } finally {
        chmodSync(locked, 0o755);
        await again?.server.stop();
      }
    },
  );
});
