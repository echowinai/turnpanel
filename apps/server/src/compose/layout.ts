import { join } from "node:path";

/** Where each space's files are on the host, and where its people's homes are from the harness's side (architecture.md §3). */
export interface Layout {
  /** The folder holding the space's database and `folder/`. */
  dir(spaceId: string): string;
  /** The host folder behind `/space`. */
  folder(spaceId: string): string;
  /** The space's `space.env.toml`, which lives in its folder (base-image.md §3). */
  envFilePath(spaceId: string): string;
  /** A path as the harness sees it: in a VM as given, on the host (Computer, a local space) `/work` and `/space` are folders on the host. */
  workdir(spaceId: string, path: string): string;
  /** A person's home: in a VM `/home/<user>`, on the host a folder of the space's. */
  home(spaceId: string, linuxUser: string): string;
}

export function createLayout(o: {
  dataDir: string;
  nodeId: string;
  /** Computer: one per node, its folders under `<data>/super/<node>`. */
  isSuper(spaceId: string): boolean;
  /** No VM: Computer and local spaces, whose /work, /space and homes are folders on the host. */
  onHost(spaceId: string): boolean;
}): Layout {
  // A local space keeps its own folders under `<data>/spaces/<id>`, like a regular space; only Computer shares the node's.
  const dir = (spaceId: string) =>
    o.isSuper(spaceId) ? join(o.dataDir, "super", o.nodeId) : join(o.dataDir, "spaces", spaceId);
  return {
    dir,
    folder: (spaceId) => join(dir(spaceId), "folder"),
    envFilePath: (spaceId) => join(dir(spaceId), "folder", "space.env.toml"),
    workdir: (spaceId, path) => {
      if (!o.onHost(spaceId)) return path;
      const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
      if (under("/work")) return join(dir(spaceId), "work", path.slice("/work".length));
      if (under("/space")) return join(dir(spaceId), "folder", path.slice("/space".length));
      return path;
    },
    home: (spaceId, user) => (o.onHost(spaceId) ? join(dir(spaceId), "home", user) : `/home/${user}`),
  };
}
