import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";
import { envOwner } from "./secrets.js";

/** An Alpine package name, optionally pinned (`ffmpeg`, `postgresql16-client`, `nodejs~22`). */
const packageName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9+_.-]*(~[a-z0-9.+_-]+)?$/, "Use an Alpine package name such as ffmpeg.");

const packagesInput = z.object({ packages: z.array(packageName).min(1).max(50) });

/** What the space's environment file adds to the base image (base-image.md §4). */
export const spaceEnvInfo = z.object({
  packages: z.array(z.string()),
  /** True when the file holds changes the VM hasn't applied yet. */
  pending: z.boolean(),
});

export const spaceEnvGet = defineTool({
  name: "space.env.get",
  description: "Read the system packages this space adds to the base image (its environment file).",
  input: z.object({}),
  output: spaceEnvInfo,
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const spaceEnvAdd = defineTool({
  name: "space.env.add",
  description:
    "Add system packages (Alpine apk names) to the space's environment file. They are installed the next time the space applies its environment.",
  input: packagesInput,
  output: spaceEnvInfo,
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["packages"],
});

export const spaceEnvRemove = defineTool({
  name: "space.env.remove",
  description: "Remove system packages from the space's environment file.",
  input: packagesInput,
  output: spaceEnvInfo,
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["packages"],
});

const varName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "Use letters, digits and _, starting with a letter or _.");

/** A plain variable. Unlike a secret its value is shown, so never put a key or password in one. */
export const envVarInfo = z.object({
  name: z.string(),
  value: z.string(),
  owner: envOwner,
  personId: z.string().nullable(),
});

export const envList = defineTool({
  name: "env.list",
  description:
    "List the space's plain environment variables and your personal ones in it. Use secrets for anything sensitive.",
  input: z.object({}),
  output: z.object({ items: z.array(envVarInfo) }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
});

export const envSet = defineTool({
  name: "env.set",
  description:
    "Create or replace a plain environment variable for the space (space admins) or for yourself in it. Values are visible, so use secrets.set for keys and passwords.",
  input: z.object({
    name: varName,
    owner: envOwner,
    value: z.string().max(8 * 1024),
  }),
  output: envVarInfo,
  access: "space_admin",
  director: "allow",
  accessFor: (input) => (input.owner === "person" ? "self" : "space_admin"),
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["name", "owner"],
});

export const envDelete = defineTool({
  name: "env.delete",
  description: "Delete a plain environment variable. Space admins can delete members' personal ones.",
  input: z.object({
    name: varName,
    owner: envOwner,
    /** For another member's personal variable (space admins only); omit for your own. */
    personId: z.string().optional(),
  }),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "confirm",
  accessFor: (input) => (input.owner === "person" && !input.personId ? "self" : "space_admin"),
  exposure: exposedTo("session", "key"),
  scope: "space",
  auditInput: ["name", "owner", "personId"],
});
