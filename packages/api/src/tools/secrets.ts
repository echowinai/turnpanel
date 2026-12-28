import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** How a secret reaches a process (vm-networking.md §4). */
export const secretBinding = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("proxy"),
    hosts: z.array(z.string().min(1)).min(1),
    /** Header delivery: `Authorization: Bearer {value}`. */
    header: z.object({ name: z.string().min(1), template: z.string().includes("{value}") }).optional(),
    /** Placeholder delivery: the process sees a placeholder in this variable. */
    placeholderEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]*$/)
      .optional(),
  }),
  z.object({ mode: z.literal("env"), env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }),
  z.object({ mode: z.literal("file"), path: z.string().startsWith("/") }),
  z.object({ mode: z.literal("broker") }),
]);
export type SecretBinding = z.infer<typeof secretBinding>;

/**
 * Who a secret belongs to (secrets.md §1): the space, the person in this space, or the person in every space
 * (`person_workspace`, kept in the directory).
 */
export const secretOwner = z.enum(["space", "person", "person_workspace"]);
/** Plain variables have no workspace-wide personal level. */
export const envOwner = z.enum(["space", "person"]);

/** Everything about a secret except its value, which is never returned (secrets.md §3). */
export const secretInfo = z.object({
  id: z.string(),
  name: z.string(),
  owner: secretOwner,
  personId: z.string().nullable(),
  binding: secretBinding,
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});

const secretName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/, "Use letters, digits, _, . and -, starting with a letter or _.");

export const secretsList = defineTool({
  name: "secrets.list",
  description:
    "List the space's secrets and your personal ones in it (including yours for every space): names, delivery and last use. Values are never shown.",
  input: z.object({}),
  output: z.object({ items: z.array(secretInfo) }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
});

export const secretsSet = defineTool({
  name: "secrets.set",
  description:
    "Create or replace a secret. Space secrets need a space admin; personal secrets are yours alone, in this space (owner person) or in every space (owner person_workspace). The value can't be read back.",
  input: z.object({
    name: secretName,
    owner: secretOwner,
    value: z
      .string()
      .min(1)
      .max(64 * 1024),
    binding: secretBinding,
  }),
  output: secretInfo,
  access: "space_admin",
  director: "never",
  accessFor: (input) => (input.owner === "space" ? "space_admin" : "self"),
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["name", "owner"],
});

export const secretsCopy = defineTool({
  name: "secrets.copy",
  description:
    "Copy space secrets to other spaces you administer, with the same name and delivery. The values are copied on the server and never shown. A secret whose name the other space already uses is skipped unless replace is set. Personal secrets aren't copied.",
  input: z.object({
    secretIds: z.array(z.string().min(1)).min(1).max(100),
    toSpaces: z.array(z.string().min(1)).min(1).max(50),
    replace: z.boolean().default(false),
  }),
  output: z.object({
    results: z.array(
      z.object({
        secretId: z.string(),
        spaceId: z.string(),
        name: z.string(),
        status: z.enum(["copied", "replaced", "skipped"]),
        note: z.string().nullable(),
      }),
    ),
  }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["secretIds", "toSpaces", "replace"],
});

export const secretsDelete = defineTool({
  name: "secrets.delete",
  description:
    "Delete a secret. Space admins can delete members' personal secrets in the space, and organization admins anyone's for every space, but never see or use them.",
  input: z.object({
    secretId: z.string(),
    owner: secretOwner,
    /** For another member's personal secret (space admins, or workspace admins for every space); omit for your own. */
    personId: z.string().optional(),
  }),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "confirm",
  // The broker decides from what the caller says it is deleting; the handler refuses a mismatch with not_found.
  accessFor: (input) =>
    input.owner !== "space" && !input.personId
      ? "self"
      : input.owner === "person_workspace"
        ? "workspace_admin"
        : "space_admin",
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["secretId", "owner", "personId"],
});
