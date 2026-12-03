import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { unpackHost } from "../spaces/migration/folders.js";
import { Database, MEMORY_PATH } from "../storage/database.js";
import { ContainerArea, GuestArea, type GuestRootFiles, HostArea, type NamespaceFiles } from "./areas.js";
import { type DiskImageReader, SnapshotBrowser } from "./browse.js";
import {
  type AreaFiles,
  beforeRestoreName,
  freeBeforeRestorePath,
  type RestoredMark,
  RestoreService,
  type RestoreServiceDeps,
  restoredSpaceName,
  restorePaths,
} from "./restore.js";
import { ALPHA, BETA, backupsKit, SNAPSHOT } from "./test-kit.js";

const noAudit = () => {};

describe('"before restore" names (backups.md section 7.2)', () => {
  it("keeps a file's extension at the end and numbers later ones", () => {
    expect(beforeRestoreName("report.pdf", 1, true)).toBe("report (before restore).pdf");
    expect(beforeRestoreName("report.pdf", 2, true)).toBe("report (before restore 2).pdf");
    expect(beforeRestoreName("app", 1, false)).toBe("app (before restore)");
    expect(beforeRestoreName("v1.2", 3, false)).toBe("v1.2 (before restore 3)");
    expect(beforeRestoreName(".env", 1, true)).toBe(".env (before restore)");
    expect(beforeRestoreName("Makefile", 1, true)).toBe("Makefile (before restore)");
  });

  it("takes the first free one", async () => {
    const taken = new Set(["/work/report (before restore).pdf", "/work/report (before restore 2).pdf"]);
    await expect(freeBeforeRestorePath("/work/report.pdf", true, async (p) => taken.has(p))).resolves.toBe(
      "/work/report (before restore 3).pdf",
    );
  });

  it("names a restored space with the restore point's day", () => {
    expect(restoredSpaceName("Alpha", "2026-11-10T02:30:00.000Z")).toBe("Alpha (10 Nov 2026)");
  });

  it("refuses whole areas and TurnPanel's own folder, and drops what another path already holds", () => {
    expect(() => restorePaths(["/work"])).toThrow(/whole area/);
    expect(() => restorePaths(["/space/.system/quarantine"])).toThrow(/TurnPanel's own/);
    expect(restorePaths(["/work/app/index.ts", "/work/app", "/space/notes.md", "/work/app"])).toEqual([
      "/space/notes.md",
      "/work/app",
    ]);
  });
});

function marksStore() {
  const marks = new Map<string, RestoredMark>();
  return {
    marks,
    api: {
      set: (id: string, m: RestoredMark) => void marks.set(id, m),
      resume: (id: string) => {
        const m = marks.get(id);
        if (!m?.paused) return false;
        marks.set(id, { ...m, paused: false });
        return true;
      },
      paused: () => [...marks].filter(([, m]) => m.paused).map(([id]) => id),
    },
  };
}

function service(
  over: Partial<RestoreServiceDeps> & { area: RestoreServiceDeps["area"] },
  images?: DiskImageReader,
) {
  const kit = backupsKit();
  const browser = images
    ? new SnapshotBrowser({ store: kit.store, restic: kit.restic, images })
    : kit.browser;
  const m = marksStore();
  const root = mkdtempSync(join(tmpdir(), "tp-restore-"));
  const db = Database.open(MEMORY_PATH, { kind: "cluster" });
  const svc = new RestoreService({
    browser,
    space: (id) =>
      id === ALPHA
        ? { id, name: "Alpha", kind: "regular", sandbox: "container", running: true }
        : id === BETA
          ? { id, name: "Beta", kind: "regular", sandbox: "vm", running: false }
          : undefined,
    ensureRunning: async () => {},
    importer: { importNew: async () => ({ spaceId: "spc_new" }), importInPlace: async () => {} },
    archiver: { setAside: async () => ({ spaceId: "spc_aside" }), putBack: async () => {} },
    marks: m.api,
    stagingDir: join(root, "staging"),
    removeStaging: async (p) => rmSync(p, { recursive: true, force: true }),
    db,
    nodeId: "node_here",
    ...over,
  });
  return { svc, kit, marks: m.marks, root, db };
}

describe("restoring files", () => {
  it("puts each item back and keeps what was there beside it, numbering later restores", async () => {
    const folder = mkdtempSync(join(tmpdir(), "tp-space-folder-"));
    writeFileSync(join(folder, "notes.md"), "edited since");
    const { svc } = service({ area: () => new HostArea(folder, "space") });
    const run = (paths: string[]) =>
      svc.restoreFiles({ snapshotId: SNAPSHOT.id, spaceId: ALPHA, paths, personId: "usr_owner" }, noAudit);
    const first = await svc.settled(run(["/space/notes.md", "/space/skills"]).restoreId);
    expect(first).toMatchObject({
      state: "done",
      filesDone: 2,
      filesTotal: 2,
      result: { spaceId: ALPHA, keptBeside: ["/space/notes (before restore).md"] },
      items: [
        { path: "/space/notes.md", keptAs: "/space/notes (before restore).md" },
        { path: "/space/skills" },
      ],
    });
    expect(readFileSync(join(folder, "notes.md"), "utf8")).toBe("# Notes from the restore point");
    expect(readFileSync(join(folder, "notes (before restore).md"), "utf8")).toBe("edited since");
    expect(readFileSync(join(folder, "skills", "drafting.md"), "utf8")).toBe("drafting skill");
    const second = await svc.settled(run(["/space/notes.md", "/space/skills"]).restoreId);
    expect(second.items).toEqual([
      { path: "/space/notes.md", keptAs: "/space/notes (before restore 2).md" },
      { path: "/space/skills", keptAs: "/space/skills (before restore)" },
    ]);
    // The temporary folder is gone, and it was in TurnPanel's own folder all along.
    expect(readdirSync(join(folder, ".system"))).toEqual([]);
  });

  it("restores a container's /work through the user namespace", async () => {
    const data = mkdtempSync(join(tmpdir(), "tp-container-data-"));
    mkdirSync(join(data, "work", "app"), { recursive: true });
    writeFileSync(join(data, "work", "app", "index.ts"), "export const answer = 41;");
    const ns: string[] = [];
    const files: NamespaceFiles = {
      exists: async (p) => {
        ns.push(`exists ${p}`);
        return existsSync(p);
      },
      move: async (a, b) => {
        ns.push(`move ${a} -> ${b}`);
        renameSync(a, b);
      },
      remove: async (p) => {
        ns.push(`remove ${p}`);
        rmSync(p, { recursive: true, force: true });
      },
    };
    const { svc, kit } = service({ area: (_s, area) => new ContainerArea(data, area, files) });
    const done = await svc.settled(
      svc.restoreFiles(
        { snapshotId: SNAPSHOT.id, spaceId: ALPHA, paths: ["/work/app/index.ts"], personId: "usr_owner" },
        noAudit,
      ).restoreId,
    );
    expect(done.items).toEqual([
      { path: "/work/app/index.ts", keptAs: "/work/app/index (before restore).ts" },
    ]);
    expect(readFileSync(join(data, "work", "app", "index.ts"), "utf8")).toBe("export const answer = 42;");
    expect(kit.usernsCalls).toContain(true);
    expect(ns.some((l) => l.startsWith("move ") && l.includes(".turnpanel-restore-"))).toBe(true);
    expect(ns.at(-1)).toMatch(/^remove .*\.turnpanel-restore-/);
  });

  it("starts a stopped VM and restores its /data through the guest agent", async () => {
    // The VM's disk: a host folder standing in for /data, with /work in it.
    const vm = mkdtempSync(join(tmpdir(), "tp-vm-"));
    mkdirSync(join(vm, "data", "work"), { recursive: true });
    writeFileSync(join(vm, "data", "work", "site.html"), "<p>now</p>");
    const inVm = (p: string) => join(vm, p.startsWith("/work") ? `data${p}` : p);
    const guest: GuestRootFiles = {
      exists: async (p) => existsSync(inVm(p)),
      unpack: async (root, pieces) => {
        await unpackHost(inVm(root), pieces);
      },
      move: async (a, b) => renameSync(inVm(a), inVm(b)),
      remove: async (p) => rmSync(inVm(p), { recursive: true, force: true }),
    };
    const images: DiskImageReader = {
      list: async () => [{ name: "site.html", type: "file", size: 15, mtime: "", mode: "-rw-rw-r--" }],
      open: async (_ref, inner) => {
        expect(inner).toBe("/work/site.html");
        const dir = mkdtempSync(join(tmpdir(), "tp-image-"));
        writeFileSync(join(dir, "site.html"), "<p>restored</p>");
        const { packHost } = await import("../spaces/migration/folders.js");
        const { Readable } = await import("node:stream");
        return Readable.from(packHost(dir, { exclude: [], leaveOutRebuildable: false }));
      },
    };
    const started: string[] = [];
    const { svc } = service(
      {
        area: (_s, area) => new GuestArea(area, guest, images) as AreaFiles,
        ensureRunning: async (id) => void started.push(id),
      },
      images,
    );
    const done = await svc.settled(
      svc.restoreFiles(
        { snapshotId: SNAPSHOT.id, spaceId: BETA, paths: ["/work/site.html"], personId: "usr_owner" },
        noAudit,
      ).restoreId,
    );
    expect(done).toMatchObject({
      state: "done",
      items: [{ path: "/work/site.html", keptAs: "/work/site (before restore).html" }],
    });
    expect(started).toEqual([BETA]);
    expect(readFileSync(join(vm, "data", "work", "site.html"), "utf8")).toBe("<p>restored</p>");
    expect(readFileSync(join(vm, "data", "work", "site (before restore).html"), "utf8")).toBe("<p>now</p>");
    expect(readdirSync(join(vm, "data", "work")).sort()).toEqual(["site (before restore).html", "site.html"]);
  });

  it("refuses a space that no longer exists, pointing to restoring it as a new space", () => {
    const { svc } = service({ area: () => new HostArea(tmpdir(), "space"), space: () => undefined });
    expect(() =>
      svc.restoreFiles(
        { snapshotId: SNAPSHOT.id, spaceId: ALPHA, paths: ["/space/notes.md"], personId: "usr_owner" },
        noAudit,
      ),
    ).toThrow(/Restore the whole space as a new one/);
  });
});

describe("restoring a space (backups.md section 7.3)", () => {
  it("new: imports the restore point's part as a new, paused space named with its day", async () => {
    const seen: { from: string; name: string; files: string[] }[] = [];
    const { svc, marks } = service({
      area: () => new HostArea(tmpdir(), "space"),
      importer: {
        importNew: async (o) => {
          seen.push({ from: o.from, name: o.name, files: readdirSync(join(o.from, "folder")).sort() });
          expect(lstatSync(join(o.from, "space.db")).isFile()).toBe(true);
          return { spaceId: "spc_new" };
        },
        importInPlace: async () => {
          throw new Error("not this one");
        },
      },
    });
    const done = await svc.settled(
      svc.restoreSpace({ snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "new", personId: "usr_ada" }, noAudit)
        .restoreId,
    );
    expect(done).toMatchObject({
      state: "done",
      kind: "space",
      mode: "new",
      phase: null,
      result: { spaceId: "spc_new", spaceName: "Alpha (10 Nov 2026)" },
    });
    expect(seen).toEqual([
      {
        from: expect.stringContaining(`spaces/${ALPHA}`),
        name: "Alpha (10 Nov 2026)",
        files: ["empty", "notes.md", "skills"],
      },
    ]);
    expect(marks.get("spc_new")).toEqual({
      snapshotId: SNAPSHOT.id,
      at: SNAPSHOT.at,
      by: "usr_ada",
      how: "new",
      paused: true,
    });
    // The staging folder is removed afterwards.
    expect(existsSync(seen[0]?.from as string)).toBe(false);
  });

  it("replace: archives the current space for 7 days, then restores in its place, paused", async () => {
    const steps: string[] = [];
    const { svc, marks } = service({
      area: () => new HostArea(tmpdir(), "space"),
      archiver: {
        setAside: async (id, o) => {
          steps.push(`aside ${id} as "${o.name}" for ${o.keepDays} days`);
          return { spaceId: "spc_aside" };
        },
        putBack: async () => void steps.push("put back"),
      },
      importer: {
        importNew: async () => ({ spaceId: "spc_never" }),
        importInPlace: async (o) => void steps.push(`in place ${o.spaceId}`),
      },
    });
    const done = await svc.settled(
      svc.restoreSpace(
        { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "replace", personId: "usr_owner" },
        noAudit,
      ).restoreId,
    );
    expect(done).toMatchObject({
      state: "done",
      filesDone: 3,
      filesTotal: 3,
      result: { spaceId: ALPHA, spaceName: "Alpha", setAsideSpaceId: "spc_aside" },
    });
    expect(steps).toEqual([`aside ${ALPHA} as "Alpha (before restore)" for 7 days`, `in place ${ALPHA}`]);
    expect(marks.get(ALPHA)).toMatchObject({ how: "replace", paused: true });
    expect(svc.resume([ALPHA])).toEqual([ALPHA]);
    expect(marks.get(ALPHA)?.paused).toBe(false);
  });

  it("replace: puts the archived space back when the restore fails", async () => {
    const steps: string[] = [];
    const { svc, marks } = service({
      area: () => new HostArea(tmpdir(), "space"),
      archiver: {
        setAside: async () => ({ spaceId: "spc_aside" }),
        putBack: async (aside, id) => void steps.push(`put back ${aside} as ${id}`),
      },
      importer: {
        importNew: async () => ({ spaceId: "spc_never" }),
        importInPlace: async () => {
          throw new Error("disk full");
        },
      },
    });
    const done = await svc.settled(
      svc.restoreSpace(
        { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "replace", personId: "usr_owner" },
        noAudit,
      ).restoreId,
    );
    expect(done.state).toBe("failed");
    expect(done.result).toBeNull();
    expect(steps).toEqual([`put back spc_aside as ${ALPHA}`]);
    expect(marks.has(ALPHA)).toBe(false);
  });

  it("replace needs the space to exist; new works for one that is gone", async () => {
    const { svc } = service({ area: () => new HostArea(tmpdir(), "space"), space: () => undefined });
    expect(() =>
      svc.restoreSpace(
        { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "replace", personId: "usr_owner" },
        noAudit,
      ),
    ).toThrow(/nothing to replace/);
    const run = svc.restoreSpace(
      { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "new", personId: "usr_owner" },
      noAudit,
    );
    await expect(svc.settled(run.restoreId)).resolves.toMatchObject({ state: "done" });
  });
});

describe("restore status across a restart", () => {
  it("answers a finished restore's status from backup_restores after the service starts again", async () => {
    const folder = mkdtempSync(join(tmpdir(), "tp-space-folder-"));
    const first = service({ area: () => new HostArea(folder, "space") });
    const started = first.svc.restoreFiles(
      { snapshotId: SNAPSHOT.id, spaceId: ALPHA, paths: ["/space/notes.md"], personId: "usr_owner" },
      noAudit,
    );
    const done = await first.svc.settled(started.restoreId);
    expect(done.state).toBe("done");
    const again = service({ area: () => new HostArea(folder, "space"), db: first.db });
    expect(again.svc.status(started.restoreId, "usr_owner", false)).toEqual(done);
    // Still only for whoever started it and organization admins.
    expect(() => again.svc.status(started.restoreId, "usr_other", false)).toThrow(/no such restore/);
    expect(again.svc.status(started.restoreId, "usr_admin", true).state).toBe("done");
  });

  it("marks a restore cut short by a stop as failed, putting a set-aside space back first", async () => {
    const steps: string[] = [];
    const never = new Promise<void>(() => {});
    const first = service({
      area: () => new HostArea(tmpdir(), "space"),
      archiver: { setAside: async () => ({ spaceId: "spc_aside" }), putBack: async () => {} },
      // The import never ends: the server stops in the middle of it.
      importer: { importNew: async () => ({ spaceId: "spc_never" }), importInPlace: () => never },
    });
    const started = first.svc.restoreSpace(
      { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "replace", personId: "usr_admin" },
      noAudit,
    );
    await vi.waitFor(() =>
      expect(
        first.db.get<{ set_aside_space_id: string }>("select set_aside_space_id from backup_restores")
          ?.set_aside_space_id,
      ).toBe("spc_aside"),
    );
    const again = service({
      area: () => new HostArea(tmpdir(), "space"),
      db: first.db,
      archiver: {
        setAside: async () => ({ spaceId: "spc_unused" }),
        putBack: async (aside, id) => void steps.push(`put back ${aside} as ${id}`),
      },
    });
    expect(await again.svc.recover()).toBe(1);
    expect(steps).toEqual([`put back spc_aside as ${ALPHA}`]);
    const status = again.svc.status(started.restoreId, "usr_admin", true);
    expect(status).toMatchObject({ state: "failed", phase: null, result: null });
    expect(status.error).toMatch(/Alpha was put back as it was/);
    // Another node's restores are its own to recover.
    expect(
      await service({
        area: () => new HostArea(tmpdir(), "space"),
        db: first.db,
        nodeId: "node_other",
      }).svc.recover(),
    ).toBe(0);
  });
});

describe("a restore's staging folder", () => {
  it("is removed when the restore ends, and one that won't go is logged, not failed", async () => {
    const removed: string[] = [];
    const logged: string[] = [];
    const { svc, root } = service({
      area: () => new HostArea(tmpdir(), "space"),
      removeStaging: async (p) => {
        removed.push(p);
        throw Object.assign(new Error(`EACCES: permission denied, rmdir '${p}/spaces'`), { code: "EACCES" });
      },
      log: (line) => logged.push(line),
    });
    const done = await svc.settled(
      svc.restoreSpace(
        { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "new", personId: "usr_owner" },
        noAudit,
      ).restoreId,
    );
    expect(done.state).toBe("done");
    const staging = join(root, "staging", `restore-${done.restoreId}`);
    expect(removed).toEqual([staging]);
    expect(logged.join("\n")).toContain(`Couldn't remove ${staging}`);
  });

  it("doesn't stop a replace cut short from putting the space back, and the status says why it failed", async () => {
    const steps: string[] = [];
    const logged: string[] = [];
    const first = service({
      area: () => new HostArea(tmpdir(), "space"),
      importer: {
        importNew: async () => ({ spaceId: "spc_never" }),
        importInPlace: () => new Promise(() => {}),
      },
    });
    const started = first.svc.restoreSpace(
      { snapshotId: SNAPSHOT.id, spaceId: ALPHA, mode: "replace", personId: "usr_admin" },
      noAudit,
    );
    await vi.waitFor(() =>
      expect(
        first.db.get<{ set_aside_space_id: string }>("select set_aside_space_id from backup_restores")
          ?.set_aside_space_id,
      ).toBe("spc_aside"),
    );
    // The server stopped there; members' files in the staging folder can't be removed by the service account.
    const again = service({
      area: () => new HostArea(tmpdir(), "space"),
      db: first.db,
      archiver: {
        setAside: async () => ({ spaceId: "spc_unused" }),
        putBack: async (aside, id) => void steps.push(`put back ${aside} as ${id}`),
      },
      removeStaging: async (p) => {
        steps.push("remove staging");
        throw Object.assign(new Error(`EACCES: permission denied, unlink '${p}/spaces/a.txt'`), {
          code: "EACCES",
        });
      },
      log: (line) => logged.push(line),
    });
    expect(await again.svc.recover()).toBe(1);
    expect(steps).toEqual([`put back spc_aside as ${ALPHA}`, "remove staging"]);
    const status = again.svc.status(started.restoreId, "usr_admin", true);
    expect(status).toMatchObject({ state: "failed", phase: null, result: null });
    expect(status.error).toBe(
      "TurnPanel stopped while this restore ran, so Alpha was put back as it was. Start the restore again.",
    );
    expect(logged.join("\n")).toContain(`restore-${started.restoreId}`);
  });
});

describe("which way reaches an area", () => {
  it("uses the host for /space and host spaces, the namespace for containers and the guest agent for VMs", async () => {
    const { chooseArea, ContainerArea: C, GuestArea: G, HostArea: H } = await import("./areas.js");
    const ns: NamespaceFiles = { exists: async () => false, move: async () => {}, remove: async () => {} };
    let running = false;
    const guest: GuestRootFiles = {
      exists: async () => false,
      unpack: async () => {},
      move: async () => {},
      remove: async () => {},
    };
    const pick = chooseArea({
      folder: (id) => `/data/spaces/${id}/folder`,
      workdir: () => "/srv/turnpanel",
      containerData: (id) => `/data/spaces/${id}/disks/data`,
      ns,
      guest: () => (running ? guest : undefined),
      images: undefined,
    });
    const container = { id: ALPHA, kind: "regular", sandbox: "container" };
    const vm = { id: BETA, kind: "regular", sandbox: "vm" };
    expect(pick(container, "space", "usr_owner")).toBeInstanceOf(H);
    expect(pick(container, "work", "usr_owner")).toBeInstanceOf(C);
    expect(pick(container, "work", "usr_owner").target("/work/app")).toBe(
      `/data/spaces/${ALPHA}/disks/data/work/app`,
    );
    expect(pick({ id: "spc_computer", kind: "super" }, "work", "usr_owner").target("/work/todo.txt")).toBe(
      "/srv/turnpanel/todo.txt",
    );
    expect(() => pick(vm, "data", "usr_owner")).toThrow(/isn't running/);
    running = true;
    expect(pick(vm, "data", "usr_owner")).toBeInstanceOf(G);
  });

  it("reaches a VM's files as root through the guest agent, whoever is restoring", async () => {
    const { guestRootFiles } = await import("./areas.js");
    const calls: string[] = [];
    const files = guestRootFiles({
      rootFs: {
        exists: async (p) => {
          calls.push(`exists ${p}`);
          return p === "/data/notes.md";
        },
        move: async (a, b) => void calls.push(`move ${a} ${b}`),
        remove: async (p) => void calls.push(`remove ${p}`),
      },
      pack: {
        write: async (root, pieces) => {
          for await (const _ of pieces);
          calls.push(`unpack ${root}`);
          return { files: 1, dirs: 0, links: 0 };
        },
      },
    });
    expect(await files.exists("/data/notes.md")).toBe(true);
    expect(await files.exists("/home/m-ben/private.txt")).toBe(false);
    await files.unpack("/data/.turnpanel-restore-r1", (async function* () {})());
    await files.move("/data/.turnpanel-restore-r1/notes.md", "/data/notes.md");
    await files.remove("/data/.turnpanel-restore-r1");
    expect(calls).toEqual([
      "exists /data/notes.md",
      "exists /home/m-ben/private.txt",
      "unpack /data/.turnpanel-restore-r1",
      "move /data/.turnpanel-restore-r1/notes.md /data/notes.md",
      "remove /data/.turnpanel-restore-r1",
    ]);
  });
});

describe("a folder that is gone since", () => {
  it("comes back around a restored file", async () => {
    const folder = mkdtempSync(join(tmpdir(), "tp-space-folder-"));
    const { svc } = service({ area: () => new HostArea(folder, "space") });
    const done = await svc.settled(
      svc.restoreFiles(
        {
          snapshotId: SNAPSHOT.id,
          spaceId: ALPHA,
          paths: ["/space/skills/drafting.md"],
          personId: "usr_owner",
        },
        noAudit,
      ).restoreId,
    );
    expect(done.state).toBe("done");
    expect(readFileSync(join(folder, "skills", "drafting.md"), "utf8")).toBe("drafting skill");
  });
});
