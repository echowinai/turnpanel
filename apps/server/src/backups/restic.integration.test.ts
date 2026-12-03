import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupTools } from "@turnpanel/api";
import { SETTINGS } from "@turnpanel/config";
import { describe, expect, it } from "vitest";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { backupFixture } from "../testing/backup-fixture.js";
import { SnapshotBrowser } from "./browse.js";
import { newRecoveryKey } from "./recovery-key.js";
import { NodeResticSpawner, ResticRunner } from "./restic.js";
import { BackupService } from "./service.js";
import { EngineBackupsStore } from "./store-impl.js";

/**
 * The real restic against a repository in a local folder (backups.md section 11; S3 itself is left to CI's MinIO).
 * restic comes from `restic_binary`: in a source checkout, `node scripts/bundle-restic.mjs --out restic-bundle
 * --platforms <this machine>` puts the pinned one where it is looked for.
 */
const binary = SETTINGS.resticBinary.default({
  platform: process.platform,
  inDocker: false,
  home: tmpdir(),
}) as string;
const works = spawnSync(binary, ["version"], { encoding: "utf8" });
const available = works.status === 0 && works.stdout.startsWith("restic ");
if (!available)
  console.warn(
    `Skipping the restic integration tests: no restic at ${binary} (run scripts/bundle-restic.mjs).`,
  );

function restic(repository: string, password: string, dir: string): ResticRunner {
  return new ResticRunner({
    repo: { repository, password },
    runner: new NodeResticSpawner({ binary }),
    baseEnv: { PATH: "/usr/bin:/bin", HOME: dir },
    runDir: join(dir, "run"),
    cacheDir: join(dir, "cache"),
  });
}

describe.skipIf(!available)("restic itself", () => {
  it("makes a repository, backs up, lists, adds a recovery key, forgets and checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-restic-it-"));
    const repo = join(dir, "repo");
    const view = join(dir, "view");
    mkdirSync(join(view, "spaces/spc_1/folder"), { recursive: true });
    writeFileSync(join(view, "manifest.json"), '{"format":1}\n');
    writeFileSync(join(view, "spaces/spc_1/folder/notes.md"), "# Tide tables\n");
    const r = restic(repo, "a fictional repository password", dir);
    expect(await r.exists()).toBe(false);
    await r.init();
    expect(await r.exists()).toBe(true);
    const progress: number[] = [];
    const first = await r.backup({
      paths: ["manifest.json", "spaces"],
      cwd: view,
      tags: ["turnpanel", "run:bkr_one", "space:spc_1"],
      host: "node_test",
      onProgress: (p) => progress.push(p.percentDone),
    });
    expect(first.partial).toBe(false);
    expect(first.totalFiles).toBe(2);
    writeFileSync(join(view, "spaces/spc_1/folder/notes.md"), "# Tide tables, updated\n");
    const second = await r.backup({
      paths: ["manifest.json", "spaces"],
      cwd: view,
      tags: ["turnpanel", "run:bkr_two"],
      host: "node_test",
    });
    const list = await r.snapshots({ tags: ["turnpanel"] });
    expect(list.map((s) => s.id)).toEqual([first.snapshotId, second.snapshotId]);
    expect(list[0]?.hostname).toBe("node_test");
    expect(list[0]?.tags).toContain("space:spc_1");
    // The restore point's layout is at its root, whatever folder it was made from.
    const entries = await r.ls(second.snapshotId, "/spaces/spc_1/folder");
    expect(entries.map((e) => e.path)).toContain("/spaces/spc_1/folder/notes.md");
    const { stream, done } = r.dump(second.snapshotId, "/spaces/spc_1/folder/notes.md");
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    await done;
    expect(Buffer.concat(chunks).toString()).toBe("# Tide tables, updated\n");

    // A recovery key opens it with plain restic.
    const words = newRecoveryKey();
    const keyId = await r.keyAdd(words, { host: "recovery", user: "recovery-key" });
    const byWords = restic(repo, words, dir);
    expect((await byWords.snapshots()).length).toBe(2);
    expect((await byWords.keyList()).find((k) => k.current)?.id).toBe(keyId);
    await expect(restic(repo, "not the password", dir).snapshots()).rejects.toMatchObject({
      code: "forbidden",
    });

    // Pinned survives; of the two others made today, the newest is kept.
    const pinnedId = await r.tag(first.snapshotId, { add: ["pinned"] });
    const forgot = await r.forget({
      daily: 1,
      weekly: 0,
      monthly: 0,
      tags: ["turnpanel"],
      host: "node_test",
      keepTags: ["pinned"],
    });
    expect(forgot.removed).toEqual([]);
    expect(forgot.kept.sort()).toEqual([pinnedId, second.snapshotId].sort());
    await r.tag(pinnedId, { remove: ["pinned"] });
    const after = await r.forget({
      daily: 1,
      weekly: 0,
      monthly: 0,
      tags: ["turnpanel"],
      host: "node_test",
      keepTags: ["pinned"],
      prune: true,
    });
    expect(after.removed).toHaveLength(1);
    expect((await r.snapshots()).map((s) => s.id)).toEqual([second.snapshotId]);
    expect((await r.check({ readDataSubset: "1/28" })).ok).toBe(true);
    expect((await r.stats()).totalSize).toBeGreaterThan(0);
    await r.keyRemove(keyId);
    await expect(byWords.snapshots()).rejects.toMatchObject({ code: "forbidden" });

    const out = join(dir, "restored");
    await r.restore(second.snapshotId, { target: out, include: ["/spaces/spc_1/folder/notes.md"] });
    expect(readFileSync(join(out, "spaces/spc_1/folder/notes.md"), "utf8")).toBe("# Tide tables, updated\n");
  }, 60_000);

  it("runs the whole engine against it: a managed target, a run, retention, the index and the weekly verification", async () => {
    const fixture = backupFixture();
    const dir = mkdtempSync(join(tmpdir(), "tp-restic-engine-"));
    const repo = join(dir, "repo");
    writeFileSync(join(dir, "password"), "a fictional managed password\n");
    writeFileSync(
      join(dir, "creds.json"),
      JSON.stringify({ accessKeyId: "unused", secretAccessKey: "unused" }),
    );
    writeFileSync(
      join(dir, "managed.json"),
      JSON.stringify({
        id: "local-test",
        name: "Local folder",
        repository: repo,
        credentialsFile: join(dir, "creds.json"),
        passwordFile: join(dir, "password"),
        locked: true,
      }),
    );
    await restic(repo, "a fictional managed password", dir).init();
    const db = Database.openMemory("cluster");
    const service = new BackupService({
      db,
      secrets: new WorkspaceSecrets(db, Buffer.alloc(32, 9)),
      dataDir: fixture.dataDir,
      nodeId: "node_fixture",
      version: "0.0.0-test",
      organization: () => ({ id: "wsp_fixture", name: "Harbour Light Studio" }),
      runner: new NodeResticSpawner({ binary }),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: dir },
      spaces: () => fixture.spaces,
      managedTargetFile: join(dir, "managed.json"),
    });
    await service.tick().then((ids) => Promise.all(ids.map((id) => service.waitRun(id))));
    const run = await service.startRun("local-test").wait;
    expect(run.state).toBe("ok");
    const [point] = service.listSnapshots({ targetId: "local-test" });
    expect(point?.status).toBe("ok");
    expect(point?.verifiedAt).not.toBeNull();
    const r = service.restic("local-test");
    const files = (await r.ls(point?.resticId as string, "/", { recursive: true })).map((e) => e.path);
    expect(files).toEqual(
      expect.arrayContaining([
        "/manifest.json",
        "/org/cluster.db",
        "/spaces/spc_container/disks/data/projects/site/index.html",
        "/spaces/spc_vm/disks/data.img",
        "/spaces/spc_computer/work/report.txt",
      ]),
    );
    expect(files.some((f) => f.startsWith("/org/node/addon"))).toBe(false);
    // A folder downloads as a zip named from the folder asked for, not by the restore point's own layout.
    const store = new EngineBackupsStore(service);
    const browser = new SnapshotBrowser({ store, restic: store.restic() });
    const zip = await browser.open(point?.id as string, "spc_container", "/data/projects");
    expect(zip).toMatchObject({ name: "projects.zip", as: "zip" });
    const bytes: Buffer[] = [];
    for await (const c of zip.body) bytes.push(c as Buffer);
    expect(zipNames(Buffer.concat(bytes))).toEqual(["projects/site/index.html"]);
    // A new machine reads the same index back from the repository.
    db.run("delete from backup_snapshots");
    expect(await service.rebuildIndex("local-test")).toBe(1);
    const rebuilt = service.snapshotRecord(
      service.listSnapshots({ targetId: "local-test" })[0]?.id as string,
    );
    expect(backupTools.backupManifest.parse(rebuilt.manifest)).toMatchObject({ runId: run.id });
    expect(existsSync(join(fixture.dataDir, "backup-staging", "local-test", "view"))).toBe(false);
  }, 60_000);
});

/** The file names in a zip's central directory (folders, which end in `/`, left out). */
function zipNames(zip: Buffer): string[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    if (!name.endsWith("/")) names.push(name);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return names.sort();
}
