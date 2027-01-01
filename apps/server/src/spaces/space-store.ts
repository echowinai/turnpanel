import { totalmem } from "node:os";
import {
  ApiError,
  type NetworkPolicy,
  networkPolicy,
  newId,
  type SpaceKind,
  type SpaceResources,
  type SpaceRole,
  type SpaceSandbox,
  spaceResources,
} from "@turnpanel/api";
import { type Database, readJson, writeJson } from "../storage/database.js";

export interface SpaceRecord {
  id: string;
  name: string;
  icon: string | null;
  kind: SpaceKind;
  /** What runs it, when it is a regular space (space-runtime.md §9). */
  sandbox: SpaceSandbox;
  homeNodeId: string;
  resources: SpaceResources;
  networkPolicy: NetworkPolicy;
  imageVersion: string | null;
  createdAt: string;
  createdBy: string | null;
  archivedAt: string | null;
  /** A `director` space's person (director.md §2); null for every other kind. */
  ownerPersonId: string | null;
  /** `director` when the person's Director made this space (director.md §7). */
  createdVia: "director" | null;
}

interface SpaceRow {
  id: string;
  name: string;
  icon: string | null;
  kind: SpaceKind;
  sandbox: SpaceSandbox;
  home_node_id: string;
  resources: string;
  network_policy: string;
  image_version: string | null;
  created_at: string;
  created_by: string | null;
  archived_at: string | null;
  owner_person_id: string | null;
  created_via: "director" | null;
}

/**
 * Defaults sized from the node (space-runtime.md §4). A container's are larger, since they are only a ceiling (and
 * a new container is made uncapped, so they are what it gets if its CPU and memory are capped later).
 */
export function defaultResources(
  hostMemoryBytes = totalmem(),
  sandbox: "vm" | "container" = "vm",
): SpaceResources {
  const big = hostMemoryBytes >= 32 * 1024 ** 3;
  if (sandbox === "container") return { vcpus: big ? 4 : 2, memoryMiB: big ? 8192 : 4096, diskGiB: 20 };
  return { vcpus: big ? 2 : 1, memoryMiB: big ? 2048 : 1024, diskGiB: 20 };
}

/** The spaces and memberships in the cluster directory. */
export class SpaceStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get(id: string): SpaceRecord | undefined {
    const row = this.db.get<SpaceRow>("select * from spaces where id = ?", [id]);
    return row ? toRecord(row) : undefined;
  }

  require(id: string): SpaceRecord {
    const s = this.get(id);
    if (!s) throw new ApiError("not_found", "That space doesn't exist, or you aren't a member of it.");
    return s;
  }

  all(opts: { includeArchived: boolean }): SpaceRecord[] {
    return this.db
      .all<SpaceRow>(
        `select * from spaces ${opts.includeArchived ? "" : "where archived_at is null"} order by created_at`,
      )
      .map(toRecord);
  }

  create(input: {
    onSpaceCreated?: (id: string) => void;
    name: string;
    icon?: string;
    homeNodeId: string;
    createdBy: string;
    resources: SpaceResources;
    networkPolicy: NetworkPolicy;
    /** `local` runs on the host with folders of its own; Computer (`super`) is made only by the node's bootstrap. */
    kind?: "regular" | "local" | "director";
    /** A regular space's sandbox; `vm` when not given. */
    sandbox?: SpaceSandbox;
    /** A `director` space's person (director.md §2). It has no members: its person reaches it as its owner. */
    ownerPersonId?: string;
    /** `director` when the person's Director made it. */
    createdVia?: "director";
  }): SpaceRecord {
    const id = newId("space");
    const now = this.clock().toISOString();
    this.db.transaction(() => {
      this.db.run(
        `insert into spaces (id, name, icon, kind, sandbox, home_node_id, resources, network_policy, created_at, created_by, owner_person_id, created_via)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.name,
          input.icon ?? null,
          input.kind ?? "regular",
          input.sandbox ?? "vm",
          input.homeNodeId,
          writeJson(spaceResources, input.resources, "resources"),
          writeJson(networkPolicy, input.networkPolicy, "network_policy"),
          now,
          input.createdBy,
          input.kind === "director" ? (input.ownerPersonId ?? input.createdBy) : null,
          input.createdVia ?? null,
        ],
      );
      input.onSpaceCreated?.(id);
      if (input.kind === "director") return;
      this.db.run(
        "insert into space_members (space_id, user_id, role, added_by, added_at) values (?, ?, 'admin', ?, ?)",
        [id, input.createdBy, input.createdBy, now],
      );
    });
    return this.require(id);
  }

  update(
    id: string,
    patch: { name?: string; icon?: string | null; networkPolicy?: NetworkPolicy; resources?: SpaceResources },
  ): SpaceRecord {
    const current = this.require(id);
    this.db.run("update spaces set name = ?, icon = ?, network_policy = ?, resources = ? where id = ?", [
      patch.name ?? current.name,
      patch.icon === undefined ? current.icon : patch.icon,
      writeJson(networkPolicy, patch.networkPolicy ?? current.networkPolicy, "network_policy"),
      writeJson(spaceResources, patch.resources ?? current.resources, "resources"),
      id,
    ]);
    return this.require(id);
  }

  setArchived(id: string, archived: boolean): SpaceRecord {
    this.db.run("update spaces set archived_at = ? where id = ?", [
      archived ? this.clock().toISOString() : null,
      id,
    ]);
    return this.require(id);
  }

  /** The base image version the space runs (base-image.md section 5). */
  setImageVersion(id: string, version: string | null): SpaceRecord {
    this.db.run("update spaces set image_version = ? where id = ?", [version, id]);
    return this.require(id);
  }

  /** Removes the space from the directory; memberships and per-space rows go with it. */
  remove(id: string): void {
    this.db.run("delete from spaces where id = ?", [id]);
  }

  members(spaceId: string): { personId: string; role: SpaceRole; addedAt: string }[] {
    return this.db
      .all<{ user_id: string; role: SpaceRole; added_at: string }>(
        "select user_id, role, added_at from space_members where space_id = ? order by added_at",
        [spaceId],
      )
      .map((r) => ({ personId: r.user_id, role: r.role, addedAt: r.added_at }));
  }

  setMember(spaceId: string, personId: string, role: SpaceRole | null, by: string): void {
    if (role === null) {
      const admins = this.members(spaceId).filter((m) => m.role === "admin" && m.personId !== personId);
      const removingAdmin = this.members(spaceId).some((m) => m.personId === personId && m.role === "admin");
      if (removingAdmin && admins.length === 0) {
        throw new ApiError("conflict", "A space needs at least one admin. Make someone else an admin first.");
      }
      this.db.run("delete from space_members where space_id = ? and user_id = ?", [spaceId, personId]);
      return;
    }
    const exists = this.db.get("select 1 from people where user_id = ? and removed_at is null", [personId]);
    if (!exists) throw new ApiError("not_found", "That person isn't in the organization.");
    this.db.run(
      `insert into space_members (space_id, user_id, role, added_by, added_at) values (?, ?, ?, ?, ?)
       on conflict (space_id, user_id) do update set role = excluded.role`,
      [spaceId, personId, role, by, this.clock().toISOString()],
    );
  }

  /** Space ids a person reaches through membership (workspace admins reach every space). */
  memberSpaceIds(personId: string): Set<string> {
    return new Set(
      this.db
        .all<{ space_id: string }>("select space_id from space_members where user_id = ?", [personId])
        .map((r) => r.space_id),
    );
  }
}

function toRecord(r: SpaceRow): SpaceRecord {
  return {
    id: r.id,
    name: r.name,
    icon: r.icon,
    kind: r.kind,
    sandbox: r.sandbox,
    homeNodeId: r.home_node_id,
    resources: readJson(spaceResources, r.resources, "resources"),
    networkPolicy: readJson(networkPolicy, r.network_policy, "network_policy"),
    imageVersion: r.image_version,
    createdAt: r.created_at,
    createdBy: r.created_by,
    archivedAt: r.archived_at,
    ownerPersonId: r.owner_person_id ?? null,
    createdVia: r.created_via ?? null,
  };
}
