import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, relative, sep } from "node:path";
import { ApiError, fileTools, type Principal } from "@turnpanel/api";
import { refuseSecrets, type SecretValues } from "../memory/secret-check.js";
import type { GuestUsers } from "../runtime/guest-users.js";
import type { GuestAgentClient } from "../runtime/types.js";
import { shareInSpace } from "../spaces/shared-files.js";
import { anchored, ChangedPath, type HeldDir, holdDir, NOFOLLOW, removeTree } from "./beneath.js";
import { type UploadSink, Uploads } from "./uploads.js";

const { FILE_READ_MAX_BYTES, FILE_WRITE_MAX_BYTES } = fileTools;

export interface FileMount {
  mountName: string;
  hostPath: string;
  readOnly: boolean;
}

export interface SpaceFilesDeps {
  /** The host folder behind /space: `<data>/spaces/<id>/folder/`, or `<data>/super/<nodeId>/` for the Super Space. */
  folder(spaceId: string): string;
  /** Granted host folders, mounted at /mnt/<mountName>. */
  mounts(spaceId: string): readonly FileMount[];
  /** The guest agent for /work; undefined when the space has no VM (the Super Space) or it is down. */
  guest(spaceId: string): GuestAgentClient | undefined;
  /** The Linux user a person's file calls run as inside the VM (guest-agent.md §4). */
  linuxUser(principal: Principal, spaceId: string): string;
  /**
   * Makes that user in the VM before a call runs as it, as jobs and terminals do: a person may open Files before
   * anything else of theirs ran there. Without it the user must already exist.
   */
  users?: GuestUsers;
  /**
   * Whether an app may touch a path; apps only reach paths their manifest was granted
   * (apps.md). Without this callback apps are refused everywhere.
   */
  appMayAccess?(principal: Principal, spaceId: string, path: string, mode: "read" | "write"): boolean;
  secrets?(spaceId: string): SecretValues;
  /** Called after a write or delete under /space, with the path relative to the space folder. */
  afterSpaceWrite?(spaceId: string, relPath: string): void;
  /**
   * Computer (the Super Space) has no VM: its /work is a folder on the host, given here; a space with a VM leaves
   * it undefined and its /work lives in the VM.
   */
  hostWork?(spaceId: string): string | undefined;
  /**
   * Computer's jobs see real host paths and may point a person at any file on the computer. For such a space this
   * gives the folder that stays closed (TurnPanel's own data, which holds its keys and databases); undefined for
   * every other space, which reaches only /space, /work and its shares.
   */
  hostClosed?(spaceId: string): string | undefined;
}

export interface FileEntryInfo {
  name: string;
  path: string;
  kind: "file" | "dir" | "symlink";
  size: number;
  modifiedAt: string;
}

type Target =
  | {
      kind: "host";
      virtual: string;
      abs: string;
      root: string;
      readOnly: boolean;
      space: boolean;
      rel: string;
      /** The virtual root of `root`: /space, /work, /mnt/<name>, or / for the rest of Computer's host. */
      area: string;
    }
  | { kind: "guest"; virtual: string; abs: string };

type HostTarget = Extract<Target, { kind: "host" }>;

const INSTRUCTION_FILES = new Set(["AGENTS.md", "SOUL.md", "USER.md", "HEARTBEAT.md"]);

/**
 * files.list, files.read and files.write for /space, /work and granted /mnt shares.
 * /space and /mnt are host folders read directly; /work lives in the VM and goes through the guest agent.
 */
export class SpaceFiles {
  private readonly uploads = new Uploads();
  constructor(private readonly deps: SpaceFilesDeps) {}

  location(principal: Principal, spaceId: string, path: string): string {
    if (path === "/mnt" && !this.deps.hostWork?.(spaceId)) return path;
    return this.resolve(principal, spaceId, path, "read").virtual;
  }

  async identify(principal: Principal, spaceId: string, path: string): Promise<fileTools.FileLocation> {
    let virtual = path;
    const kindAt = async (candidate: string) => {
      try {
        if (candidate === "/mnt" && !this.deps.hostWork?.(spaceId)) return "folder";
        const t = this.resolve(principal, spaceId, candidate, "read");
        if (candidate === path) virtual = t.virtual;
        if (t.kind === "guest") {
          return await this.asUser(principal, spaceId, async (fs, user) => {
            const st = await fs.stat(user, t.abs, true);
            if (st.isDir) return "folder";
            if (!st.isSymlink) return "file";
            // Older guests ignore follow. Opening the target as a directory or file still follows the link.
            try {
              await fs.list(user, t.abs);
              return "folder";
            } catch (error) {
              if (!(error instanceof ApiError) || error.code !== "internal") throw error;
              await fs.read(user, t.abs, { offset: 0, length: 1 });
              return "file";
            }
          });
        }
        const real = realpathSync.native(t.abs);
        this.assertReal(t, real, { principal, spaceId, mode: "read" });
        const st = statSync(real);
        if (st.isDirectory()) return "folder";
        if (st.isFile()) return "file";
        throw new ApiError("invalid_input", "This item is neither a file nor a folder.");
      } catch (error) {
        if (error instanceof ApiError && error.code === "not_found") return "missing";
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return "missing";
        if (code === "EACCES" || code === "EPERM")
          throw new ApiError("forbidden", "You don't have access to this path.");
        throw error;
      }
    };
    const kind = await kindAt(path);
    if (kind !== "missing") return { kind, path: virtual };

    let parent = posix.dirname(virtual);
    while (parent !== "." && parent !== virtual) {
      try {
        if ((await kindAt(parent)) === "folder") return { kind, path: virtual, parent };
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "forbidden")) throw error;
      }
      const next = posix.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    return { kind, path: virtual };
  }

  async list(
    principal: Principal,
    spaceId: string,
    path: string,
    agentHints = false,
  ): Promise<FileEntryInfo[]> {
    if (path === "/mnt" && !this.deps.hostWork?.(spaceId)) {
      if (principal.caller === "app" && !this.deps.appMayAccess?.(principal, spaceId, path, "read"))
        throw new ApiError("forbidden", "This app cannot list shared folders.");
      return this.deps.mounts(spaceId).map((mount) => ({
        name: mount.mountName,
        path: `/mnt/${mount.mountName}`,
        kind: "dir",
        size: 0,
        modifiedAt: new Date(0).toISOString(),
      }));
    }
    const t = this.resolve(principal, spaceId, path, "read");
    if (t.kind === "guest") {
      const entries = await this.asUser(principal, spaceId, (fs, user) => fs.list(user, t.abs));
      return entries.map((e) => ({
        name: e.name,
        path: posix.join(t.virtual, e.name),
        kind: e.isDir ? "dir" : e.isSymlink ? "symlink" : "file",
        size: e.size,
        modifiedAt: e.modifiedAt,
      }));
    }
    if (!existsSync(t.abs) || !statSync(t.abs).isDirectory()) {
      throw new ApiError(
        "not_found",
        `${t.virtual} isn't a folder.${agentHints ? " Use files.list on a folder." : ""}`,
      );
    }
    const real = canonical(t.abs);
    this.assertReal(t, real, { principal, spaceId, mode: "read" });
    const dir = this.holdReal(t, real);
    try {
      return this.listHeld(principal, spaceId, t, real, dir);
    } finally {
      dir.close();
    }
  }

  private listHeld(
    principal: Principal,
    spaceId: string,
    t: HostTarget,
    real: string,
    dir: HeldDir,
  ): FileEntryInfo[] {
    return readdirSync(dir.path())
      .filter((name) => {
        if (t.space && t.rel === "" && name === ".system") return false;
        // An alias of the space folder (a link to it, or a share that holds it) must not show .system either.
        return name.toLowerCase() !== ".system" || !this.isSystem(spaceId, join(real, name));
      })
      .flatMap((name) => {
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(dir.path(name));
        } catch {
          // An entry the account may not even look at (Windows keeps a few at the root of a drive) is left out
          // rather than failing the whole listing.
          return [];
        }
        let directoryLink = false;
        if (st.isSymbolicLink()) {
          try {
            const linked = this.resolve(principal, spaceId, posix.join(t.virtual, name), "read");
            directoryLink = linked.kind === "host" && statSync(linked.abs).isDirectory();
          } catch {
            // Broken, inaccessible and protected links stay links.
          }
        }
        return [
          {
            name,
            path: posix.join(t.virtual, name),
            kind:
              st.isDirectory() || directoryLink
                ? ("dir" as const)
                : st.isSymbolicLink()
                  ? ("symlink" as const)
                  : ("file" as const),
            size: st.size,
            modifiedAt: st.mtime.toISOString(),
          },
        ];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async read(
    principal: Principal,
    spaceId: string,
    path: string,
    range: {
      offset: number;
      length?: number | undefined;
      attachmentSnapshot?: boolean;
      agentHints?: boolean;
    },
  ): Promise<{
    path: string;
    encoding: "utf8" | "base64";
    content: string;
    size: number;
    more: boolean;
    etag?: string;
  }> {
    const t = this.resolve(principal, spaceId, path, "read");
    const want = Math.min(range.length ?? FILE_READ_MAX_BYTES, FILE_READ_MAX_BYTES);
    let bytes: Uint8Array;
    let size: number;
    if (range.attachmentSnapshot) {
      if (
        t.kind !== "host" ||
        !t.space ||
        t.virtual !== path ||
        range.offset !== 0 ||
        !/^\/space\/\.jobs\/(?:uploads\/[^/]+|[^/]+\/attachments)\/[^/]+$/.test(path)
      )
        throw new ApiError("forbidden", "Expected a staged space attachment.");
      const root = realpathSync.native(t.root);
      const absolute = join(root, t.rel);
      const flags = constants.O_RDONLY | constants.O_NONBLOCK;
      const dir = anchored ? holdDir(root, dirname(absolute)) : undefined;
      try {
        // Darwin's O_NOFOLLOW_ANY rejects symlinks in every component in one open.
        if (!dir && process.platform !== "darwin")
          throw new ApiError("unavailable", "Safe attachment reads are unavailable.");
        const fd = dir
          ? openSync(dir.path(basename(absolute)), flags | NOFOLLOW)
          : openSync(absolute, flags | 0x20000000);
        try {
          this.assertOpened(principal, spaceId, t, fd);
          const st = fstatSync(fd);
          size = st.size;
          if (!st.isFile() || size < 1 || size > want || st.nlink !== 1)
            throw new ApiError("invalid_input", "Expected a bounded regular attachment.");
          const data = Buffer.alloc(size);
          if (readSync(fd, data, 0, size, 0) !== size || fstatSync(fd).size !== size)
            throw new ApiError("conflict", "Attachment changed during read.");
          bytes = data;
        } finally {
          closeSync(fd);
        }
      } finally {
        dir?.close();
      }
    } else if (t.kind === "guest") {
      const read = await this.asUser(principal, spaceId, async (fs, user) => {
        const st = await fs.stat(user, t.abs, true);
        if (st.isDir)
          throw new ApiError(
            "invalid_input",
            `${t.virtual} is a folder.${range.agentHints ? " Use files.list." : ""}`,
          );
        const chunks: Uint8Array[] = [];
        let got = 0;
        while (got < want) {
          const part = await fs.read(user, t.abs, { offset: range.offset + got, length: want - got });
          chunks.push(part.bytes);
          got += part.bytes.length;
          if (part.eof || part.bytes.length === 0) break;
        }
        return { size: st.size, bytes: Buffer.concat(chunks) };
      });
      size = read.size;
      bytes = read.bytes;
    } else {
      if (!existsSync(t.abs))
        throw new ApiError(
          "not_found",
          `${t.virtual} doesn't exist.${range.agentHints ? " Use files.list on its folder." : ""}`,
        );
      if (statSync(t.abs).isDirectory())
        throw new ApiError(
          "invalid_input",
          `${t.virtual} is a folder.${range.agentHints ? " Use files.list." : ""}`,
        );
      // Computer's reads of the rest of the host have no folder to stay in; the rest is opened from its folder.
      const held =
        t.area === "/" ? undefined : this.hold(t, { principal, spaceId, mode: "read" }, { follow: true });
      try {
        const fd = held ? this.openHeld(t, held.dir, held.name) : openSync(t.abs, "r");
        try {
          this.assertOpened(principal, spaceId, t, fd);
          const st = fstatSync(fd);
          if (st.isDirectory())
            throw new ApiError(
              "invalid_input",
              `${t.virtual} is a folder.${range.agentHints ? " Use files.list." : ""}`,
            );
          size = st.size;
          const length = Math.max(0, Math.min(want, size - range.offset));
          const buf = Buffer.alloc(length);
          readSync(fd, buf, 0, length, range.offset);
          bytes = buf;
        } finally {
          closeSync(fd);
        }
      } finally {
        held?.dir.close();
      }
    }
    const more = range.offset + bytes.length < size;
    const text = range.attachmentSnapshot ? undefined : decodeText(bytes, more);
    const etag = range.offset === 0 && !more ? createHash("sha256").update(bytes).digest("hex") : undefined;
    return text === undefined
      ? {
          path: t.virtual,
          encoding: "base64",
          content: Buffer.from(bytes).toString("base64"),
          size,
          more,
          etag,
        }
      : { path: t.virtual, encoding: "utf8", content: text, size, more, etag };
  }

  async upload(
    principal: Principal,
    spaceId: string,
    input: {
      path: string;
      content?: string | undefined;
      encoding: "utf8" | "base64";
      makeDirs: boolean;
      ifAbsent?: boolean | undefined;
      upload: { id: string; size: number; offset: number; action: "chunk" | "status" | "finish" | "cancel" };
    },
    onComplete?: (path: string, size: number) => void,
  ): Promise<{ path: string; size: number; offset: number }> {
    const t = this.resolve(principal, spaceId, input.path, "write");
    if (t.kind === "host" && (t.readOnly || (t.space && isGuardedPath(t.rel))))
      throw new ApiError(
        "forbidden",
        "This path does not accept upload sessions. Use a bounded files.write for instruction, memory or skill files.",
      );
    const key = JSON.stringify([
      principal.caller,
      principal.personId,
      principal.keyId,
      principal.jobId,
      principal.runId,
      principal.appId,
      spaceId,
      t.virtual,
      input.upload.id,
    ]);
    if ((input.content?.length ?? 0) > (fileTools.FILE_UPLOAD_CHUNK_BYTES * 4) / 3 + 4)
      throw new ApiError("quota_exceeded", "Upload chunks must be at most 512 KiB.");
    const bytes = Buffer.from(input.content ?? "", input.encoding);
    const offset = await this.uploads.call(key, input.upload, bytes, async (): Promise<UploadSink> => {
      const existing = await this.entry(principal, spaceId, t);
      if (existing && (input.ifAbsent || existing.kind !== "file"))
        throw new ApiError("conflict", `${t.virtual} already exists.`);
      if (t.kind === "guest") {
        const tmp = `${t.abs}.upload-${randomUUID()}`;
        await this.asUser(principal, spaceId, (fs, user) =>
          fs.write(user, tmp, new Uint8Array(), { makeDirs: input.makeDirs, exclusive: true, mode: 0o666 }),
        );
        return {
          free: () =>
            this.asUser(principal, spaceId, async (fs, user) => {
              if (!fs.free)
                throw new ApiError("unavailable", "Update this space's base image to enable large uploads.");
              return fs.free(user, tmp);
            }),
          write: (chunk, at) =>
            this.asUser(principal, spaceId, (fs, user) => fs.write(user, tmp, chunk, { offset: at })),
          finish: () =>
            this.asUser(principal, spaceId, async (fs, user) => {
              if (!fs.publish)
                throw new ApiError("unavailable", "Update this space's base image to enable large uploads.");
              await fs.publish(user, tmp, t.abs, input.ifAbsent === true);
              onComplete?.(t.virtual, input.upload.size);
            }),
          cancel: () => this.asUser(principal, spaceId, (fs, user) => fs.delete(user, tmp)),
        };
      }
      const { dir, name } = this.hold(t, { principal, spaceId, mode: "write" }, { create: input.makeDirs });
      const tmp = dir.path(`.upload-${randomUUID()}`);
      let fd: number;
      try {
        fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
      } catch (e) {
        dir.close();
        throw e;
      }
      let closed = false;
      const close = () => {
        if (!closed) {
          closed = true;
          closeSync(fd);
          dir.close();
        }
      };
      return {
        free: async () => {
          const st = statfsSync(tmp);
          return st.bavail * st.bsize;
        },
        write: async (chunk, at) => {
          let n = 0;
          while (n < chunk.length) n += writeSync(fd, chunk, n, chunk.length - n, at + n);
        },
        finish: async () => {
          // Recheck grants and protected paths immediately before publishing.
          this.resolve(principal, spaceId, t.virtual, "write");
          this.assertOpened(principal, spaceId, t, fd);
          const staged = lstatSync(tmp);
          const opened = fstatSync(fd);
          if (!staged.isFile() || staged.ino !== opened.ino || staged.dev !== opened.dev)
            throw new ApiError("conflict", "The staged upload changed. Start it again.");
          if (t.space) shareInSpace(tmp);
          if (input.ifAbsent) {
            linkSync(tmp, dir.path(name));
            rmSync(tmp);
          } else renameSync(tmp, dir.path(name));
          close();
          if (t.space) this.deps.afterSpaceWrite?.(spaceId, t.rel);
          onComplete?.(t.virtual, input.upload.size);
        },
        cancel: async () => {
          try {
            rmSync(tmp, { force: true });
          } finally {
            close();
          }
        },
      };
    });
    return { path: t.virtual, size: input.upload.size, offset };
  }

  async write(
    principal: Principal,
    spaceId: string,
    input: {
      path: string;
      content?: string | undefined;
      encoding: "utf8" | "base64";
      makeDirs: boolean;
      delete?: boolean | undefined;
      ifMatch?: string | undefined;
      ifAbsent?: boolean | undefined;
    },
  ): Promise<{ path: string; size: number; deleted: boolean }> {
    const t = this.resolve(principal, spaceId, input.path, "write");
    if (t.kind === "host" && t.readOnly) {
      throw new ApiError(
        "forbidden",
        `${t.virtual} is in a folder shared read-only. Ask a space admin to share it with write access.`,
      );
    }

    if (input.delete) {
      if (t.kind === "guest") {
        if (t.abs === "/work") throw new ApiError("invalid_input", "/work itself can't be deleted.");
        await this.asUser(principal, spaceId, (fs, user) => fs.delete(user, t.abs));
      } else {
        if (t.rel === "")
          throw new ApiError("invalid_input", `${t.virtual} is a root folder and can't be deleted.`);
        if (!existsSync(t.abs)) throw new ApiError("not_found", `${t.virtual} doesn't exist.`);
        const { dir, name } = this.hold(t, { principal, spaceId, mode: "write" });
        try {
          const entry = dir.path(name);
          if (!existsSync(entry)) throw new ApiError("not_found", `${t.virtual} doesn't exist.`);
          if (lstatSync(entry).isDirectory()) {
            throw new ApiError("invalid_input", `${t.virtual} is a folder. Delete its files one by one.`);
          }
          rmSync(entry);
        } finally {
          dir.close();
        }
        if (t.space) this.deps.afterSpaceWrite?.(spaceId, t.rel);
      }
      return { path: t.virtual, size: 0, deleted: true };
    }

    if (input.ifMatch !== undefined && input.ifAbsent) {
      throw new ApiError("invalid_input", "Choose either ifMatch or ifAbsent for a write.");
    }
    if (input.ifMatch !== undefined || input.ifAbsent) {
      const existing = await this.entry(principal, spaceId, t);
      if (input.ifAbsent && existing) throw new ApiError("conflict", `${t.virtual} already exists.`);
      if (input.ifMatch !== undefined) {
        if (existing?.kind !== "file" || existing.size > FILE_READ_MAX_BYTES)
          throw new ApiError(
            "conflict",
            `${t.virtual} changed since it was opened. Reload it before saving.`,
          );
        const current = await this.read(principal, spaceId, t.virtual, { offset: 0 });
        if (current.etag !== input.ifMatch)
          throw new ApiError(
            "conflict",
            `${t.virtual} changed since it was opened. Reload it before saving.`,
          );
      }
    }

    if (input.content === undefined) {
      throw new ApiError("invalid_input", "Send `content` to write a file, or `delete: true` to delete it.");
    }
    const bytes =
      input.encoding === "base64" ? Buffer.from(input.content, "base64") : Buffer.from(input.content, "utf8");
    if (bytes.length > FILE_WRITE_MAX_BYTES) {
      throw new ApiError(
        "quota_exceeded",
        `That is ${bytes.length} bytes; one write may be at most ${FILE_WRITE_MAX_BYTES}. Write it in pieces from a program in the space instead.`,
      );
    }
    if (t.kind === "host" && t.space && isGuardedPath(t.rel)) {
      const text = decodeText(bytes);
      if (text !== undefined) refuseSecrets(text, `The file ${t.virtual}`, this.deps.secrets?.(spaceId));
    }

    if (t.kind === "guest") {
      // A new file in /work is asked for as 0666, as a tool makes one, so the folder's default ACL leaves it
      // group-writable from the start like a job's (guest-agent.md §4). Elsewhere, and for a file that exists, the
      // agent's own mode stands.
      const shared = t.abs === "/work" || t.abs.startsWith("/work/");
      await this.asUser(principal, spaceId, (fs, user) =>
        fs.write(user, t.abs, bytes, {
          makeDirs: input.makeDirs,
          exclusive: input.ifAbsent,
          ...(shared ? { mode: 0o666 } : {}),
        }),
      );
    } else {
      if (existsSync(t.abs) && lstatSync(t.abs).isDirectory()) {
        throw new ApiError("invalid_input", `${t.virtual} is a folder. Give a file path.`);
      }
      if (existsSync(t.abs) && lstatSync(t.abs).isSymbolicLink()) {
        throw new ApiError("forbidden", `${t.virtual} is a link. Choose the file it points to.`);
      }
      if (!existsSync(dirname(t.abs)) && !input.makeDirs)
        throw new ApiError(
          "not_found",
          `The folder for ${t.virtual} doesn't exist. Create the folder first.`,
        );
      // Missing folders are made, and the file written and renamed, inside the folder held open from the root.
      const { dir, name } = this.hold(t, { principal, spaceId, mode: "write" }, { create: input.makeDirs });
      try {
        const target = dir.path(name);
        const st = existsSync(target) || isLink(target) ? lstatSync(target) : undefined;
        if (st?.isDirectory())
          throw new ApiError("invalid_input", `${t.virtual} is a folder. Give a file path.`);
        if (st?.isSymbolicLink())
          throw new ApiError("forbidden", `${t.virtual} is a link. Choose the file it points to.`);
        const volume = statfsSync(dir.path());
        const free = volume.bavail * volume.bsize;
        if (free < bytes.length)
          throw new ApiError(
            "quota_exceeded",
            `Not enough space in this space: ${Math.floor(free / 1024 / 1024)} MB free`,
          );
        const tmp = dir.path(`${name}.tmp-${randomUUID()}`);
        try {
          writeFileSync(tmp, bytes, { flag: "wx" });
          // Only a file in the space's own folder is opened to the sandbox; Computer can write anywhere on the host.
          if (t.space) shareInSpace(tmp);
          if (input.ifAbsent) {
            copyFileSync(tmp, target, constants.COPYFILE_EXCL);
            if (t.space) shareInSpace(target);
          } else renameSync(tmp, target);
        } finally {
          rmSync(tmp, { force: true });
        }
      } finally {
        dir.close();
      }
      if (t.space) this.deps.afterSpaceWrite?.(spaceId, t.rel);
    }
    return { path: t.virtual, size: bytes.length, deleted: false };
  }

  /** Copy or move one entry without replacing a different file at the destination. */
  async transfer(
    principal: Principal,
    spaceId: string,
    from: string,
    to: string,
    operation: "copy" | "move",
    options: {
      toSpace?: string | undefined;
      makeDirs?: boolean | undefined;
      reuseIdentical?: boolean | undefined;
    } = {},
  ): Promise<{ from: string; to: string; size: number; toSpace?: string; reused?: boolean }> {
    const targetSpaceId = options.toSpace ?? spaceId;
    const crossSpace = targetSpaceId !== spaceId;
    const makeDirs = Boolean(options.makeDirs);
    const reuseIdentical = Boolean(options.reuseIdentical);
    const source = this.resolve(principal, spaceId, from, "read");
    const target = this.resolve(principal, targetSpaceId, to, "write");
    if (!crossSpace && source.virtual === target.virtual)
      throw new ApiError("invalid_input", "Choose a different destination for the file.");
    if (target.kind === "host" && target.readOnly)
      throw new ApiError("forbidden", `${target.virtual} is in a read-only folder.`);
    if ((source.kind === "host" && source.rel === "") || (source.kind === "guest" && source.abs === "/"))
      throw new ApiError("invalid_input", "A root folder cannot be moved or copied.");
    if ((target.kind === "host" && target.rel === "") || (target.kind === "guest" && target.abs === "/"))
      throw new ApiError("invalid_input", "Choose a file or folder name below a root.");
    if (operation === "move" && source.kind === "host" && source.readOnly)
      throw new ApiError("forbidden", `${source.virtual} is in a read-only folder.`);
    const entry = await this.entry(principal, spaceId, source);
    if (!entry) throw new ApiError("not_found", `${source.virtual} doesn't exist.`);
    if (entry.kind === "symlink") throw new ApiError("forbidden", "Links cannot be copied or moved here.");
    const existing = await this.entry(principal, targetSpaceId, target);
    if (existing) {
      if (
        operation === "copy" &&
        reuseIdentical &&
        entry.kind === "file" &&
        existing.kind === "file" &&
        entry.size === existing.size &&
        (await this.hashEntry(principal, spaceId, source)) ===
          (await this.hashEntry(principal, targetSpaceId, target))
      ) {
        if (target.kind === "host" && target.space) shareInSpace(target.abs);
        return {
          from: source.virtual,
          to: target.virtual,
          size: entry.size,
          ...(crossSpace ? { toSpace: targetSpaceId } : {}),
          reused: true,
        };
      }
      throw new ApiError("conflict", `${target.virtual} already exists. Choose another name.`);
    }
    if (source.kind === "host" && target.kind === "host") {
      if (!makeDirs && !existsSync(dirname(target.abs)))
        throw new ApiError("not_found", "The destination folder doesn't exist.");
      if (entry.kind === "dir") {
        const sourceReal = realpathSync(source.abs);
        const destinationReal = join(canonical(dirname(target.abs)), basename(target.abs));
        if (destinationReal === sourceReal || destinationReal.startsWith(`${sourceReal}${sep}`))
          throw new ApiError("invalid_input", "A folder cannot be copied into itself.");
      }
      const sameSkillFolder =
        !crossSpace &&
        operation === "move" &&
        entry.kind === "dir" &&
        source.space &&
        target.space &&
        source.rel.split("/").slice(0, 2).join("/") === target.rel.split("/").slice(0, 2).join("/") &&
        /^skills\/[^/]+\//.test(source.rel) &&
        /^skills\/[^/]+\//.test(target.rel);
      if (entry.kind === "dir" && target.space && isGuardedPath(target.rel) && !sameSkillFolder)
        throw new ApiError("forbidden", "A folder cannot be copied into a guarded space folder.");
      if (target.space && isGuardedPath(target.rel) && entry.kind === "file") {
        if (entry.size > FILE_WRITE_MAX_BYTES)
          throw new ApiError("quota_exceeded", "This file is too large to copy into a guarded folder.");
      }
      // Both ends are reached through their folders held open from their roots, as in write.
      const fromHeld = this.hold(source, { principal, spaceId, mode: "read" });
      try {
        const toHeld = this.hold(
          target,
          { principal, spaceId: targetSpaceId, mode: "write" },
          { create: makeDirs },
        );
        try {
          const fromPath = fromHeld.dir.path(fromHeld.name);
          const toPath = toHeld.dir.path(toHeld.name);
          if (sameSkillFolder) {
            if (!lstatSync(fromPath).isDirectory() || existsSync(toPath))
              throw new ApiError("conflict", "The folder changed while it was being moved.");
            renameSync(fromPath, toPath);
          } else if (entry.kind === "dir") {
            await mkdir(toPath);
            if (target.space) shareInSpace(toPath);
            try {
              for (const name of readdirSync(fromPath))
                await this.transfer(
                  principal,
                  spaceId,
                  posix.join(source.virtual, name),
                  posix.join(target.virtual, name),
                  "copy",
                  { toSpace: targetSpaceId, reuseIdentical },
                );
            } catch (error) {
              try {
                removeTree(toHeld.dir, toHeld.name);
              } catch {
                // Best effort: what was copied so far stays, and the first error is the one to report.
              }
              throw error;
            }
          } else {
            const fd = this.openHeld(source, fromHeld.dir, fromHeld.name);
            try {
              this.assertOpened(principal, spaceId, source, fd);
              if (!fstatSync(fd).isFile())
                throw new ApiError("conflict", `${source.virtual} changed while it was being copied.`);
              if (target.space && isGuardedPath(target.rel))
                refuseSecrets(
                  readFileSync(fd, "utf8"),
                  `The file ${target.virtual}`,
                  this.deps.secrets?.(targetSpaceId),
                );
              await copyFile(
                fromHeld.dir.fdPath(fd) ?? fromPath,
                toPath,
                constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
              );
            } finally {
              closeSync(fd);
            }
            if (target.space) shareInSpace(toPath);
          }
          if (operation === "move" && !sameSkillFolder) {
            try {
              // A folder is emptied through descriptors, so a sub-folder swapped for a link isn't followed out.
              if (entry.kind === "dir") removeTree(fromHeld.dir, fromHeld.name);
              else rmSync(fromPath);
            } catch {
              throw new ApiError(
                "conflict",
                `The copy was made at ${target.virtual}, but ${source.virtual} could not be removed.`,
              );
            }
          }
        } finally {
          toHeld.dir.close();
        }
      } finally {
        fromHeld.dir.close();
      }
      if (source.space && operation === "move") this.deps.afterSpaceWrite?.(spaceId, source.rel);
      if (target.space) this.deps.afterSpaceWrite?.(targetSpaceId, target.rel);
      return {
        from: source.virtual,
        to: target.virtual,
        size: entry.size,
        ...(crossSpace ? { toSpace: targetSpaceId } : {}),
      };
    }
    if (entry.kind === "dir") {
      if (!crossSpace && source.kind === "guest" && target.kind === "guest") {
        if (target.abs.startsWith(`${source.abs}/`))
          throw new ApiError("invalid_input", "A folder cannot be copied into itself.");
        if (makeDirs) await this.ensureGuestParent(principal, targetSpaceId, target.abs);
        if (operation === "move")
          await this.asUser(principal, spaceId, (fs, user) => fs.rename(user, source.abs, target.abs));
        else {
          const user = this.deps.linuxUser(principal, spaceId);
          const guest = this.guestOf(spaceId).fs;
          const copyFolder = async (fromPath: string, toPath: string): Promise<void> => {
            await guest.mkdir(user, toPath);
            for (const child of await guest.list(user, fromPath)) {
              if (child.isSymlink)
                throw new ApiError("forbidden", "Links inside folders cannot be copied here.");
              const fromChild = posix.join(fromPath, child.name);
              const toChild = posix.join(toPath, child.name);
              if (child.isDir) await copyFolder(fromChild, toChild);
              else await this.transfer(principal, spaceId, fromChild, toChild, "copy");
            }
          };
          try {
            await copyFolder(source.abs, target.abs);
          } catch (error) {
            await guest.delete(user, target.abs, { recursive: true }).catch(() => undefined);
            throw error;
          }
        }
        return { from: source.virtual, to: target.virtual, size: entry.size };
      }
      throw new ApiError(
        "invalid_input",
        "Moving or copying this folder between filesystems isn't available. Move its files individually.",
      );
    }
    if (!crossSpace && source.kind === "guest" && target.kind === "guest") {
      if (makeDirs) await this.ensureGuestParent(principal, targetSpaceId, target.abs);
      await this.asUser(principal, spaceId, (fs, user) =>
        operation === "move"
          ? fs.rename(user, source.abs, target.abs)
          : fs.copy(user, source.abs, target.abs),
      );
      return { from: source.virtual, to: target.virtual, size: entry.size };
    }
    if (entry.size > fileTools.FILE_UPLOAD_MAX_BYTES)
      throw new ApiError("quota_exceeded", fileTools.FILE_UPLOAD_LIMIT_MESSAGE);
    if (entry.size <= FILE_WRITE_MAX_BYTES) {
      const pieces: Buffer[] = [];
      for (let offset = 0; offset < entry.size; ) {
        const part = await this.read(principal, spaceId, source.virtual, { offset });
        const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
        if (bytes.length === 0)
          throw new ApiError("conflict", `${source.virtual} changed while it was being copied.`);
        pieces.push(bytes);
        offset += bytes.length;
      }
      const content = Buffer.concat(pieces);
      await this.write(principal, targetSpaceId, {
        path: target.virtual,
        content: content.toString("base64"),
        encoding: "base64",
        makeDirs,
        ifAbsent: true,
      });
    } else {
      const uploadId = `transfer-${randomUUID()}`;
      try {
        let offset = 0;
        while (offset < entry.size) {
          const length = Math.min(fileTools.FILE_UPLOAD_CHUNK_BYTES, entry.size - offset);
          const part = await this.read(principal, spaceId, source.virtual, { offset, length });
          const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
          if (bytes.length === 0)
            throw new ApiError("conflict", `${source.virtual} changed while it was being copied.`);
          await this.upload(principal, targetSpaceId, {
            path: target.virtual,
            content: bytes.toString("base64"),
            encoding: "base64",
            makeDirs,
            ifAbsent: true,
            upload: { id: uploadId, size: entry.size, offset, action: "chunk" },
          });
          offset += bytes.length;
        }
        await this.upload(principal, targetSpaceId, {
          path: target.virtual,
          encoding: "base64",
          makeDirs,
          ifAbsent: true,
          upload: { id: uploadId, size: entry.size, offset: entry.size, action: "finish" },
        });
      } catch (error) {
        await this.upload(principal, targetSpaceId, {
          path: target.virtual,
          encoding: "base64",
          makeDirs,
          ifAbsent: true,
          upload: { id: uploadId, size: entry.size, offset: 0, action: "cancel" },
        }).catch(() => undefined);
        throw error;
      }
    }
    if (operation === "move") {
      try {
        await this.write(principal, spaceId, {
          path: source.virtual,
          encoding: "utf8",
          makeDirs: false,
          delete: true,
        });
      } catch {
        throw new ApiError(
          "conflict",
          `The copy was made at ${target.virtual}, but ${source.virtual} could not be removed.`,
        );
      }
    }
    return {
      from: source.virtual,
      to: target.virtual,
      size: entry.size,
      ...(crossSpace ? { toSpace: targetSpaceId } : {}),
    };
  }

  /** Compute a streaming SHA-256 digest of a regular file so identical cross-space copies can be reused cleanly. */
  private async hashEntry(principal: Principal, spaceId: string, target: Target): Promise<string> {
    const hash = createHash("sha256");
    if (target.kind === "host") {
      const held = this.hold(target, { principal, spaceId, mode: "read" });
      try {
        const fd = this.openHeld(target, held.dir, held.name);
        try {
          this.assertOpened(principal, spaceId, target, fd);
          const st = fstatSync(fd);
          if (!st.isFile()) throw new ApiError("conflict", `${target.virtual} is no longer a regular file.`);
          const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 1), 256 * 1024));
          let offset = 0;
          while (offset < st.size) {
            const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - offset), offset);
            if (n <= 0) break;
            hash.update(buf.subarray(0, n));
            offset += n;
          }
          return hash.digest("hex");
        } finally {
          closeSync(fd);
        }
      } finally {
        held.dir.close();
      }
    }
    let offset = 0;
    while (true) {
      const part = await this.read(principal, spaceId, target.virtual, {
        offset,
        length: FILE_READ_MAX_BYTES,
      });
      const bytes = Buffer.from(part.content, part.encoding === "base64" ? "base64" : "utf8");
      if (bytes.length > 0) hash.update(bytes);
      offset += bytes.length;
      if (!part.more || bytes.length === 0) break;
    }
    return hash.digest("hex");
  }

  /** Ensure missing parent folders exist inside a VM before copying or moving into them. */
  private async ensureGuestParent(principal: Principal, spaceId: string, abs: string): Promise<void> {
    const parent = posix.dirname(abs);
    if (!parent || parent === "/" || parent === ".") return;
    const parts = parent.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = `${current}/${part}`;
      const existing = await this.entry(principal, spaceId, {
        kind: "guest",
        virtual: current,
        abs: current,
      });
      if (!existing) await this.asUser(principal, spaceId, (fs, user) => fs.mkdir(user, current));
    }
  }

  async mkdir(principal: Principal, spaceId: string, path: string): Promise<string> {
    const t = this.resolve(principal, spaceId, path, "write");
    if ((t.kind === "host" && (t.readOnly || t.rel === "")) || (t.kind === "guest" && t.abs === "/"))
      throw new ApiError("forbidden", `${t.virtual} cannot be created here.`);
    if (await this.entry(principal, spaceId, t))
      throw new ApiError("conflict", `${t.virtual} already exists.`);
    if (t.kind === "guest") await this.asUser(principal, spaceId, (fs, user) => fs.mkdir(user, t.abs));
    else {
      if (!existsSync(dirname(t.abs))) throw new ApiError("not_found", "The parent folder doesn't exist.");
      const { dir, name } = this.hold(t, { principal, spaceId, mode: "write" });
      try {
        mkdirSync(dir.path(name));
        if (t.space) shareInSpace(dir.path(name));
      } finally {
        dir.close();
      }
      if (t.space) this.deps.afterSpaceWrite?.(spaceId, t.rel);
    }
    return t.virtual;
  }

  private async entry(principal: Principal, spaceId: string, t: Target): Promise<FileEntryInfo | undefined> {
    if (t.kind === "host") {
      if (!existsSync(t.abs)) return undefined;
      const st = lstatSync(t.abs);
      return {
        name: posix.basename(t.virtual),
        path: t.virtual,
        kind: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : "file",
        size: st.size,
        modifiedAt: st.mtime.toISOString(),
      };
    }
    try {
      const st = await this.asUser(principal, spaceId, (fs, user) => fs.stat(user, t.abs));
      return {
        name: st.name,
        path: t.virtual,
        kind: st.isSymlink ? "symlink" : st.isDir ? "dir" : "file",
        size: st.size,
        modifiedAt: st.modifiedAt,
      };
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_found") return undefined;
      throw e;
    }
  }

  // -- paths --------------------------------------------------------------------------------

  /** Turns a virtual path into where it lives, refusing anything outside the allowed folders. */
  /**
   * The file at `path` as a file on this host, to hand to the host's own app: itself when it lives on the host,
   * else a copy out of the VM in a temporary folder (at most 512 MiB).
   */
  async hostCopy(principal: Principal, spaceId: string, path: string, tmp: string): Promise<string> {
    const t = this.resolve(principal, spaceId, path, "read");
    if (t.kind === "host") {
      if (!existsSync(t.abs)) throw new ApiError("not_found", `${t.virtual} doesn't exist.`);
      if (!statSync(t.abs).isFile()) throw new ApiError("invalid_input", `${t.virtual} isn't a file.`);
      return t.abs;
    }
    const user = this.deps.linuxUser(principal, spaceId);
    const fs = this.guestOf(spaceId).fs;
    const st = await this.asUser(principal, spaceId, (guest, as) => guest.stat(as, t.abs, true));
    if (st.isDir)
      throw new ApiError("invalid_input", `${t.virtual} is a folder; only files are copied out to open.`);
    if (st.size > 512 * 1024 * 1024)
      throw new ApiError("invalid_input", `${t.virtual} is too big to open here; download it.`);
    const dir = mkdtempSync(join(tmp, "open-"));
    const out = join(dir, posix.basename(t.virtual) || "file");
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < st.size) {
      const part = await fs.read(user, t.abs, { offset, length: FILE_READ_MAX_BYTES });
      if (part.bytes.length === 0) break;
      chunks.push(part.bytes);
      offset += part.bytes.length;
      if (part.eof) break;
    }
    writeFileSync(out, Buffer.concat(chunks));
    return out;
  }

  private resolve(principal: Principal, spaceId: string, path: string, mode: "read" | "write"): Target {
    if (this.deps.hostWork?.(spaceId) && (path === "~" || path.startsWith("~/")))
      path = homedir().replaceAll("\\", "/") + path.slice(1);
    // On a Windows host a job names files by their real paths, so the host's own form (C:\Users\sam, with
    // backslashes) is taken as the same path with forward slashes (C:/Users/sam).
    if (process.platform === "win32" && this.deps.hostWork?.(spaceId)) path = path.replaceAll("\\", "/");
    if (path.includes("\0") || path.includes("\\")) {
      throw new ApiError("invalid_input", "That path has characters a path can't have. Use forward slashes.");
    }
    // A drive letter starts an absolute path on a Windows host.
    const onDrive = process.platform === "win32" && /^[A-Za-z]:\//.test(path);
    if (!path.startsWith("/") && !onDrive) {
      throw new ApiError(
        "invalid_input",
        `${path} isn't absolute. Start it with /space, /work or /mnt/<name>.`,
      );
    }
    // Refuse `..` before normalising: collapsing it first could hide where the caller was heading.
    if (path.split("/").includes("..")) {
      throw new ApiError(
        "forbidden",
        `${path} goes up out of its folder. Paths must stay inside /space, /work or a granted /mnt share.`,
      );
    }
    let virtual = posix.normalize(path).replace(/(.)\/$/, "$1");
    // On Computer a job names files by their real host paths: its own work and space folders read as /work and /space.
    const hostWork = this.deps.hostWork?.(spaceId);
    if (hostWork) {
      // Windows paths are compared in their forward-slash form, the one a virtual path has.
      const fwd = (p: string) => (process.platform === "win32" ? p.replaceAll("\\", "/") : p);
      const under = (root: string) => virtual === root || virtual.startsWith(`${root}/`);
      const workRoot = fwd(hostWork);
      const folder = fwd(this.deps.folder(spaceId));
      if (under(workRoot)) virtual = `/work${virtual.slice(workRoot.length)}`;
      else if (under(folder)) virtual = `/space${virtual.slice(folder.length)}`;
    }
    const parts = virtual.split("/").filter(Boolean);
    const area = parts[0];

    if (principal.caller === "app" && !this.deps.appMayAccess?.(principal, spaceId, virtual, mode)) {
      throw new ApiError(
        "forbidden",
        `This app hasn't been granted ${mode} access to ${virtual}. Ask a space admin to grant it in the app's permissions.`,
      );
    }

    if (area === "work" && hostWork) {
      // Computer's work folder is made the first time anything asks for it: a job's start makes it too, but the
      // composer lists it before the first job.
      mkdirSync(hostWork, { recursive: true });
      const t: Target = {
        kind: "host",
        virtual,
        abs: join(hostWork, ...parts.slice(1)),
        root: hostWork,
        readOnly: false,
        space: false,
        rel: parts.slice(1).join("/"),
        area: "/work",
      };
      this.assertInside(t, t.abs, { principal, spaceId, mode });
      return t;
    }
    if (area === "work") return { kind: "guest", virtual, abs: virtual };
    if (area === "space") {
      const root = this.deps.folder(spaceId);
      const rel = parts.slice(1).join("/");
      if (parts[1] === ".system") {
        throw systemForbidden();
      }
      const t: Target = {
        kind: "host",
        virtual,
        abs: join(root, ...parts.slice(1)),
        root,
        readOnly: false,
        space: true,
        rel,
        area: "/space",
      };
      this.assertInside(t, t.abs, { principal, spaceId, mode });
      return t;
    }
    if (area === "mnt") {
      const mount = this.deps.mounts(spaceId).find((m) => m.mountName === parts[1]);
      if (!mount) {
        throw new ApiError(
          "not_found",
          `${parts[1] ? `/mnt/${parts[1]}` : "/mnt"} isn't a folder shared with this space. Ask a space admin to share it.`,
        );
      }
      const rel = parts.slice(2).join("/");
      const t: Target = {
        kind: "host",
        virtual,
        abs: join(mount.hostPath, ...parts.slice(2)),
        root: mount.hostPath,
        readOnly: mount.readOnly,
        space: false,
        rel,
        area: `/mnt/${mount.mountName}`,
      };
      this.assertInside(t, t.abs, { principal, spaceId, mode });
      return t;
    }
    // Computer: any other file on the computer may be read (shown, downloaded, opened), never TurnPanel's own data.
    const closed = this.deps.hostClosed?.(spaceId);
    if (closed && mode === "read" && principal.caller !== "app") {
      this.assertOpen(spaceId, virtual, existsSync(virtual) ? realpathSync(virtual) : virtual);
      if (this.isSystem(spaceId, virtual)) throw systemForbidden();
      return {
        kind: "host",
        virtual,
        abs: virtual,
        root: "/",
        readOnly: true,
        space: false,
        rel: virtual.slice(1),
        area: "/",
      };
    }
    // A regular VM has its own filesystem. The guest agent applies the member's Linux permissions there.
    if (!hostWork && !closed && area !== "mnt") return { kind: "guest", virtual, abs: virtual };
    throw new ApiError(
      "forbidden",
      `${virtual} is outside the folders you can reach: /space, /work and granted /mnt shares.`,
    );
  }

  /**
   * Symlinks must not lead out of the folder, and the protected-folder and app-grant checks that `resolve` makes on
   * the path asked for are made again on where it really leads: a link inside the folder could otherwise reach
   * /space/.system, or take an app from its granted folder into one it wasn't given.
   */
  private assertInside(t: Target, abs: string, access?: Access): void {
    if (t.kind !== "host") return;
    this.assertReal(t, canonical(abs), access);
  }

  /** The checks of `assertInside` on a path whose links are already resolved. */
  private assertReal(t: HostTarget, real: string, access?: Access): void {
    const root = realpathSync.native(t.root);
    // Computer's root is the whole host ("/" or a drive), which already ends in a separator.
    if (real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep)) {
      throw new ApiError(
        "forbidden",
        `${t.virtual} leads outside its folder through a link. Paths must stay inside the shared folder.`,
      );
    }
    if (!access) return;
    if (this.isSystem(access.spaceId, real)) throw systemForbidden();
    if (access.principal.caller !== "app") return;
    const rest = relative(root, real).split(sep).filter(Boolean);
    const target = rest.length ? `${t.area}/${rest.join("/")}` : t.area;
    if (
      target !== t.virtual &&
      !this.deps.appMayAccess?.(access.principal, access.spaceId, target, access.mode)
    ) {
      throw new ApiError(
        "forbidden",
        `${t.virtual} leads through a link to ${target}, which this app hasn't been granted ${access.mode} access to.`,
      );
    }
  }

  /**
   * The folder a host entry really lies in, checked and then held open from the target's root, with the entry's
   * name in it. Calls made through it reach the folder that was checked: a folder on the way swapped for a link
   * afterwards (by a job writing the same folder from its VM) is refused rather than followed (Linux; elsewhere
   * each step is checked by path again). `follow` resolves a link at the entry itself, as reading does; without it
   * the entry is the link, as deleting or replacing one needs. `create` makes missing folders on the way.
   */
  private hold(
    t: HostTarget,
    access: Access,
    options: { follow?: boolean; create?: boolean } = {},
  ): { dir: HeldDir; name: string } {
    const real = options.follow ? canonical(t.abs) : join(canonical(dirname(t.abs)), basename(t.abs));
    this.assertReal(t, real, access);
    if (real === realpathSync.native(t.root))
      throw new ApiError("invalid_input", `${t.virtual} is a folder.`);
    return { dir: this.holdReal(t, dirname(real), options.create), name: basename(real) };
  }

  private holdReal(t: HostTarget, real: string, create?: boolean): HeldDir {
    try {
      return holdDir(realpathSync.native(t.root), real, {
        create,
        created: t.space ? shareInSpace : undefined,
      });
    } catch (error) {
      if (!(error instanceof ChangedPath)) throw error;
      throw new ApiError(
        "forbidden",
        `${t.virtual} changed into a link while it was being reached. Paths must stay inside the shared folder.`,
      );
    }
  }

  /** Open an entry of a held folder for reading, refusing a link put in its place since the check. */
  private openHeld(t: HostTarget, dir: HeldDir, name: string): number {
    try {
      return openSync(dir.path(name), constants.O_RDONLY | NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new ApiError("not_found", `${t.virtual} doesn't exist.`);
      if (code === "ELOOP")
        throw new ApiError("forbidden", `${t.virtual} changed into a link while it was being reached.`);
      throw error;
    }
  }

  /** Whether a host path really lies in the space folder's protected .system folder, whatever links lead there. */
  private isSystem(spaceId: string, abs: string): boolean {
    const folder = this.deps.folder(spaceId);
    if (!existsSync(folder)) return false;
    const system = join(realpathSync.native(folder), ".system");
    const real = canonical(abs);
    const same = (a: string, b: string) => a === b || (caseless && a.toLowerCase() === b.toLowerCase());
    return same(real, system) || same(real.slice(0, system.length + 1), system + sep);
  }

  /**
   * A file opened for reading is checked again where it really is, from its descriptor where the system tells
   * (Linux), so a link swapped in between the check and the open can't hand over a protected file. Where the
   * system can tell but doesn't, the read is refused rather than trusted.
   */
  private assertOpened(principal: Principal, spaceId: string, t: Target, fd: number): void {
    if (t.kind !== "host" || process.platform !== "linux") return;
    let opened: string;
    try {
      opened = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      if (!anchored) return;
      throw new ApiError("forbidden", `${t.virtual} couldn't be checked where it was opened.`);
    }
    if (t.area === "/") {
      this.assertOpen(spaceId, t.virtual, opened);
      if (this.isSystem(spaceId, opened)) throw systemForbidden();
      return;
    }
    this.assertInside(t, opened, { principal, spaceId, mode: "read" });
  }

  /** Refuses a real host path inside the folder Computer keeps closed (TurnPanel's own data). */
  private assertOpen(spaceId: string, virtual: string, real: string): void {
    const closed = this.deps.hostClosed?.(spaceId);
    if (!closed) return;
    const shut = existsSync(closed) ? realpathSync(closed) : closed;
    if (real === shut || real.startsWith(shut + sep)) {
      throw new ApiError(
        "forbidden",
        `${virtual} is inside TurnPanel's own data, which isn't readable here.`,
      );
    }
  }

  /** Runs a call in the VM as the caller's Linux user, made first when it doesn't exist yet. */
  private asUser<T>(
    principal: Principal,
    spaceId: string,
    fn: (fs: GuestAgentClient["fs"], user: string) => Promise<T>,
  ): Promise<T> {
    const agent = this.guestOf(spaceId);
    const user = this.deps.linuxUser(principal, spaceId);
    const call = () => fn(agent.fs, user);
    return this.deps.users ? this.deps.users.as(spaceId, agent, user, call) : call();
  }

  private guestOf(spaceId: string): GuestAgentClient {
    const g = this.deps.guest(spaceId);
    if (!g) {
      throw new ApiError(
        "space_offline",
        "/work lives in the space's VM and it isn't running. Start the space and try again.",
      );
    }
    return g;
  }
}

interface Access {
  principal: Principal;
  spaceId: string;
  mode: "read" | "write";
}

/** macOS and Windows file systems usually ignore case, so `.SYSTEM` there is the same folder as `.system`. */
const caseless = process.platform === "darwin" || process.platform === "win32";

function systemForbidden(): ApiError {
  return new ApiError(
    "forbidden",
    "/space/.system is TurnPanel's own and isn't readable by jobs, people or apps.",
  );
}

/** The real path of `abs`: its deepest existing folder with links resolved, plus the parts not created yet. */
function canonical(abs: string): string {
  let probe = abs;
  const rest: string[] = [];
  while (!existsSync(probe)) {
    const up = dirname(probe);
    if (up === probe) break;
    rest.unshift(basename(probe));
    probe = up;
  }
  return join(realpathSync.native(probe), ...rest);
}

/** Whether `path` is a link, even one that leads nowhere (which `existsSync` reports as missing). */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Memory, skills and instruction files get the secret check (secrets.md §3). */
function isGuardedPath(rel: string): boolean {
  return rel.startsWith("memory/") || rel.startsWith("skills/") || INSTRUCTION_FILES.has(rel);
}

/**
 * Bytes as text, or undefined for binary. A part that stops before the end of the file may cut a character in two,
 * so up to three trailing bytes of an unfinished character are dropped rather than calling the whole part binary.
 */
function decodeText(bytes: Uint8Array, cut = false): string | undefined {
  if (Buffer.from(bytes).includes(0)) return undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let drop = 0; drop <= (cut ? Math.min(3, bytes.length - 1) : 0); drop++) {
    try {
      return decoder.decode(bytes.subarray(0, bytes.length - drop));
    } catch {
      // Try again without the last byte of a character the cut split.
    }
  }
  return undefined;
}
