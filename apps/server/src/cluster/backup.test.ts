import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bootstrapNode } from "../nodes/bootstrap.js";
import { loadOrCreateNodeIdentity } from "../nodes/node-identity.js";
import { generateNodeSecretKey } from "../secrets/node-key.js";
import { SecretStore } from "../secrets/store.js";
import { loadOrCreateWorkspaceDataKey } from "../secrets/workspace-key.js";
import { Database } from "../storage/database.js";
import { createBackup, restoreBackup } from "./backup.js";
import { Directory } from "./directory.js";

const roots: string[] = [];
const opened: Database[] = [];
/** Opens a database that is closed when the file ends: Windows will not delete a folder holding an open file. */
function openDb(...args: Parameters<typeof Database.open>): Database {
  const db = Database.open(...args);
  opened.push(db);
  return db;
}
afterAll(() => {
  for (const db of opened) {
    try {
      db.close();
    } catch {
      // Closed already.
    }
  }
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tmp(name: string): string {
  const d = mkdtempSync(join(tmpdir(), `tp-backup-${name}-`));
  roots.push(d);
  return d;
}

/** A data folder as a node leaves it: identity, directory, a space with a secret, audit log, a model that must not be backed up. */
function dataFolder() {
  const dir = tmp("data");
  const identity = loadOrCreateNodeIdentity(dir, "studio");
  const db = openDb(join(dir, "cluster.db"), { kind: "cluster" });
  bootstrapNode(db, identity, { vms: true });
  const secretKey = generateNodeSecretKey();
  const dataKey = loadOrCreateWorkspaceDataKey(db, identity.id, secretKey);
  const spaceId = "spc_report";
  db.run(
    "insert into spaces (id, name, kind, home_node_id, resources, network_policy, created_at) values (?, 'Weekly report', 'regular', ?, '{}', '{}', '2026-01-01T00:00:00Z')",
    [spaceId, identity.id],
  );
  const root = join(dir, "spaces", spaceId);
  mkdirSync(join(root, "folder"), { recursive: true });
  writeFileSync(join(root, "folder", "notes.md"), "Quarterly numbers for Sam Rivera\n");
  const disk = openSync(join(root, "data.img"), "w");
  writeSync(disk, Buffer.alloc(3 * 1024 * 1024, 7));
  closeSync(disk);
  const spaceDb = openDb(join(root, "space.db"), { kind: "space" });
  new SecretStore(spaceId, spaceDb, secretKey).put({
    name: "SMTP_PASSWORD",
    scope: "space",
    userId: null,
    binding: { mode: "env", env: "SMTP_PASSWORD" },
    value: "hunter2-but-fictional",
    by: "usr_sam",
  });
  spaceDb.close();
  mkdirSync(join(dir, "audit", identity.id), { recursive: true });
  writeFileSync(join(dir, "audit", identity.id, "000001.jsonl"), '{"seq":1}\n');
  mkdirSync(join(dir, "models"), { recursive: true });
  writeFileSync(join(dir, "models", "huge.gguf"), "not backed up");
  return { dir, db, identity, secretKey, dataKey, spaceId };
}

describe("backups", () => {
  it("leaves volatile Chromium caches out while preserving cookies and user files", async () => {
    const src = dataFolder();
    const profileRoots = [
      join(src.dir, "super", src.identity.id, "browser"),
      join(src.dir, "spaces", src.spaceId, "browser"),
    ];
    for (const profile of profileRoots) {
      mkdirSync(join(profile, "GPUPersistentCache", "DawnGraphiteCache"), { recursive: true });
      writeFileSync(join(profile, "GPUPersistentCache", "DawnGraphiteCache", "cache.db"), "volatile");
      mkdirSync(join(profile, "Default"), { recursive: true });
      writeFileSync(join(profile, "Default", "Cookies"), "saved session");
      writeFileSync(
        join(profile, "Default", ".com.google.chrome.for.testing.SCT Auditing Pending Reports.ABC"),
        "temporary",
      );
    }
    const userCache = join(src.dir, "spaces", src.spaceId, "folder", "browser", "GPUCache");
    mkdirSync(userCache, { recursive: true });
    writeFileSync(join(userCache, "notes.md"), "user-owned files");
    const out = join(tmp("out"), "profiles.tpbackup");
    await createBackup({ dataDir: src.dir, out, nodeSecretKey: src.secretKey });
    const target = join(tmp("restore"), "data");
    await restoreBackup({
      file: out,
      dataDir: target,
      nodeSecretKey: generateNodeSecretKey(),
      dataKey: src.dataKey,
    });
    for (const rel of [join("super", src.identity.id, "browser"), join("spaces", src.spaceId, "browser")]) {
      expect(existsSync(join(target, rel, "GPUPersistentCache"))).toBe(false);
      expect(
        existsSync(
          join(target, rel, "Default", ".com.google.chrome.for.testing.SCT Auditing Pending Reports.ABC"),
        ),
      ).toBe(false);
      expect(readFileSync(join(target, rel, "Default", "Cookies"), "utf8")).toBe("saved session");
    }
    expect(
      readFileSync(join(target, "spaces", src.spaceId, "folder", "browser", "GPUCache", "notes.md"), "utf8"),
    ).toBe("user-owned files");
  });

  it("backs up a data folder and restores it into a new one, with secrets re-encrypted for the restoring node", async () => {
    const src = dataFolder();
    const out = join(tmp("out"), "all.tpbackup");
    const made = await createBackup({ dataDir: src.dir, out, nodeSecretKey: src.secretKey });
    expect(made).toMatchObject({ kind: "data", keyKind: "workspace" });
    // Windows has no POSIX modes.
    if (process.platform !== "win32") expect(statSync(out).mode & 0o077).toBe(0);
    // Nothing readable in the file: no plaintext secret, path or note.
    const bytes = readFileSync(out).toString("latin1");
    expect(bytes).not.toContain("hunter2-but-fictional");
    expect(bytes).not.toContain("Quarterly numbers");
    expect(bytes).not.toContain("notes.md");

    const target = join(tmp("restore"), "data");
    const otherNodeKey = generateNodeSecretKey();
    const result = await restoreBackup({
      file: out,
      dataDir: target,
      nodeSecretKey: otherNodeKey,
      dataKey: src.dataKey,
    });
    expect(result).toEqual({ kind: "data", spaces: [src.spaceId] });
    expect(readFileSync(join(target, "spaces", src.spaceId, "folder", "notes.md"), "utf8")).toBe(
      "Quarterly numbers for Sam Rivera\n",
    );
    expect(readFileSync(join(target, "audit", src.identity.id, "000001.jsonl"), "utf8")).toBe('{"seq":1}\n');
    expect(existsSync(join(target, "models"))).toBe(false);
    expect(
      readFileSync(join(target, "spaces", src.spaceId, "data.img")).equals(Buffer.alloc(3 * 1024 * 1024, 7)),
    ).toBe(true);

    const db = openDb(join(target, "spaces", src.spaceId, "space.db"), { kind: "space" });
    const store = new SecretStore(src.spaceId, db, otherNodeKey);
    expect(store.reveal(store.list()[0]?.id as string)).toBe("hunter2-but-fictional");
    expect(() =>
      new SecretStore(src.spaceId, db, src.secretKey).reveal(store.list()[0]?.id as string),
    ).toThrow();
    db.close();
    // The directory comes back with this node's own wrapping of the workspace key.
    const cluster = openDb(join(target, "cluster.db"), { kind: "cluster" });
    const mine = loadOrCreateWorkspaceDataKey(cluster, src.identity.id, otherNodeKey);
    expect(mine.equals(src.dataKey)).toBe(true);
    cluster.close();
  }, 60_000);

  it("refuses to restore over a data folder that has things in it", async () => {
    const src = dataFolder();
    const out = join(tmp("out"), "all.tpbackup");
    await createBackup({ dataDir: src.dir, out, nodeSecretKey: src.secretKey });
    await expect(
      restoreBackup({ file: out, dataDir: src.dir, nodeSecretKey: src.secretKey }),
    ).rejects.toThrow(/isn't empty/);
  });

  it("opens a passphrase backup on a machine with nothing of the organization, and refuses a wrong passphrase", async () => {
    const src = dataFolder();
    const out = join(tmp("out"), "pass.tpbackup");
    await createBackup({
      dataDir: src.dir,
      out,
      nodeSecretKey: src.secretKey,
      passphrase: "correct horse battery",
    });
    const target = join(tmp("restore"), "data");
    await expect(
      restoreBackup({ file: out, dataDir: target, nodeSecretKey: generateNodeSecretKey() }),
    ).rejects.toThrow(/passphrase/);
    await expect(
      restoreBackup({
        file: out,
        dataDir: target,
        nodeSecretKey: generateNodeSecretKey(),
        passphrase: "wrong one entirely",
      }),
    ).rejects.toThrow(/key or passphrase is wrong/);
    const fresh = generateNodeSecretKey();
    await restoreBackup({
      file: out,
      dataDir: target,
      nodeSecretKey: fresh,
      passphrase: "correct horse battery",
    });
    const db = openDb(join(target, "spaces", src.spaceId, "space.db"), { kind: "space" });
    const store = new SecretStore(src.spaceId, db, fresh);
    expect(store.reveal(store.list()[0]?.id as string)).toBe("hunter2-but-fictional");
    db.close();
    const cluster = openDb(join(target, "cluster.db"), { kind: "cluster" });
    expect(loadOrCreateWorkspaceDataKey(cluster, src.identity.id, fresh).equals(src.dataKey)).toBe(true);
    cluster.close();
  }, 60_000);

  it("detects a damaged or cut-short backup", async () => {
    const src = dataFolder();
    const out = join(tmp("out"), "all.tpbackup");
    await createBackup({ dataDir: src.dir, out, nodeSecretKey: src.secretKey });
    const bytes = readFileSync(out);
    const flipped = Buffer.from(bytes);
    flipped[flipped.length - 100] = (flipped[flipped.length - 100] ?? 0) ^ 0xff;
    const bad = join(tmp("out"), "flipped.tpbackup");
    writeFileSync(bad, flipped);
    await expect(
      restoreBackup({
        file: bad,
        dataDir: join(tmp("r"), "d"),
        nodeSecretKey: src.secretKey,
        dataKey: src.dataKey,
      }),
    ).rejects.toThrow(/damaged|cut short|changed/);
    const short = join(tmp("out"), "short.tpbackup");
    writeFileSync(short, bytes);
    truncateSync(short, bytes.length - 40);
    await expect(
      restoreBackup({
        file: short,
        dataDir: join(tmp("r"), "d"),
        nodeSecretKey: src.secretKey,
        dataKey: src.dataKey,
      }),
    ).rejects.toThrow(/damaged|cut short|changed/);
    // Nothing half-restored is left behind.
    const left = join(tmp("r"), "d");
    await restoreBackup({
      file: short,
      dataDir: left,
      nodeSecretKey: src.secretKey,
      dataKey: src.dataKey,
    }).catch(() => undefined);
    expect(existsSync(left) ? readdirSync(left) : []).toEqual([]);
  }, 60_000);

  it("backs up one space and restores it on another node, making that node the home", async () => {
    const src = dataFolder();
    const out = join(tmp("out"), "space.tpbackup");
    const directory = new Directory({ db: src.db });
    const made = await createBackup({
      dataDir: src.dir,
      out,
      nodeSecretKey: src.secretKey,
      space: src.spaceId,
      directory,
    });
    expect(made.kind).toBe("space");

    // Another node of the same workspace: it has the directory (with the space homed on the first node).
    const other = tmp("other");
    const otherIdentity = loadOrCreateNodeIdentity(other, "laptop");
    const otherDb = openDb(join(other, "cluster.db"), { kind: "cluster" });
    otherDb.run("insert into workspace (id, name, created_at) values ('wsp_1', 'W', '2026-01-01T00:00:00Z')");
    for (const n of [src.identity, otherIdentity]) {
      otherDb.run(
        "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, voter, joined_at) values (?, ?, ?, 'x', 'linux', 'x64', 1, '2026-01-01T00:00:00Z')",
        [n.id, n.name, n.publicKeyText],
      );
    }
    otherDb.run(
      "insert into spaces (id, name, kind, home_node_id, resources, network_policy, created_at) values (?, 'Weekly report', 'regular', ?, '{}', '{}', '2026-01-01T00:00:00Z')",
      [src.spaceId, src.identity.id],
    );
    const otherKey = generateNodeSecretKey();
    const result = await restoreBackup({
      file: out,
      dataDir: other,
      nodeSecretKey: otherKey,
      dataKey: src.dataKey,
      directory: new Directory({ db: otherDb }),
      selfId: otherIdentity.id,
    });
    expect(result).toEqual({ kind: "space", spaces: [src.spaceId] });
    expect(
      otherDb.get<{ home_node_id: string }>("select home_node_id from spaces where id = ?", [src.spaceId])
        ?.home_node_id,
    ).toBe(otherIdentity.id);
    const db = openDb(join(other, "spaces", src.spaceId, "space.db"), { kind: "space" });
    const store = new SecretStore(src.spaceId, db, otherKey);
    expect(store.reveal(store.list()[0]?.id as string)).toBe("hunter2-but-fictional");
    db.close();
    // Restoring again over the same files is refused rather than overwriting them.
    await expect(
      restoreBackup({ file: out, dataDir: other, nodeSecretKey: otherKey, dataKey: src.dataKey }),
    ).rejects.toThrow(/already has files/);
  }, 60_000);
});
