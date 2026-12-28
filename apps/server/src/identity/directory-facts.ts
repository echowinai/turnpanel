import type { SpaceKind, SpaceRole, WorkspaceRole } from "@turnpanel/api";
import type { AccessFacts } from "../broker/access.js";
import type { Database } from "../storage/database.js";

/** What the broker knows about people and spaces, read from the cluster directory. */
export class DirectoryFacts implements AccessFacts {
  constructor(
    private readonly db: Database,
    private readonly airGap: () => boolean,
    private readonly host: () => boolean = () => true,
  ) {}

  workspaceRole(personId: string): WorkspaceRole | undefined {
    return this.db.get<{ role: WorkspaceRole }>(
      "select role from people where user_id = ? and removed_at is null",
      [personId],
    )?.role;
  }

  membershipRole(personId: string, spaceId: string): SpaceRole | undefined {
    return this.db.get<{ role: SpaceRole }>(
      "select role from space_members where space_id = ? and user_id = ?",
      [spaceId, personId],
    )?.role;
  }

  /**
   * The kind is returned for archived spaces too: admins must still reach one to restore it. Hiding
   * archived spaces from lists and from ordinary use is for the handlers.
   */
  spaceKind(spaceId: string): SpaceKind | undefined {
    return this.db.get<{ kind: SpaceKind }>("select kind from spaces where id = ?", [spaceId])?.kind;
  }

  migrationStarter(spaceId: string): string | undefined {
    return this.db.get<{ started_by: string }>(
      "select started_by from space_migrations where to_space = ? and state not in ('done','cancelled')",
      [spaceId],
    )?.started_by;
  }
  spaceOwner(spaceId: string): string | null | undefined {
    return this.db.get<{ owner_person_id: string | null }>(
      "select owner_person_id from spaces where id = ? and kind = 'director'",
      [spaceId],
    )?.owner_person_id;
  }

  airGapped(): boolean {
    return this.airGap();
  }

  hostAccess(): boolean {
    return this.host();
  }
}
