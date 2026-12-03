import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { bootstrapNode } from "./bootstrap.js";
import { loadOrCreateNodeIdentity } from "./node-identity.js";

let db: Database | undefined;
afterEach(() => db?.close());

describe("node bootstrap", () => {
  it("keeps the same node identity across starts, with a private key only the owner can read", () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-node-"));
    const a = loadOrCreateNodeIdentity(dir, "studio-mac");
    const b = loadOrCreateNodeIdentity(dir, "ignored");
    expect(b.id).toBe(a.id);
    expect(b.name).toBe("studio-mac");
    expect(b.publicKeyText).toBe(a.publicKeyText);
    if (process.platform !== "win32") expect(statSync(join(dir, "node", "node.key")).mode & 0o077).toBe(0);
  });

  it("creates the organization, node and Super Space once", () => {
    db = Database.openMemory("cluster");
    const node = loadOrCreateNodeIdentity(mkdtempSync(join(tmpdir(), "tp-node-")), "studio-mac");
    const first = bootstrapNode(db, node, { vms: true });
    const again = bootstrapNode(db, node, { vms: true });
    expect(first.firstStart).toBe(true);
    expect(again.firstStart).toBe(false);
    expect(again.superSpaceId).toBe(first.superSpaceId);
    expect(again.joinRecordHash).toBe(first.joinRecordHash);
    expect(db.all("select id from spaces where kind = 'super'")).toHaveLength(1);
  });

  it("makes no Super Space for a witness, and writes nothing on a restart that changes nothing", () => {
    db = Database.openMemory("cluster");
    const node = loadOrCreateNodeIdentity(mkdtempSync(join(tmpdir(), "tp-node-")), "small-box");
    bootstrapNode(db, node, { vms: false });
    // The directory says this node is a witness: it holds the directory and runs nothing.
    db.run("delete from spaces where kind = 'super'");
    db.run("update nodes set witness = 1, voter = 0 where id = ?", [node.id]);
    db.startCapture();
    const again = bootstrapNode(db, node, { vms: false });
    expect(again.superSpaceId).toBe("");
    expect(db.all("select id from spaces where kind = 'super'")).toHaveLength(0);
    // Nothing differed, so nothing was written for the other nodes to hear about.
    expect(db.takeChanges()).toBeUndefined();
  });

  it("refuses to start a node that was removed", () => {
    db = Database.openMemory("cluster");
    const node = loadOrCreateNodeIdentity(mkdtempSync(join(tmpdir(), "tp-node-")), "old-box");
    bootstrapNode(db, node, { vms: false });
    db.run("update nodes set removed_at = '2026-10-01T00:00:00Z' where id = ?", [node.id]);
    expect(() => bootstrapNode(db as Database, node, { vms: false })).toThrow(/removed/);
  });
});
