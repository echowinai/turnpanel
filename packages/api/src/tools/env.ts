import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";
import { envOwner } from "./secrets.js";

/** An Alpine package name, optionally pinned (`ffmpeg`, `postgresql16-client`, `nodejs~22`). */
export const packageName = z
  .string()
  .max(128)
  .regex(/^[a-z0-9][a-z0-9+_.-]*([~=][a-z0-9.+_-]+)?$/, "Use an Alpine package name such as ffmpeg.");

/** Shortcuts expand into ordinary explicit requests. No second install database. */
export const packageSets = {
  browser: ["chromium", "nss-tools"],
  desktop: [
    "sway",
    "swaybg",
    "waybar",
    "foot",
    "wofi",
    "thunar",
    "adwaita-icon-theme",
    "grim",
    "wf-recorder",
    "dbus",
    "wtype",
    "wl-clipboard",
    "at-spi2-core",
    "py3-gobject3",
    "gdk-pixbuf",
    "font-dejavu",
    "font-liberation",
  ],
} as const;
const packagesInput = z
  .object({
    packages: z.array(packageName).max(50).optional(),
    sets: z
      .array(z.enum(["browser", "desktop"]))
      .max(2)
      .optional(),
  })
  .refine((v) => Boolean(v.packages?.length || v.sets?.length), "Choose at least one package or set.");

/** What the space's environment file adds to the base image (base-image.md §4). */
export const spaceEnvInfo = z.object({
  packages: z.array(z.string()),
  /** True when the file holds changes the VM hasn't applied yet. */
  pending: z.boolean(),
  /** Only present when the guest confirmed the current installed inventory. */
  installed: z.record(z.string(), z.string()).optional(),
  applied: z.array(z.string()).optional(),
  error: z.string().optional(),
});

export const spaceEnvSearch = defineTool({
  name: "space.env.search",
  description:
    "Search Alpine package names in a running container. Offline spaces search cached indexes only.",
  input: z.object({ query: z.string().regex(/^[a-z0-9][a-z0-9+_.-]{0,79}$/) }),
  output: z.object({ matches: z.array(z.string()) }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const spaceEnvGet = defineTool({
  name: "space.env.get",
  description:
    "Inspect requested system packages and, on supported running containers, installed versions and applied constraints. A pending change is not verified.",
  input: z.object({}),
  output: spaceEnvInfo,
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const spaceEnvAdd = defineTool({
  name: "space.env.add",
  description:
    "Install Alpine packages in this space and keep them across restarts. Use sets [browser, desktop] for an interactive browser or install either independently. Retry the same request safely. Check pending and error before reporting success.",
  input: packagesInput,
  output: spaceEnvInfo,
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["packages", "sets"],
});

export const spaceEnvRemove = defineTool({
  name: "space.env.remove",
  description:
    "Remove explicit package requests. Containers uninstall unused packages. Check installed for dependencies retained by the base or other packages.",
  input: packagesInput,
  output: spaceEnvInfo,
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["packages", "sets"],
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
