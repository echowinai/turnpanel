import { randomBytes } from "node:crypto";
import { copyFile, open, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { ApiError, fileTools } from "@turnpanel/api";
import type { AsGuestUser } from "../runtime/guest-users.js";
import type { GuestAgentClient } from "../runtime/types.js";
import type { BrowserFiles } from "./service.js";

const posixDir = (p: string) => p.replace(/\/[^/]*$/, "") || "/";

/**
 * Uploads and saved downloads inside a space VM. Every check runs as the person's own Linux user
 * (guest-agent.md section 4), so Linux permissions decide what a job may read or write.
 */
export class GuestBrowserFiles implements BrowserFiles {
  constructor(
    private readonly agent: () => GuestAgentClient,
    /** The Linux user of a person in this space; undefined for someone who has none yet. */
    private readonly userFor: (personId: string | undefined) => string | undefined,
    /** Runs a call as a Linux user once it exists in the VM (`GuestUsers`, shared with jobs and files). */
    private readonly as: AsGuestUser,
  ) {}

  private user(personId: string | undefined): string {
    const user = this.userFor(personId);
    if (!user)
      throw new ApiError(
        "forbidden",
        "This action needs a person's account in the space, and there is none for this caller.",
      );
    return user;
  }

  async validateUpload(personId: string | undefined, path: string): Promise<void> {
    const agent = this.agent();
    const user = this.user(personId);
    const entry = await this.as(agent, user, () => agent.fs.stat(user, path));
    if (entry.size > fileTools.FILE_UPLOAD_MAX_BYTES)
      throw new ApiError("quota_exceeded", fileTools.FILE_UPLOAD_LIMIT_MESSAGE);
  }

  async canRead(personId: string | undefined, path: string): Promise<boolean> {
    const user = this.user(personId);
    try {
      const agent = this.agent();
      await this.as(agent, user, () => agent.fs.read(user, path, { length: 1 }));
      return true;
    } catch {
      return false;
    }
  }

  async canWrite(personId: string | undefined, path: string): Promise<boolean> {
    const user = this.user(personId);
    // Linux decides: try to create a file beside the target, and remove it again.
    const probe = `${posixDir(path)}/.tp-write-check-${randomBytes(4).toString("hex")}`;
    try {
      const agent = this.agent();
      await this.as(agent, user, () => agent.fs.write(user, probe, new Uint8Array(), { makeDirs: true }));
      await agent.fs.delete(user, probe);
      return true;
    } catch {
      return false;
    }
  }

  async copy(personId: string | undefined, from: string, to: string): Promise<void> {
    const user = this.user(personId);
    const agent = this.agent();
    const proc = await this.as(agent, user, () =>
      agent.startProcess({
        user,
        argv: ["cp", "--", from, to],
        cwd: "/work",
        label: "browser.download.save",
      }),
    );
    for await (const _ of proc.output) {
      // Drained so the process can finish.
    }
    const exit = await proc.exited;
    if (exit?.code !== 0)
      throw new ApiError(
        "unavailable",
        `Could not copy the download to ${to}. Check the folder exists and you can write to it.`,
      );
  }
}

/** The Super Space's files: the server's own filesystem, limited to the folders it was given. */
export class HostBrowserFiles implements BrowserFiles {
  constructor(private readonly roots: string[]) {}

  private inside(path: string): string {
    const abs = resolve(path);
    for (const root of this.roots) {
      const rel = relative(resolve(root), abs);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return abs;
    }
    throw new ApiError(
      "forbidden",
      `${path} is outside the folders the Computer space may use (${this.roots.join(", ")}).`,
    );
  }

  async validateUpload(_personId: string | undefined, path: string): Promise<void> {
    const entry = await stat(this.inside(path));
    if (entry.size > fileTools.FILE_UPLOAD_MAX_BYTES)
      throw new ApiError("quota_exceeded", fileTools.FILE_UPLOAD_LIMIT_MESSAGE);
  }

  async canRead(_personId: string | undefined, path: string): Promise<boolean> {
    try {
      const f = await open(this.inside(path), "r");
      await f.close();
      return true;
    } catch {
      return false;
    }
  }

  async canWrite(_personId: string | undefined, path: string): Promise<boolean> {
    try {
      const dir = dirname(this.inside(path));
      const probe = resolve(dir, `.tp-write-check-${randomBytes(4).toString("hex")}`);
      const f = await open(probe, "w");
      await f.close();
      await rm(probe);
      return true;
    } catch {
      return false;
    }
  }

  async copy(_personId: string | undefined, from: string, to: string): Promise<void> {
    await copyFile(this.inside(from), this.inside(to));
  }
}
