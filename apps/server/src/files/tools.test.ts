import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileTools, type Principal } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit } from "../testing/fakes.js";
import { SpaceFiles } from "./space-files.js";
import { registerFileTools } from "./tools.js";

const SPACE = "spc_alpha";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "tp-open-"));
  const folder = join(root, "folder");
  mkdirSync(folder);
  mkdirSync(join(folder, "output"));
  symlinkSync("output", join(folder, "latest"), "dir");
  symlinkSync("gone", join(folder, "dangling"), "dir");
  symlinkSync(root, join(folder, "outside"), "dir");
  writeFileSync(join(folder, "report.pdf"), "%PDF-1.7 fictional");
  const facts = new FakeFacts().person("usr_sam", "member").space(SPACE).member("usr_sam", SPACE, "member");
  const registry = new ToolRegistry(
    new Broker(facts),
    new MemoryAudit(),
    Object.values(fileTools).filter(
      (t): t is typeof fileTools.filesOpen => typeof t === "object" && t !== null && "exposure" in t,
    ),
  );
  const opened: string[] = [];
  registerFileTools(registry, {
    files: new SpaceFiles({
      folder: () => folder,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-sam",
    }),
    openLocally: async (p) => {
      opened.push(p);
    },
  });
  const as = (origin: Principal["origin"]): Principal => ({
    caller: "session",
    personId: "usr_sam",
    spaces: "all",
    origin,
  });
  const open = (origin: Principal["origin"], path: string) =>
    registry.call({ principal: as(origin), tool: "files.open", space: SPACE, input: { path } });
  const resolve = (path: string) =>
    registry.call({ principal: as("lan"), tool: "files.resolve", space: SPACE, input: { path } });
  const read = (caller: "session" | "key", path: string) =>
    registry.call({ principal: { ...as("lan"), caller }, tool: "files.read", space: SPACE, input: { path } });
  return { open, opened, folder, resolve, read };
}

describe("files.open", () => {
  it("opens the file on this computer for a person at it, and tells anyone else to download it", async () => {
    const { open, opened, folder } = setup();
    await expect(open("local", "/space/report.pdf")).resolves.toEqual({ opened: true });
    expect(opened).toEqual([join(folder, "report.pdf")]);
    await expect(open("lan", "/space/report.pdf")).resolves.toEqual({ opened: false, reason: "remote" });
    await expect(open("outside", "/space/report.pdf")).resolves.toEqual({ opened: false, reason: "remote" });
    expect(opened).toHaveLength(1);
  });

  it("returns a Files link for folders and folder symlinks with no native open", async () => {
    const { open, opened } = setup();
    await expect(open("local", "/space/output")).resolves.toEqual({
      opened: false,
      reason: "folder",
      link: `/spaces/${SPACE}/files?path=%2Fspace%2Foutput`,
    });
    await expect(open("outside", "/space/latest")).resolves.toMatchObject({ reason: "folder" });
    expect(opened).toEqual([]);
  });

  it("refuses a file the person can't reach, wherever they are", async () => {
    const { open, opened } = setup();
    await expect(open("local", "/space/.system/secret")).rejects.toMatchObject({ code: "forbidden" });
    await expect(open("lan", "/space/missing.pdf")).rejects.toMatchObject({ code: "not_found" });
    expect(opened).toEqual([]);
  });
});

describe("files.resolve", () => {
  it.each([
    ["/space/report.pdf", "file"],
    ["/space/output", "folder"],
    ["/space/latest", "folder"],
  ])("classifies %s as %s and keeps the referenced path", async (path, kind) => {
    await expect(setup().resolve(path)).resolves.toEqual({ kind, path });
  });

  it.each(["/space/output/gone/nested", "/space/output/gone/"])(
    "finds a surviving ancestor for %s",
    async (path) => {
      await expect(setup().resolve(path)).resolves.toMatchObject({
        kind: "missing",
        parent: "/space/output",
      });
    },
  );

  it("treats a broken link as missing and refuses links outside the space folder", async () => {
    const { resolve } = setup();
    await expect(resolve("/space/dangling")).resolves.toMatchObject({ kind: "missing", parent: "/space" });
    await expect(resolve("/space/outside")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("keeps the tool hint out of the error shown to people", async () => {
    const { read } = setup();
    await expect(read("session", "/space/output")).rejects.toMatchObject({
      message: "/space/output is a folder.",
    });
    await expect(read("key", "/space/output")).rejects.toMatchObject({
      message: "/space/output is a folder. Use files.list.",
    });
  });
});

describe("cross-space files.transfer", () => {
  const DIR_SPACE = "spc_director";
  const DEV_SPACE = "spc_dev";
  const VIEW_ONLY = "spc_readonly";
  const ARCHIVED = "spc_archived";
  const REMOTE = "spc_remote";

  function setupCrossSpace() {
    const root = mkdtempSync(join(tmpdir(), "tp-xtransfer-"));
    const folders = {
      [DIR_SPACE]: join(root, "director"),
      [DEV_SPACE]: join(root, "dev"),
      [VIEW_ONLY]: join(root, "readonly"),
      [ARCHIVED]: join(root, "archived"),
      [REMOTE]: join(root, "remote"),
    };
    for (const dir of Object.values(folders)) mkdirSync(dir, { recursive: true });
    mkdirSync(join(folders[DIR_SPACE], ".jobs", "uploads", "b1"), { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    writeFileSync(join(folders[DIR_SPACE], ".jobs", "uploads", "b1", "shot.png"), pngBytes);
    writeFileSync(join(folders[VIEW_ONLY], "brief.txt"), "Quarterly notes");

    const facts = new FakeFacts()
      .person("usr_admin", "admin")
      .person("usr_viewer", "member")
      .director(DIR_SPACE, "usr_admin")
      .space(DEV_SPACE)
      .space(VIEW_ONLY)
      .space(ARCHIVED)
      .space(REMOTE)
      .member("usr_admin", DEV_SPACE, "admin")
      .member("usr_admin", VIEW_ONLY, "admin")
      .member("usr_admin", ARCHIVED, "admin")
      .member("usr_admin", REMOTE, "admin")
      .member("usr_viewer", VIEW_ONLY, "viewer")
      .member("usr_viewer", DEV_SPACE, "member");
    const broker = new Broker(facts);
    const audit = new MemoryAudit();
    const files = new SpaceFiles({
      folder: (id) => {
        const dir = (folders as Record<string, string>)[id];
        if (!dir) throw new Error(`unknown space ${id}`);
        return dir;
      },
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-user",
    });
    const registry = new ToolRegistry(
      broker,
      audit,
      Object.values(fileTools).filter(
        (t): t is typeof fileTools.filesTransfer => typeof t === "object" && t !== null && "exposure" in t,
      ),
    );
    registerFileTools(registry, {
      files,
      mayWriteSpace: (principal, spaceId, path) =>
        broker.decide(principal, fileTools.filesWrite, spaceId, { path, encoding: "utf8", makeDirs: false }),
      targetProblem: (spaceId) =>
        spaceId === ARCHIVED
          ? { code: "conflict", message: "That space is archived. Restore it before copying files into it." }
          : undefined,
      isRemoteSpace: (spaceId) => spaceId === REMOTE,
      route: (req) => registry.call(req),
    });

    const director: Principal = {
      caller: "director",
      personId: "usr_admin",
      directorSpaceId: DIR_SPACE,
      jobId: "job_dir",
      spaces: "all",
      origin: "internal",
    };
    const viewer: Principal = {
      caller: "session",
      personId: "usr_viewer",
      spaces: "all",
      origin: "local",
    };
    return { registry, folders, pngBytes, director, viewer, audit };
  }

  it("copies binary files across spaces with makeDirs and reuses identical copies without duplicates", async () => {
    const { registry, folders, pngBytes, director } = setupCrossSpace();
    const first = await registry.call({
      principal: director,
      tool: "files.transfer",
      space: DIR_SPACE,
      input: {
        from: "/space/.jobs/uploads/b1/shot.png",
        to: "/space/.jobs/uploads/b1/shot.png",
        operation: "copy",
        toSpace: DEV_SPACE,
        makeDirs: true,
        reuseIdentical: true,
      },
    });
    expect(first).toEqual({
      from: "/space/.jobs/uploads/b1/shot.png",
      to: "/space/.jobs/uploads/b1/shot.png",
      size: pngBytes.length,
      toSpace: DEV_SPACE,
    });
    const dest = join(folders[DEV_SPACE], ".jobs", "uploads", "b1", "shot.png");
    expect(readFileSync(dest)).toEqual(pngBytes);

    // Repeating the exact same copy reuses the existing file instead of failing or duplicating.
    const second = await registry.call({
      principal: director,
      tool: "files.transfer",
      space: DIR_SPACE,
      input: {
        from: "/space/.jobs/uploads/b1/shot.png",
        to: "/space/.jobs/uploads/b1/shot.png",
        operation: "copy",
        toSpace: DEV_SPACE,
        makeDirs: true,
        reuseIdentical: true,
      },
    });
    expect(second).toMatchObject({ toSpace: DEV_SPACE, reused: true, size: pngBytes.length });

    // A different file at the same destination still fails with conflict and is never overwritten.
    writeFileSync(dest, Buffer.from("different bytes"));
    await expect(
      registry.call({
        principal: director,
        tool: "files.transfer",
        space: DIR_SPACE,
        input: {
          from: "/space/.jobs/uploads/b1/shot.png",
          to: "/space/.jobs/uploads/b1/shot.png",
          operation: "copy",
          toSpace: DEV_SPACE,
          makeDirs: true,
          reuseIdentical: true,
        },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(readFileSync(dest, "utf8")).toBe("different bytes");
  });

  it("enforces broker permissions on both spaces and blocks archived targets", async () => {
    const { registry, folders, viewer, director } = setupCrossSpace();
    // Viewer on source + member on destination can copy out, but cannot move (delete source).
    await expect(
      registry.call({
        principal: viewer,
        tool: "files.transfer",
        space: VIEW_ONLY,
        input: { from: "/space/brief.txt", to: "/space/brief.txt", operation: "copy", toSpace: DEV_SPACE },
      }),
    ).resolves.toMatchObject({ to: "/space/brief.txt", toSpace: DEV_SPACE });
    expect(readFileSync(join(folders[DEV_SPACE], "brief.txt"), "utf8")).toBe("Quarterly notes");

    await expect(
      registry.call({
        principal: viewer,
        tool: "files.transfer",
        space: VIEW_ONLY,
        input: { from: "/space/brief.txt", to: "/space/moved.txt", operation: "move", toSpace: DEV_SPACE },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Viewer cannot bypass manage on VIEW_ONLY by setting toSpace to VIEW_ONLY.
    await expect(
      registry.call({
        principal: viewer,
        tool: "files.transfer",
        space: VIEW_ONLY,
        input: { from: "/space/brief.txt", to: "/space/copy.txt", operation: "copy", toSpace: VIEW_ONLY },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Member on DEV_SPACE cannot copy into VIEW_ONLY where they only hold viewer access.
    await expect(
      registry.call({
        principal: viewer,
        tool: "files.transfer",
        space: DEV_SPACE,
        input: { from: "/space/brief.txt", to: "/space/out.txt", operation: "copy", toSpace: VIEW_ONLY },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Archived destination space is refused cleanly.
    await expect(
      registry.call({
        principal: director,
        tool: "files.transfer",
        space: DIR_SPACE,
        input: {
          from: "/space/.jobs/uploads/b1/shot.png",
          to: "/space/shot.png",
          operation: "copy",
          toSpace: ARCHIVED,
        },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("transfers files into remote-node spaces through route and supports reuseIdentical and move", async () => {
    const { registry, folders, pngBytes, director } = setupCrossSpace();
    const res = await registry.call({
      principal: director,
      tool: "files.transfer",
      space: DIR_SPACE,
      input: {
        from: "/space/.jobs/uploads/b1/shot.png",
        to: "/space/inbox/shot.png",
        operation: "copy",
        toSpace: REMOTE,
        makeDirs: true,
        reuseIdentical: true,
      },
    });
    expect(res).toEqual({
      from: "/space/.jobs/uploads/b1/shot.png",
      to: "/space/inbox/shot.png",
      size: pngBytes.length,
      toSpace: REMOTE,
    });
    expect(readFileSync(join(folders[REMOTE], "inbox", "shot.png"))).toEqual(pngBytes);

    const reused = await registry.call({
      principal: director,
      tool: "files.transfer",
      space: DIR_SPACE,
      input: {
        from: "/space/.jobs/uploads/b1/shot.png",
        to: "/space/inbox/shot.png",
        operation: "copy",
        toSpace: REMOTE,
        makeDirs: true,
        reuseIdentical: true,
      },
    });
    expect(reused).toMatchObject({ toSpace: REMOTE, reused: true });

    // Move to remote removes source after remote write succeeds.
    writeFileSync(join(folders[DIR_SPACE], "temp.txt"), "move me");
    await registry.call({
      principal: director,
      tool: "files.transfer",
      space: DIR_SPACE,
      input: { from: "/space/temp.txt", to: "/space/moved.txt", operation: "move", toSpace: REMOTE },
    });
    expect(existsSync(join(folders[DIR_SPACE], "temp.txt"))).toBe(false);
    expect(readFileSync(join(folders[REMOTE], "moved.txt"), "utf8")).toBe("move me");
  });
});
