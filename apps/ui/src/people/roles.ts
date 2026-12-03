import { SPACE_ROLES, WORKSPACE_ROLES } from "@turnpanel/api";

export const ROLE_WORDS: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  auditor: "Auditor",
  member: "Member",
};

/** The roles an admin can give; the owner's role only moves by transferring ownership. */
export const ROLE_OPTIONS = WORKSPACE_ROLES.filter((r) => r !== "owner").map((r) => ({
  value: r as "admin" | "auditor" | "member",
  label: ROLE_WORDS[r] ?? r,
}));

export const SPACE_ROLE_OPTIONS = SPACE_ROLES.map((r) => ({
  value: r,
  label: r.charAt(0).toUpperCase() + r.slice(1),
}));

export const roleWord = (role: string): string => ROLE_WORDS[role] ?? role;
