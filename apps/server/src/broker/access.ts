import type { SpaceKind, SpaceRole, WorkspaceRole } from "@turnpanel/api";

/** What the broker needs to know about people and spaces. The cluster directory provides it. */
export interface AccessFacts {
  /** Undefined for removed or unknown people. */
  workspaceRole(personId: string): WorkspaceRole | undefined;
  /** The person's own membership role, before workspace-admin rules are applied. */
  membershipRole(personId: string, spaceId: string): SpaceRole | undefined;
  migrationStarter?(spaceId: string): string | undefined;
  spaceKind(spaceId: string): SpaceKind | undefined;
  airGapped(): boolean;
  /** False when the deployment closes the host (`host_access`): Computer and local spaces are then nobody's. Absent is open. */
  hostAccess?(): boolean;
  /** A `director` space's person (director.md §2): the only one who reaches it. Absent or null: nobody. */
  spaceOwner?(spaceId: string): string | null | undefined;
}
