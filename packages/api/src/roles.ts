import { z } from "zod";

export const WORKSPACE_ROLES = ["owner", "admin", "auditor", "member"] as const;
export const workspaceRole = z.enum(WORKSPACE_ROLES);
export type WorkspaceRole = z.infer<typeof workspaceRole>;

export const SPACE_ROLES = ["viewer", "member", "admin"] as const;
export const spaceRole = z.enum(SPACE_ROLES);
export type SpaceRole = z.infer<typeof spaceRole>;

export const KEY_SCOPES = ["read", "act", "manage"] as const;
export const keyScope = z.enum(KEY_SCOPES);
export type KeyScope = z.infer<typeof keyScope>;

export function isWorkspaceAdmin(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

/** The shortest password a person may set (identity.md §3). The server enforces it; forms show it. */
export const MIN_PASSWORD_LENGTH = 12;
