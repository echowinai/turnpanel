import type { AuditRecordInput, Principal, SpaceKind, SpaceRole, WorkspaceRole } from "@turnpanel/api";
import type { AccessFacts } from "../broker/access.js";
import type { Database } from "../storage/database.js";

/** Rows a person needs in a cluster directory before anything of theirs can be stored there. The first is the owner. */
export function seedPeople(cluster: Database, ids: string[]): void {
  const now = "2026-10-25T12:00:00Z";
  ids.forEach((id, i) => {
    cluster.run(
      'insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, ?, ?)',
      [id, id, `${id.replace(/^usr_/, "")}@example.org`, now, now],
    );
    cluster.run("insert into people (user_id, role, short_id, created_at) values (?, ?, ?, ?)", [
      id,
      i === 0 ? "owner" : "member",
      id.replace(/^usr_/, ""),
      now,
    ]);
  });
}

/** An in-memory directory for broker tests. People and spaces are fictional. */
export class FakeFacts implements AccessFacts {
  roles = new Map<string, WorkspaceRole>();
  members = new Map<string, SpaceRole>();
  spaces = new Map<string, SpaceKind>();
  airGap = false;
  host = true;
  owners = new Map<string, string>();

  person(id: string, role: WorkspaceRole): this {
    this.roles.set(id, role);
    return this;
  }
  space(id: string, kind: SpaceKind = "regular"): this {
    this.spaces.set(id, kind);
    return this;
  }
  /** A Director space and its person (director.md §2). */
  director(spaceId: string, personId: string): this {
    this.spaces.set(spaceId, "director");
    this.owners.set(spaceId, personId);
    return this;
  }
  member(personId: string, spaceId: string, role: SpaceRole): this {
    this.members.set(`${personId}/${spaceId}`, role);
    return this;
  }

  workspaceRole(personId: string) {
    return this.roles.get(personId);
  }
  membershipRole(personId: string, spaceId: string) {
    return this.members.get(`${personId}/${spaceId}`);
  }
  spaceKind(spaceId: string) {
    return this.spaces.get(spaceId);
  }
  airGapped() {
    return this.airGap;
  }
  hostAccess() {
    return this.host;
  }
  spaceOwner(spaceId: string) {
    return this.owners.get(spaceId);
  }
}

export class MemoryAudit {
  events: AuditRecordInput[] = [];
  record(input: AuditRecordInput) {
    this.events.push(input);
  }
  actions(): string[] {
    return this.events.map((e) => e.action);
  }
}

export function session(personId: string): Principal {
  return { caller: "session", personId, spaces: "all", origin: "local" };
}

export function apiKey(personId: string, scope: "read" | "act" | "manage", spaces: string[]): Principal {
  return { caller: "key", personId, scope, spaces, keyId: "key_test", origin: "outside" };
}

/** A person's Director (director.md §3), working from its Director space and job. */
export function directorOf(personId: string, directorSpaceId: string, jobId = "job_director"): Principal {
  return { caller: "director", personId, spaces: "all", jobId, directorSpaceId, origin: "internal" };
}

export function jobToken(personId: string, spaceId: string, jobId = "job_test"): Principal {
  return { caller: "job", personId, spaces: [spaceId], jobId, origin: "internal" };
}
