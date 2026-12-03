import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { backupFixture } from "../testing/backup-fixture.js";
import { copyDatabases } from "./databases.js";
import { buildLayout, pathsView, snapshotPathFor, spacePathFor } from "./layout.js";
import { sparseCopy } from "./service.js";
import { buildView, escapeGlob } from "./view.js";

const now = new Date("2026-11-12T02:30:00Z");

describe("what a restore point holds", () => {
  it("lays the organization, each space and its databases out as the spec says", () => {
    const { dataDir, spaces } = backupFixture();
    const layout = buildLayout({ dataDir, spaces, now, secretKeyFile: "/etc/turnpanel/secret.key-missing" });
    const as = layout.entries.map((e) => e.as).sort();
    expect(as).toEqual([
      "org/audit",
      "org/node",
      "org/turnpanel.toml",
      "spaces/spc_computer/folder",
      "spaces/spc_computer/work",
      "spaces/spc_container/apps/app_tides.build",
      "spaces/spc_container/disks/data",
      "spaces/spc_container/folder",
      "spaces/spc_vm/disks/data.img",
      "spaces/spc_vm/folder",
    ]);
    expect(layout.databases.map((d) => d.as).sort()).toEqual([
      "org/audit/node_fixture/index.sqlite",
      "org/cluster.db",
      "spaces/spc_computer/space.db",
      "spaces/spc_container/apps/app_tides.sqlite",
      "spaces/spc_container/space.db",
      "spaces/spc_vm/space.db",
    ]);
    // Left out: the add-on's binaries, old logs, live database files.
    expect(layout.exclude).toContain(join(dataDir, "node/addon"));
    expect(layout.exclude).toContain(join(dataDir, "node/logs/server.log.9"));
    expect(layout.exclude).not.toContain(join(dataDir, "node/logs/server.log"));
    expect(layout.exclude).toContain(join(dataDir, "audit/node_fixture/index.sqlite"));
    expect(
      layout.entries.some(
        (e) => e.path.includes("/images") || e.path.includes("/models") || e.path.endsWith("/run"),
      ),
    ).toBe(false);
    const container = layout.spaces.find((s) => s.space.id === "spc_container");
    expect(container?.paths).toEqual({
      "/space": "spaces/spc_container/folder",
      "/data": "spaces/spc_container/disks/data",
    });
    const vm = layout.spaces.find((s) => s.space.id === "spc_vm");
    expect(vm?.paths).toEqual({ "/space": "spaces/spc_vm/folder" });
    expect(vm?.files).toContain("spaces/spc_vm/disks/data.img");
    const computer = layout.spaces.find((s) => s.space.id === "spc_computer");
    expect(computer?.paths).toEqual({
      "/space": "spaces/spc_computer/folder",
      "/work": "spaces/spc_computer/work",
    });
    const view = pathsView(layout);
    expect(view.spaces.find((s) => s.id === "spc_container")?.paths["/data"]).toBe(
      join(dataDir, "spaces/spc_container/disks/data"),
    );
  });

  it("leaves out a move's own repositories", () => {
    const { dataDir, spaces } = backupFixture();
    mkdirSync(join(dataDir, "move", "mov_fictional", "repo", "data"), { recursive: true });
    writeFileSync(join(dataDir, "move", "mov_fictional", "repo", "config"), "restic");
    const layout = buildLayout({ dataDir, spaces, now });
    expect(layout.entries.some((e) => e.as === "org/move" || e.path.includes("/move/"))).toBe(false);
    expect(layout.excluded).toContain("moves' own repositories (move/)");
  });

  it("maps a space's own paths to the snapshot and back, never to host paths", () => {
    const space = { paths: { "/space": "/spaces/spc_1/folder", "/data": "spaces/spc_1/data" } };
    expect(snapshotPathFor(space, "/space/notes/plan.md")).toBe("/spaces/spc_1/folder/notes/plan.md");
    expect(snapshotPathFor(space, "/data/")).toBe("/spaces/spc_1/data");
    expect(snapshotPathFor(space, "/etc/passwd")).toBeUndefined();
    expect(snapshotPathFor(space, "/spacey")).toBeUndefined();
    expect(spacePathFor(space, "/spaces/spc_1/data/site/index.html")).toBe("/data/site/index.html");
    expect(spacePathFor(space, "/org/cluster.db")).toBeUndefined();
  });
});

describe("the view restic backs up", () => {
  it("is hard links and copies in place of live databases without a user namespace", async () => {
    const { dataDir, spaces, root } = backupFixture();
    const layout = buildLayout({ dataDir, spaces, now });
    const copies = await copyDatabases(layout.databases, join(root, "copies"));
    const items = [
      ...layout.entries.map((e) => ({ source: e.path, as: e.as, kind: e.kind })),
      ...copies.copies.map((c) => ({ source: c.copy, as: c.as, kind: "file" as const })),
    ];
    const view = buildView({
      root: join(root, "view"),
      items,
      exclude: layout.exclude,
      useBinds: false,
      manifest: "{}\n",
    });
    expect(view.mode).toBe("links");
    expect(view.paths).toEqual(["manifest.json", "org", "spaces"]);
    const plan = join(view.root, "spaces/spc_container/folder/plan.md");
    expect(readFileSync(plan, "utf8")).toBe("# Plan\n");
    expect(statSync(plan).ino).toBe(statSync(join(dataDir, "spaces/spc_container/folder/plan.md")).ino);
    expect(existsSync(join(view.root, "org/node/addon"))).toBe(false);
    expect(existsSync(join(view.root, "org/node/logs/server.log.9"))).toBe(false);
    expect(existsSync(join(view.root, "org/node/logs/server.log"))).toBe(true);
    // The audit index is the copy, not the live file.
    const index = join(view.root, "org/audit/node_fixture/index.sqlite");
    expect(statSync(index).ino).not.toBe(statSync(join(dataDir, "audit/node_fixture/index.sqlite")).ino);
    expect(existsSync(`${index}-wal`)).toBe(false);
    const cluster = new DatabaseSync(join(view.root, "org/cluster.db"), { readOnly: true });
    expect(cluster.prepare("select text from notes").all()).toEqual([{ text: "Harbour Light Studio" }]);
    cluster.close();
    expect(lstatSync(join(view.root, "spaces/spc_vm/disks/data.img")).size).toBe(8 * 1024 * 1024);
  });

  it("is mount points, binds and excludes with the user-namespace helper", () => {
    const { dataDir, spaces, root } = backupFixture();
    const layout = buildLayout({ dataDir, spaces, now });
    const items = [
      ...layout.entries.map((e) => ({ source: e.path, as: e.as, kind: e.kind })),
      {
        source: join(root, "copies/0001.db"),
        as: "org/audit/node_fixture/index.sqlite",
        kind: "file" as const,
      },
    ];
    const view = buildView({
      root: join(root, "view"),
      items,
      exclude: layout.exclude,
      useBinds: true,
      manifest: "{}\n",
    });
    expect(view.mode).toBe("binds");
    expect(view.binds[0]?.target.split("/").length).toBeLessThanOrEqual(
      view.binds.at(-1)?.target.split("/").length ?? 0,
    );
    expect(view.binds).toContainEqual({ source: join(dataDir, "node"), target: join(view.root, "org/node") });
    expect(view.excludes).toContain(escapeGlob(join(view.root, "org/node/addon")));
    // The copy bound where the live index was isn't excluded with it; its side files are.
    expect(view.excludes).not.toContain(escapeGlob(join(view.root, "org/audit/node_fixture/index.sqlite")));
    expect(view.excludes).toContain(escapeGlob(join(view.root, "org/audit/node_fixture/index.sqlite-wal")));
    expect(existsSync(join(view.root, "org/node"))).toBe(true);
    expect(statSync(join(view.root, "org/turnpanel.toml")).size).toBe(0);
    expect(escapeGlob("/a/b[1]*?")).toBe("/a/b\\[1\\]\\*\\?");
  });
});

describe("database copies", () => {
  it("are of one moment while writes go on, and checked", async () => {
    const { dataDir, spaces, root } = backupFixture();
    const layout = buildLayout({ dataDir, spaces, now });
    const writer = new DatabaseSync(join(dataDir, "cluster.db"));
    const copying = copyDatabases(layout.databases, join(root, "copies"), { now: () => now });
    // A write after the copies began isn't in them, and isn't held up.
    writer.prepare("insert into notes values (?)").run("written during the backup");
    const result = await copying;
    writer.close();
    expect(result.consistentAt).toBe(now.toISOString());
    expect(result.failed).toEqual([]);
    const cluster = result.copies.find((c) => c.as === "org/cluster.db");
    expect(cluster).toMatchObject({ quickCheck: "ok", schemaVersion: 1 });
    expect(cluster?.sha256).toMatch(/^[0-9a-f]{64}$/);
    const copy = new DatabaseSync(cluster?.copy as string, { readOnly: true });
    expect(copy.prepare("select count(*) as n from notes").get()).toEqual({ n: 1 });
    copy.close();
  });

  it("say per-database when one isn't in WAL mode", async () => {
    const { root } = backupFixture();
    const path = join(root, "plain.db");
    const d = new DatabaseSync(path);
    d.exec("create table t (x)");
    d.close();
    const result = await copyDatabases([{ path, as: "org/plain.db", spaceId: null }], join(root, "copies2"));
    expect(result.consistentAt).toBe("per-database");
    expect(result.copies).toHaveLength(1);
  });
});

describe("sparse copies", () => {
  it("leave holes where the disk is zeros", async () => {
    const { dataDir, root } = backupFixture();
    const from = join(dataDir, "spaces/spc_vm/disks/data.img");
    const to = join(root, "disk.img");
    await sparseCopy(from, to);
    expect(statSync(to).size).toBe(8 * 1024 * 1024);
    expect(readFileSync(to).equals(readFileSync(from))).toBe(true);
    // APFS can preallocate an entire small file; copying must not exceed the source's allocation
    // (apart from the four MiB allowance), while ext4 still verifies that the holes are preserved.
    const allocation = statSync(to).blocks * 512;
    expect(allocation).toBeLessThanOrEqual(Math.max(4 * 1024 * 1024, statSync(from).blocks * 512));
  });

  it("give up past the freeze's deadline", async () => {
    const { dataDir, root } = backupFixture();
    await expect(
      sparseCopy(join(dataDir, "spaces/spc_vm/disks/data.img"), join(root, "late.img"), Date.now() - 1),
    ).rejects.toThrow(/longer/);
  });
});
