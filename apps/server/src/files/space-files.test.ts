import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, fileTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { GuestUsers } from "../runtime/guest-users.js";
import type { GuestAgentClient } from "../runtime/types.js";
import { apiKey, jobToken } from "../testing/fakes.js";
import { SpaceFiles } from "./space-files.js";
import { swapper } from "./test-kit.js";

function setup(extra: { appAllowed?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tp-files-"));
  const folder = join(root, "folder");
  const shared = join(root, "docs");
  const readonly = join(root, "ref");
  for (const d of [folder, shared, readonly]) mkdirSync(d);
  writeFileSync(join(shared, "plan.md"), "# Plan\n");
  writeFileSync(join(root, "outside.txt"), "outside");

  const work = new Map<string, Uint8Array>([["/work/notes.txt", Buffer.from("guest text")]]);
  const workDirs = new Set(["/work"]);
  const calls: string[] = [];
  const guest = {
    fs: {
      list: async (_u: string, path: string) =>
        [...work.keys(), ...workDirs]
          .filter((p) => p !== path && (p.slice(0, p.lastIndexOf("/")) || "/") === path)
          .map((p) => ({
            name: p.split("/").pop(),
            size: work.get(p)?.length ?? 0,
            mode: 0o644,
            isDir: workDirs.has(p),
            isSymlink: false,
            modifiedAt: "2026-01-01T00:00:00Z",
          })),
      stat: async (_u: string, p: string) => {
        if (!work.has(p) && !workDirs.has(p)) throw new ApiError("not_found", "Missing file");
        return {
          name: p,
          size: work.get(p)?.length ?? 0,
          mode: 0,
          isDir: workDirs.has(p),
          isSymlink: false,
          modifiedAt: "",
        };
      },
      read: async (_u: string, p: string, o?: { offset?: number; length?: number }) => {
        const b = work.get(p) ?? new Uint8Array();
        const start = o?.offset ?? 0;
        const slice = b.slice(start, start + (o?.length ?? b.length));
        return { bytes: slice, eof: start + slice.length >= b.length };
      },
      write: async (u: string, p: string, bytes: Uint8Array) => {
        calls.push(`write ${u} ${p}`);
        work.set(p, bytes);
      },
      mkdir: async (_u: string, p: string) => {
        if (workDirs.has(p) || work.has(p)) throw new ApiError("conflict", "Already exists");
        workDirs.add(p);
      },
      copy: async (_u: string, from: string, to: string) => {
        const bytes = work.get(from);
        if (!bytes) throw new ApiError("not_found", "Missing file");
        if (work.has(to)) throw new ApiError("conflict", "Already exists");
        work.set(to, bytes.slice());
      },
      rename: async (_u: string, from: string, to: string) => {
        if (workDirs.has(from)) {
          for (const dir of [...workDirs].filter((p) => p === from || p.startsWith(`${from}/`))) {
            workDirs.delete(dir);
            workDirs.add(to + dir.slice(from.length));
          }
          for (const [file, bytes] of [...work].filter(([p]) => p.startsWith(`${from}/`))) {
            work.delete(file);
            work.set(to + file.slice(from.length), bytes);
          }
        } else {
          const bytes = work.get(from);
          if (!bytes) throw new ApiError("not_found", "Missing file");
          work.delete(from);
          work.set(to, bytes);
        }
      },
      delete: async (u: string, p: string) => {
        calls.push(`delete ${u} ${p}`);
        work.delete(p);
        workDirs.delete(p);
      },
    },
  } as unknown as GuestAgentClient;

  const synced: string[] = [];
  const files = new SpaceFiles({
    folder: () => folder,
    mounts: () => [
      { mountName: "docs", hostPath: shared, readOnly: false },
      { mountName: "ref", hostPath: readonly, readOnly: true },
    ],
    guest: () => guest,
    linuxUser: () => "m-sam",
    appMayAccess: (_p, _s, path) => extra.appAllowed === true && path.startsWith("/space/apps/"),
    secrets: () => () => [{ name: "CRM_TOKEN", value: "crm-9f3a77b2" }],
    afterSpaceWrite: (_s, rel) => synced.push(rel),
  });
  return { root, folder, shared, files, calls, work, workDirs, synced };
}

const sam = jobToken("usr_sam", "spc_alpha");
const S = "spc_alpha";
const w = (path: string, content: string) => ({ path, content, encoding: "utf8" as const, makeDirs: true });

describe("staged attachment snapshots", () => {
  it("reads up to the Pi limit, refuses symlinks and leaves ordinary reads alone", async () => {
    const { files, root, folder } = setup();
    try {
      const path = "/space/.jobs/uploads/batch/photo.png";
      const dir = join(folder, ".jobs/uploads/batch");
      mkdirSync(dir, { recursive: true });
      const bytes = Buffer.alloc(fileTools.FILE_READ_MAX_BYTES, 127);
      writeFileSync(join(dir, "photo.png"), bytes);
      const read = (path: string) => files.read(sam, S, path, { offset: 0, attachmentSnapshot: true });
      expect((await read(path)).content).toBe(bytes.toString("base64"));
      symlinkSync("photo.png", join(dir, "link.png"));
      await expect(read(path.replace("photo.png", "link.png"))).rejects.toThrow();
      symlinkSync("batch", join(dir, "../alias"));
      await expect(read(path.replace("batch", "alias"))).rejects.toThrow();
      expect((await files.read(sam, S, path.replace("batch", "alias"), { offset: 0 })).size).toBe(
        bytes.length,
      );
      writeFileSync(join(dir, "photo.png"), Buffer.alloc(bytes.length + 1));
      await expect(read(path)).rejects.toThrow();
      await expect(read("/work/photo.png")).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("paths", () => {
  it("refuses traversal and relative paths while allowing the VM's own paths", async () => {
    const { files, work } = setup();
    for (const p of ["/space/../etc/passwd", "/space/memory/../../x", "/work/../etc", "/mnt/docs/../ref/a"]) {
      await expect(files.read(sam, S, p, { offset: 0 })).rejects.toMatchObject({ code: "forbidden" });
      await expect(files.write(sam, S, w(p, "x"))).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(files.read(sam, S, "notes.txt", { offset: 0 })).rejects.toMatchObject({
      code: "invalid_input",
    });
    work.set("/home/m-sam/notes.txt", Buffer.from("in the VM"));
    await expect(files.read(sam, S, "/home/m-sam/notes.txt", { offset: 0 })).resolves.toMatchObject({
      content: "in the VM",
    });
    await expect(files.read(sam, S, "/space/a\0b", { offset: 0 })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("refuses links that lead out of the folder", async () => {
    const { files, folder, root } = setup();
    symlinkSync(join(root, "outside.txt"), join(folder, "link.txt"));
    symlinkSync(root, join(folder, "linkdir"));
    await expect(files.read(sam, S, "/space/link.txt", { offset: 0 })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(files.write(sam, S, w("/space/linkdir/new.txt", "x"))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("hides /space/.system", async () => {
    const { files, folder } = setup();
    mkdirSync(join(folder, ".system/quarantine"), { recursive: true });
    await expect(files.list(sam, S, "/space/.system/quarantine")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await files.list(sam, S, "/space")).map((e) => e.name)).not.toContain(".system");
  });

  it("refuses links that lead into /space/.system, from /space or a share that holds the space folder", async () => {
    const { files, folder, root } = setup();
    mkdirSync(join(folder, ".system"), { recursive: true });
    writeFileSync(join(folder, ".system/protected.txt"), "synthetic protected marker");
    mkdirSync(join(folder, "notes"));
    symlinkSync(join(folder, ".system"), join(folder, "sys"));
    symlinkSync(join(folder, ".system/protected.txt"), join(folder, "notes/file.txt"));
    symlinkSync(folder, join(folder, "notes/up"));
    for (const p of [
      "/space/sys/protected.txt",
      "/space/notes/file.txt",
      "/space/notes/up/.system/protected.txt",
    ]) {
      await expect(files.read(sam, S, p, { offset: 0 })).rejects.toMatchObject({ code: "forbidden" });
      await expect(files.write(sam, S, w(p, "x"))).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(files.list(sam, S, "/space/sys")).rejects.toMatchObject({ code: "forbidden" });
    await expect(files.write(sam, S, w("/space/sys/new/planted.txt", "x"))).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(existsSync(join(folder, ".system/new"))).toBe(false);
    expect((await files.list(sam, S, "/space/notes/up")).map((e) => e.name)).not.toContain(".system");

    // A share whose folder holds the space folder reaches .system by another name.
    const mounted = new SpaceFiles({
      folder: () => folder,
      mounts: () => [{ mountName: "all", hostPath: root, readOnly: false }],
      guest: () => undefined,
      linuxUser: () => "m-sam",
    });
    await expect(
      mounted.read(sam, S, "/mnt/all/folder/.system/protected.txt", { offset: 0 }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await mounted.list(sam, S, "/mnt/all/folder")).map((e) => e.name)).not.toContain(".system");
    await expect(mounted.read(sam, S, "/mnt/all/outside.txt", { offset: 0 })).resolves.toMatchObject({
      content: "outside",
    });
  });

  it("still follows links that stay in ordinary space folders", async () => {
    const { files, folder } = setup();
    mkdirSync(join(folder, "notes"));
    writeFileSync(join(folder, "notes/a.txt"), "plain");
    symlinkSync(join(folder, "notes"), join(folder, "alias"));
    await expect(files.read(sam, S, "/space/alias/a.txt", { offset: 0 })).resolves.toMatchObject({
      content: "plain",
    });
  });

  it("only reaches granted /mnt shares", async () => {
    const { files } = setup();
    expect((await files.list(sam, S, "/mnt")).map((e) => e.name)).toEqual(["docs", "ref"]);
    expect((await files.list(sam, S, "/")).map((e) => e.name)).toContain("work");
    expect((await files.read(sam, S, "/mnt/docs/plan.md", { offset: 0 })).content).toBe("# Plan\n");
    await expect(files.read(sam, S, "/mnt/secret/x", { offset: 0 })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(files.write(sam, S, w("/mnt/ref/new.txt", "x"))).rejects.toMatchObject({
      code: "forbidden",
    });
    await files.write(sam, S, w("/mnt/docs/new.txt", "x"));
  });
});

describe("reading and writing", () => {
  it("lists, writes, reads and deletes in /space", async () => {
    const { files, folder, synced } = setup();
    await files.write(sam, S, w("/space/bin/hello.sh", "echo hi\n"));
    expect(readFileSync(join(folder, "bin/hello.sh"), "utf8")).toBe("echo hi\n");
    expect((await files.list(sam, S, "/space/bin")).map((e) => [e.name, e.kind, e.path])).toEqual([
      ["hello.sh", "file", "/space/bin/hello.sh"],
    ]);
    expect(await files.read(sam, S, "/space/bin/hello.sh", { offset: 0 })).toMatchObject({
      encoding: "utf8",
      content: "echo hi\n",
      more: false,
    });
    expect(await files.write(sam, S, { ...w("/space/bin/hello.sh", ""), delete: true })).toMatchObject({
      deleted: true,
    });
    await expect(files.read(sam, S, "/space/bin/hello.sh", { offset: 0 })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(synced).toEqual(["bin/hello.sh", "bin/hello.sh"]);
  });

  it("returns binary as base64 and accepts base64 writes", async () => {
    const { files, folder } = setup();
    const bytes = Buffer.from([0, 1, 2, 255, 254]);
    await files.write(sam, S, {
      path: "/space/blob.bin",
      content: bytes.toString("base64"),
      encoding: "base64",
      makeDirs: true,
    });
    expect(readFileSync(join(folder, "blob.bin"))).toEqual(bytes);
    const r = await files.read(sam, S, "/space/blob.bin", { offset: 0 });
    expect(r.encoding).toBe("base64");
    expect(Buffer.from(r.content, "base64")).toEqual(bytes);
  });

  it("reads ranges and says when more remains", async () => {
    const { files, folder } = setup();
    writeFileSync(join(folder, "long.txt"), "0123456789");
    expect(await files.read(sam, S, "/space/long.txt", { offset: 2, length: 3 })).toMatchObject({
      content: "234",
      size: 10,
      more: true,
    });
  });

  it("keeps a part that cuts a character in two as text, without the cut character", async () => {
    const { files, folder } = setup();
    writeFileSync(join(folder, "notes.txt"), "ab\u00e9cd");
    // "é" is two bytes; three bytes stop inside it.
    expect(await files.read(sam, S, "/space/notes.txt", { offset: 0, length: 3 })).toMatchObject({
      encoding: "utf8",
      content: "ab",
      more: true,
    });
  });

  it("refuses an editor save after another writer changed the file", async () => {
    const { files, folder } = setup();
    writeFileSync(join(folder, "draft.md"), "first");
    const opened = await files.read(sam, S, "/space/draft.md", { offset: 0 });
    writeFileSync(join(folder, "draft.md"), "second");
    await expect(
      files.write(sam, S, { ...w("/space/draft.md", "my edit"), ifMatch: opened.etag }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(readFileSync(join(folder, "draft.md"), "utf8")).toBe("second");
    const current = await files.read(sam, S, "/space/draft.md", { offset: 0 });
    await files.write(sam, S, { ...w("/space/draft.md", "saved"), ifMatch: current.etag });
    expect(readFileSync(join(folder, "draft.md"), "utf8")).toBe("saved");
  });

  it("copies, moves and creates without replacing an existing file", async () => {
    const { files, folder } = setup();
    writeFileSync(join(folder, "one.txt"), "one");
    await files.mkdir(sam, S, "/space/drafts");
    await files.transfer(sam, S, "/space/one.txt", "/space/drafts/two.txt", "copy");
    expect(readFileSync(join(folder, "one.txt"), "utf8")).toBe("one");
    await expect(
      files.transfer(sam, S, "/space/one.txt", "/space/drafts/two.txt", "move"),
    ).rejects.toMatchObject({ code: "conflict" });
    await files.transfer(sam, S, "/space/one.txt", "/space/drafts/one.txt", "move");
    expect(existsSync(join(folder, "one.txt"))).toBe(false);
    expect(readFileSync(join(folder, "drafts/one.txt"), "utf8")).toBe("one");
    await expect(
      files.write(sam, S, { ...w("/space/drafts/two.txt", "replace"), ifAbsent: true }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("copies host folders, but refuses copying a folder into itself through a link", async () => {
    const { files, folder } = setup();
    mkdirSync(join(folder, "source/nested"), { recursive: true });
    writeFileSync(join(folder, "source/nested/file.txt"), "hello");
    await files.transfer(sam, S, "/space/source", "/space/copied", "copy");
    expect(readFileSync(join(folder, "copied/nested/file.txt"), "utf8")).toBe("hello");
    symlinkSync(join(folder, "source"), join(folder, "alias"));
    await expect(
      files.transfer(sam, S, "/space/source", "/space/alias/inside", "copy"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    symlinkSync(join(folder, "source/nested/file.txt"), join(folder, "source/nested/link.txt"));
    await expect(files.transfer(sam, S, "/space/source", "/space/with-link", "copy")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(existsSync(join(folder, "with-link"))).toBe(false);
  });

  it("copies a file between the VM and a space folder, then removes the source on move", async () => {
    const { files, folder, work } = setup();
    work.set("/work/letter.txt", Buffer.from("from VM"));
    await files.transfer(sam, S, "/work/letter.txt", "/space/letter.txt", "copy");
    expect(readFileSync(join(folder, "letter.txt"), "utf8")).toBe("from VM");
    await files.transfer(sam, S, "/work/letter.txt", "/space/moved.txt", "move");
    expect(work.has("/work/letter.txt")).toBe(false);
    expect(readFileSync(join(folder, "moved.txt"), "utf8")).toBe("from VM");
  });

  it("copies every chunk of a file larger than one read", async () => {
    const { files, folder, work } = setup();
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    work.set("/work/archive.bin", bytes);
    await files.transfer(sam, S, "/work/archive.bin", "/space/archive.bin", "copy");
    // Compared as bytes: toEqual walks 3 MB one element at a time and alone takes seconds.
    const copied = readFileSync(join(folder, "archive.bin"));
    expect(copied.length).toBe(bytes.length);
    expect(copied.equals(bytes)).toBe(true);
  });

  it("copies and moves a VM folder with nested files", async () => {
    const { files, work, workDirs } = setup();
    workDirs.add("/work/source");
    workDirs.add("/work/source/nested");
    work.set("/work/source/nested/readme.txt", Buffer.from("hello"));
    await files.transfer(sam, S, "/work/source", "/work/copied", "copy");
    expect(Buffer.from(work.get("/work/copied/nested/readme.txt") ?? []).toString()).toBe("hello");
    await files.transfer(sam, S, "/work/copied", "/work/renamed", "move");
    expect(workDirs.has("/work/renamed")).toBe(true);
    expect(Buffer.from(work.get("/work/renamed/nested/readme.txt") ?? []).toString()).toBe("hello");
  });

  it("copies a large file entirely inside the VM", async () => {
    const { files, work } = setup();
    const bytes = Buffer.alloc(fileTools.FILE_WRITE_MAX_BYTES + 1, 7);
    work.set("/work/large.bin", bytes);
    await files.transfer(sam, S, "/work/large.bin", "/work/large copy.bin", "copy");
    const copied = work.get("/work/large copy.bin");
    expect(copied?.length).toBe(bytes.length);
    expect(copied?.[0]).toBe(7);
    expect(copied?.[copied.length - 1]).toBe(7);
  });

  it("enforces the write size limit", async () => {
    const { files } = setup();
    const big = "a".repeat(fileTools.FILE_WRITE_MAX_BYTES + 1);
    await expect(files.write(sam, S, w("/space/big.txt", big))).rejects.toMatchObject({
      code: "quota_exceeded",
    });
  });

  it("goes through the guest agent for /work", async () => {
    const { files, calls, work } = setup();
    expect((await files.read(sam, S, "/work/notes.txt", { offset: 0 })).content).toBe("guest text");
    expect((await files.list(sam, S, "/work"))[0]?.path).toBe("/work/notes.txt");
    await files.write(sam, S, w("/work/out/a.txt", "hello"));
    expect(Buffer.from(work.get("/work/out/a.txt") ?? []).toString()).toBe("hello");
    await files.write(sam, S, { ...w("/work/out/a.txt", ""), delete: true });
    expect(calls).toEqual(["write m-sam /work/out/a.txt", "delete m-sam /work/out/a.txt"]);
  });
});

describe.skipIf(process.platform === "win32")("what the sandbox can change", () => {
  const modeOf = (path: string) => statSync(path).mode & 0o777;

  it("opens a written file and the folders made for it, and copies and new folders too", async () => {
    const { files, folder } = setup();
    await files.write(sam, S, w("/space/data/app/snapshot.json", "{}"));
    expect(modeOf(join(folder, "data"))).toBe(0o777);
    expect(modeOf(join(folder, "data", "app"))).toBe(0o777);
    expect(modeOf(join(folder, "data", "app", "snapshot.json"))).toBe(0o666);
    // Replacing a file gives the new one the same openness.
    await files.write(sam, S, w("/space/data/app/snapshot.json", '{"a":1}'));
    expect(modeOf(join(folder, "data", "app", "snapshot.json"))).toBe(0o666);
    await files.write(sam, S, { ...w("/space/data/app/once.txt", "x"), ifAbsent: true });
    expect(modeOf(join(folder, "data", "app", "once.txt"))).toBe(0o666);

    await files.mkdir(sam, S, "/space/made");
    expect(modeOf(join(folder, "made"))).toBe(0o777);
    await files.transfer(sam, S, "/space/data", "/space/copy", "copy");
    expect(modeOf(join(folder, "copy"))).toBe(0o777);
    expect(modeOf(join(folder, "copy", "app", "snapshot.json"))).toBe(0o666);
  });

  it("leaves a file Computer writes outside its space folder as it is", async () => {
    const data = mkdtempSync(join(tmpdir(), "tp-computer-mode-"));
    const folder = join(data, "super", "node_a", "folder");
    const work = join(data, "super", "node_a", "work");
    mkdirSync(folder, { recursive: true });
    mkdirSync(work, { recursive: true });
    const files = new SpaceFiles({
      folder: () => folder,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-sam",
      hostWork: () => work,
      hostClosed: () => data,
    });
    const computer = jobToken("usr_sam", "spc_super", "job_1");
    await files.write(computer, "spc_super", w("/work/notes/a.txt", "x"));
    expect(modeOf(join(work, "notes", "a.txt"))).not.toBe(0o666);
    expect(modeOf(join(work, "notes"))).not.toBe(0o777);
    await files.write(computer, "spc_super", w("/space/inside.txt", "x"));
    expect(modeOf(join(folder, "inside.txt"))).toBe(0o666);
  });
});

describe("secret checks on guarded files", () => {
  it("refuses secrets in memory, skills and instruction files, but not elsewhere", async () => {
    const { files, folder } = setup();
    for (const p of ["/space/memory/x.md", "/space/skills/s/SKILL.md", "/space/AGENTS.md"]) {
      const err = await files.write(sam, S, w(p, "token crm-9f3a77b2")).catch((e) => e);
      expect(err).toMatchObject({ code: "invalid_input" });
      expect(err.message).toContain("CRM_TOKEN");
      expect(err.message).not.toContain("crm-9f3a77b2");
    }
    await expect(files.write(sam, S, w("/space/USER.md", `key sk-${"Z9".repeat(12)}`))).rejects.toMatchObject(
      { code: "invalid_input" },
    );
    await files.write(sam, S, w("/space/notes/scratch.txt", "token crm-9f3a77b2"));
    expect(readFileSync(join(folder, "notes/scratch.txt"), "utf8")).toContain("crm-");
  });
});

describe("apps", () => {
  const app = {
    caller: "app" as const,
    personId: "usr_sam",
    spaces: [S],
    appId: "app_crm",
    origin: "internal" as const,
  };

  it("are limited to granted paths", async () => {
    const { files, folder } = setup({ appAllowed: true });
    mkdirSync(join(folder, "apps"), { recursive: true });
    await files.write(app, S, w("/space/apps/crm/data.json", "{}"));
    await expect(files.read(app, S, "/space/memory/MEMORY.md", { offset: 0 })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("can't follow a link out of their granted folder", async () => {
    const { files, folder } = setup({ appAllowed: true });
    mkdirSync(join(folder, "apps/crm"), { recursive: true });
    mkdirSync(join(folder, "memory"));
    writeFileSync(join(folder, "memory/MEMORY.md"), "synthetic private marker");
    symlinkSync(join(folder, "memory"), join(folder, "apps/crm/mem"));
    symlinkSync(join(folder, "memory/MEMORY.md"), join(folder, "apps/crm/note.md"));
    symlinkSync(folder, join(folder, "apps/crm/parent"));
    mkdirSync(join(folder, ".system"));
    symlinkSync(join(folder, ".system"), join(folder, "apps/crm/sys"));
    for (const p of [
      "/space/apps/crm/mem/MEMORY.md",
      "/space/apps/crm/note.md",
      "/space/apps/crm/parent/memory/MEMORY.md",
      "/space/apps/crm/sys/x",
    ]) {
      await expect(files.read(app, S, p, { offset: 0 })).rejects.toMatchObject({ code: "forbidden" });
      await expect(files.write(app, S, w(p, "x"))).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(files.list(app, S, "/space/apps/crm/parent")).rejects.toMatchObject({ code: "forbidden" });
    await expect(files.write(app, S, w("/space/apps/crm/mem/new/x.md", "x"))).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(existsSync(join(folder, "memory/new"))).toBe(false);
    // Links that stay inside the grant still work.
    writeFileSync(join(folder, "apps/crm/data.json"), "{}");
    symlinkSync(join(folder, "apps/crm/data.json"), join(folder, "apps/crm/latest.json"));
    await expect(files.read(app, S, "/space/apps/crm/latest.json", { offset: 0 })).resolves.toMatchObject({
      content: "{}",
    });
  });

  it("are refused everywhere when nothing grants them", async () => {
    const { files } = setup();
    await expect(files.list(app, S, "/space")).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("keys", () => {
  it("can read as a key principal too", async () => {
    const { files } = setup();
    expect(await files.list(apiKey("usr_sam", "read", [S]), S, "/mnt/docs")).toHaveLength(1);
  });
});

describe("Computer's files", () => {
  const computer = () => {
    const data = mkdtempSync(join(tmpdir(), "tp-computer-"));
    const dir = join(data, "super", "node_a");
    const folder = join(dir, "folder");
    const work = join(dir, "work");
    mkdirSync(join(work, "out"), { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(work, "out", "report.txt"), "the report");
    writeFileSync(join(data, "secret.key"), "not for anyone");
    const elsewhere = mkdtempSync(join(tmpdir(), "tp-downloads-"));
    writeFileSync(join(elsewhere, "invoice.txt"), "an invoice");
    const files = new SpaceFiles({
      folder: () => folder,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-sam",
      hostWork: () => work,
      hostClosed: () => data,
    });
    return { files, data, work, elsewhere };
  };
  const sam = jobToken("usr_sam", "spc_super", "job_1");

  it("opens directory links as folders without exposing protected directories", async () => {
    const { files, data, elsewhere } = computer();
    const home = join(elsewhere, "home");
    mkdirSync(join(elsewhere, "person"));
    writeFileSync(join(elsewhere, "person", "note.txt"), "hello");
    symlinkSync(join(elsewhere, "person"), home);
    symlinkSync(data, join(elsewhere, "private"));
    const entries = await files.list(sam, "spc_super", elsewhere);
    expect(entries.find((entry) => entry.name === "home")?.kind).toBe("dir");
    expect(entries.find((entry) => entry.name === "private")?.kind).toBe("symlink");
    expect((await files.list(sam, "spc_super", home))[0]?.name).toBe("note.txt");
    await expect(files.list(sam, "spc_super", join(elsewhere, "private"))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("resolves Computer's home shortcut on the host", () => {
    const { files } = computer();
    expect(files.location(sam, "spc_super", "~")).toBe(homedir().replaceAll("\\", "/"));
  });

  it("reads /work on the host, and a job's real host path as the same file", async () => {
    const { files, work } = computer();
    const viaWork = await files.read(sam, "spc_super", "/work/out/report.txt", { offset: 0 });
    const viaHost = await files.read(sam, "spc_super", join(work, "out", "report.txt"), { offset: 0 });
    expect(viaWork.content).toBe("the report");
    expect(viaHost).toMatchObject({ path: "/work/out/report.txt", content: "the report" });
  });

  it("reads any other file on the computer, but never TurnPanel's own data, and writes none of them", async () => {
    const { files, data, elsewhere } = computer();
    const invoice = join(elsewhere, "invoice.txt");
    await expect(files.read(sam, "spc_super", invoice, { offset: 0 })).resolves.toMatchObject({
      content: "an invoice",
    });
    await expect(files.read(sam, "spc_super", join(data, "secret.key"), { offset: 0 })).rejects.toMatchObject(
      {
        code: "forbidden",
      },
    );
    await expect(
      files.write(sam, "spc_super", { path: invoice, content: "changed", encoding: "utf8", makeDirs: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("a folder swapped for a link between the check and the call", () => {
  const app = {
    caller: "app" as const,
    personId: "usr_sam",
    spaces: [S],
    appId: "app_crm",
    origin: "internal" as const,
  };

  /**
   * An app reaches /space/apps/crm/real through the link /space/apps/crm/alias. The grant check on where the link
   * leads runs inside the file call, after the path was resolved; there the test does what a job writing the space
   * folder from its VM could do at that moment: it moves `real` away and puts a link to a folder outside in its place.
   */
  function race(path: string) {
    const root = mkdtempSync(join(tmpdir(), "tp-race-"));
    const folder = join(root, "folder");
    const outside = join(root, "outside");
    mkdirSync(join(folder, "apps/crm/real"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(folder, "apps/crm/real/data.txt"), "inside");
    writeFileSync(join(outside, "data.txt"), "outside secret");
    symlinkSync(join(folder, "apps/crm/real"), join(folder, "apps/crm/alias"));
    let checks = 0;
    const files = new SpaceFiles({
      folder: () => folder,
      mounts: () => [],
      guest: () => undefined,
      linuxUser: () => "m-sam",
      appMayAccess: (_p, _s, checked) => {
        if (checked === path && ++checks === 2) {
          renameSync(join(folder, "apps/crm/real"), join(folder, "apps/crm/moved"));
          symlinkSync(outside, join(folder, "apps/crm/real"));
        }
        return checked.startsWith("/space/apps/");
      },
    });
    return { files, folder, outside };
  }

  it("doesn't write, replace or delete outside the folder", async () => {
    for (const name of ["new.txt", "data.txt"]) {
      const { files, outside } = race(`/space/apps/crm/real/${name}`);
      await expect(files.write(app, S, w(`/space/apps/crm/alias/${name}`, "planted"))).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(readdirSync(outside)).toEqual(["data.txt"]);
      expect(readFileSync(join(outside, "data.txt"), "utf8")).toBe("outside secret");
    }
    const { files, outside } = race("/space/apps/crm/real/data.txt");
    await expect(
      files.write(app, S, {
        path: "/space/apps/crm/alias/data.txt",
        encoding: "utf8",
        makeDirs: false,
        delete: true,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(existsSync(join(outside, "data.txt"))).toBe(true);
  });

  it("doesn't copy or move a file from outside the folder", async () => {
    for (const operation of ["copy", "move"] as const) {
      const { files, folder, outside } = race("/space/apps/crm/real/data.txt");
      await expect(
        files.transfer(app, S, "/space/apps/crm/alias/data.txt", "/space/apps/crm/copy.txt", operation),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(existsSync(join(folder, "apps/crm/copy.txt"))).toBe(false);
      expect(existsSync(join(outside, "data.txt"))).toBe(true);
    }
  });

  it("doesn't make folders outside the folder", async () => {
    const { files, outside } = race("/space/apps/crm/real/a/b.txt");
    await expect(files.write(app, S, w("/space/apps/crm/alias/a/b.txt", "planted"))).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(existsSync(join(outside, "a"))).toBe(false);
  });

  it("doesn't read or list outside the folder", async () => {
    const reading = race("/space/apps/crm/real/data.txt");
    await expect(
      reading.files.read(app, S, "/space/apps/crm/alias/data.txt", { offset: 0 }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const listing = race("/space/apps/crm/real");
    await expect(listing.files.list(app, S, "/space/apps/crm/alias")).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it.runIf(process.platform === "linux")(
    "doesn't delete outside the folder when a moved folder's sub-folder is swapped for a link",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "tp-race-"));
      const folder = join(root, "folder");
      const outside = join(root, "outside");
      mkdirSync(outside);
      const kept = Array.from({ length: 20 }, (_, i) => `keep-${i}.txt`);
      for (const name of kept) writeFileSync(join(outside, name), "outside");
      const files = new SpaceFiles({
        folder: () => folder,
        mounts: () => [],
        guest: () => undefined,
        linuxUser: () => "m-sam",
      });
      const sub = join(folder, "from/sub");
      const swapping = swapper(sub, outside, 1600);
      const end = Date.now() + 1500;
      let moved = 0;
      while (Date.now() < end) {
        rmSync(join(folder, "to"), { recursive: true, force: true });
        try {
          mkdirSync(sub, { recursive: true });
          for (const name of kept) writeFileSync(join(sub, name), "inside", { flag: "wx" });
        } catch {
          // The swapper got there first; move whatever is there now.
        }
        try {
          await files.transfer(sam, S, "/space/from", "/space/to", "move");
          moved++;
        } catch {
          // Refused or raced: either way nothing outside may be gone.
        }
      }
      await swapping;
      expect(moved).toBeGreaterThan(0);
      expect(readdirSync(outside).sort()).toEqual([...kept].sort());
    },
  );

  it("still writes, reads and deletes through links that stay inside", async () => {
    const { files, folder } = race("/never");
    await files.write(app, S, w("/space/apps/crm/alias/new/x.txt", "kept"));
    expect(readFileSync(join(folder, "apps/crm/real/new/x.txt"), "utf8")).toBe("kept");
    await expect(files.read(app, S, "/space/apps/crm/alias/new/x.txt", { offset: 0 })).resolves.toMatchObject(
      {
        content: "kept",
      },
    );
    await files.write(app, S, {
      path: "/space/apps/crm/alias/new/x.txt",
      encoding: "utf8",
      makeDirs: false,
      delete: true,
    });
    expect(existsSync(join(folder, "apps/crm/real/new/x.txt"))).toBe(false);
  });
});

describe("a member's Linux user in a VM space", () => {
  /** A VM whose guest agent, like the real one, refuses any call as a user it has no account for. */
  function vm() {
    const users = new Set<string>();
    const ensured: string[] = [];
    const handlers = new Set<(up: boolean) => void>();
    const work = new Map<string, Uint8Array>([["/work/notes.txt", Buffer.from("guest text")]]);
    const dirs = new Set(["/work"]);
    const modes = new Map<string, number | undefined>();
    let failEnsure = false;
    const as = (user: string) => {
      if (!users.has(user))
        throw new ApiError(
          "not_found",
          `user "${user}" does not exist in this space. Call users.ensure first.`,
        );
    };
    const agent = {
      ensureUser: async (input: { user: string; uid: number }) => {
        if (failEnsure) throw new ApiError("internal", "useradd: cannot lock /etc/passwd");
        ensured.push(`${input.user}:${input.uid}`);
        users.add(input.user);
      },
      onConnection: (h: (up: boolean) => void) => {
        handlers.add(h);
        return () => handlers.delete(h);
      },
      fs: {
        list: async (u: string, path: string) => {
          as(u);
          return [...work.keys(), ...dirs]
            .filter((p) => p !== path && p.slice(0, p.lastIndexOf("/")) === path)
            .map((p) => ({
              name: p.split("/").pop(),
              size: work.get(p)?.length ?? 0,
              mode: 0o644,
              isDir: dirs.has(p),
              isSymlink: false,
              modifiedAt: "2026-01-01T00:00:00Z",
            }));
        },
        stat: async (u: string, p: string) => {
          as(u);
          if (!work.has(p) && !dirs.has(p)) throw new ApiError("not_found", "no such file or directory");
          const size = work.get(p)?.length ?? 0;
          return { name: p, size, mode: 0, isDir: dirs.has(p), isSymlink: false, modifiedAt: "" };
        },
        read: async (u: string, p: string) => {
          as(u);
          return { bytes: work.get(p) ?? new Uint8Array(), eof: true };
        },
        write: async (u: string, p: string, bytes: Uint8Array, o?: { mode?: number }) => {
          as(u);
          work.set(p, bytes);
          modes.set(p, o?.mode);
        },
        mkdir: async (u: string, p: string) => {
          as(u);
          dirs.add(p);
        },
        rename: async (u: string, from: string, to: string) => {
          as(u);
          const bytes = work.get(from);
          if (!bytes) throw new ApiError("not_found", "no such file or directory");
          work.delete(from);
          work.set(to, bytes);
        },
        copy: async (u: string, from: string, to: string) => {
          as(u);
          work.set(to, (work.get(from) ?? new Uint8Array()).slice());
        },
        delete: async (u: string, p: string) => {
          as(u);
          work.delete(p);
        },
      },
    } as unknown as GuestAgentClient;
    const files = new SpaceFiles({
      folder: () => mkdtempSync(join(tmpdir(), "tp-files-vm-")),
      mounts: () => [],
      guest: () => agent,
      linuxUser: () => "m-sam",
      users: new GuestUsers(() => ({ uid: 2001, displayName: "Sam Rivera" })),
    });
    return {
      files,
      users,
      ensured,
      work,
      modes,
      failEnsure: (on: boolean) => {
        failEnsure = on;
      },
      /** The VM goes down and comes back from its base image: its users are made again from scratch. */
      restart: () => {
        users.clear();
        for (const h of handlers) h(false);
        for (const h of handlers) h(true);
      },
    };
  }

  it("is made before the first file call, so Files works for someone who never opened a job or terminal", async () => {
    const { files, ensured, work } = vm();
    expect((await files.list(sam, S, "/work")).map((e) => e.path)).toEqual(["/work/notes.txt"]);
    expect((await files.read(sam, S, "/work/notes.txt", { offset: 0 })).content).toBe("guest text");
    await files.write(sam, S, w("/work/upload.txt", "uploaded"));
    await files.transfer(sam, S, "/work/upload.txt", "/work/renamed.txt", "move");
    await files.mkdir(sam, S, "/work/reports");
    await files.write(sam, S, { ...w("/work/renamed.txt", ""), delete: true });
    expect([...work.keys()]).toEqual(["/work/notes.txt"]);
    // Asked once for the whole session, not once a call.
    expect(ensured).toEqual(["m-sam:2001"]);
  });

  it("is made again after the VM restarts, without a terminal opened first", async () => {
    const { files, ensured, restart } = vm();
    await files.list(sam, S, "/work");
    restart();
    expect((await files.list(sam, S, "/work")).map((e) => e.path)).toEqual(["/work/notes.txt"]);
    expect(ensured).toEqual(["m-sam:2001", "m-sam:2001"]);
  });

  it("is made again when the VM lost it without the connection noticing", async () => {
    const { files, users, ensured } = vm();
    await files.list(sam, S, "/work");
    users.clear();
    expect((await files.read(sam, S, "/work/notes.txt", { offset: 0 })).content).toBe("guest text");
    expect(ensured).toHaveLength(2);
  });

  it("can't be made: a clear error to try again, never the agent's own message, and a retry works", async () => {
    const v = vm();
    v.failEnsure(true);
    const error = await v.files.list(sam, S, "/work").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("unavailable");
    expect((error as ApiError).message).toMatch(/Try again/);
    expect((error as ApiError).message).not.toMatch(/users\.ensure/);
    v.failEnsure(false);
    expect(await v.files.list(sam, S, "/work")).toHaveLength(1);
  });

  it("gets new files in /work made group-writable like a job's", async () => {
    const { files, modes } = vm();
    await files.write(sam, S, w("/work/shared.txt", "hello"));
    expect(modes.get("/work/shared.txt")).toBe(0o666);
    await files.write(sam, S, w("/home/m-sam/own.txt", "mine"));
    expect(modes.get("/home/m-sam/own.txt")).toBeUndefined();
  });
});
