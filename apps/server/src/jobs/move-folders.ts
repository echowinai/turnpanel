import { existsSync, lstatSync, renameSync, rmSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { ApiError, newId } from "@turnpanel/api";
import type { GuestAgentClient } from "../runtime/types.js";
import { measureHost, packHost, unpackHost } from "../spaces/migration/folders.js";

const rules = { exclude: [], leaveOutRebuildable: true };

/** Folder copying uses the existing space transfer tar stream, on both host and guest. */
export class JobMoveFolders {
  constructor(
    private readonly d: {
      hostPath(space: string, path: string): string | undefined;
      agent(space: string): GuestAgentClient | undefined;
    },
  ) {}

  async measure(space: string, path: string): Promise<number | undefined> {
    const host = this.d.hostPath(space, path);
    if (host)
      return existsSync(host) && lstatSync(host).isDirectory() && !lstatSync(host).isSymbolicLink()
        ? measureHost(host, rules).bytes
        : undefined;
    const agent = this.d.agent(space);
    if (!agent) return undefined;
    if (!(await agent.rootFs.exists(path))) return undefined;
    const entry = await agent.fs.stat("root", path);
    if (!entry.isDir || entry.isSymlink) return undefined;
    return (await agent.pack.measure({ root: path, ...rules })).bytes;
  }

  async copy(from: string, to: string, path: string): Promise<() => Promise<void>> {
    if (!path.startsWith("/work/") || posix.normalize(path) !== path)
      throw new ApiError("invalid_input", "Choose a folder below /work.");
    const hostFrom = this.d.hostPath(from, path);
    const hostTo = this.d.hostPath(to, path);
    const source = this.d.agent(from);
    const target = this.d.agent(to);
    if ((!hostFrom && !source) || (!hostTo && !target))
      throw new ApiError("conflict", "Start both spaces before copying workspace folders.");
    const staging = posix.join(posix.dirname(path), `.incoming-${newId("job")}`);
    const hostStaging = hostTo ? join(dirname(hostTo), posix.basename(staging)) : undefined;
    const remove = async (stage = false) => {
      const host = stage ? hostStaging : hostTo;
      if (host) rmSync(host, { recursive: true, force: true });
      else await target?.rootFs.remove(stage ? staging : path);
    };
    if (hostTo ? existsSync(hostTo) : await target?.rootFs.exists(path))
      throw new ApiError("conflict", `${path} already exists in the target. No files were overwritten.`);
    try {
      const pieces = hostFrom
        ? packHost(hostFrom, rules, () => "")
        : source!.pack.read({ root: path, ...rules });
      if (hostStaging) await unpackHost(hostStaging, pieces);
      else await target!.pack.write(staging, pieces);
      // rootFs.move refuses replacement in the guest; check again before the host rename as well.
      if (hostTo && hostStaging) {
        if (existsSync(hostTo))
          throw new ApiError("conflict", `${path} appeared in the target while copying.`);
        renameSync(hostStaging, hostTo);
      } else await target!.rootFs.move(staging, path);
      return () => remove();
    } catch (error) {
      await remove(true);
      throw error;
    }
  }
}
