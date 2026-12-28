import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Extensions and the marketplace (extensions.md). The package format itself lives in
 * `@turnpanel/extension-contract`; these are the shapes the tools exchange.
 */

export const EXTENSION_RESOURCE_KINDS = [
  "skill",
  "program",
  "app",
  "automation",
  "integration_template",
  "harness_recipe",
  "instructions",
] as const;
export const extensionResourceKind = z.enum(EXTENSION_RESOURCE_KINDS);

const extensionIdText = z.string().min(3).max(128);

/** Where a package comes from. `file` is a path on the server's host; `upload` carries the bytes (base64). */
export const extensionSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("marketplace"), extensionId: extensionIdText, version: z.string().optional() }),
  z.object({ kind: z.literal("catalogue"), extensionId: extensionIdText, version: z.string().optional() }),
  z.object({ kind: z.literal("file"), path: z.string().min(1) }),
  z.object({ kind: z.literal("url"), url: z.url({ protocol: /^https?$/ }) }),
  z.object({ kind: z.literal("upload"), packageBase64: z.string().min(1) }),
]);
export type ExtensionSource = z.infer<typeof extensionSource>;

export const extensionSignatureStatus = z.object({
  ok: z.boolean(),
  reason: z.enum(["valid", "unsigned", "unknown_key", "bad_signature"]),
  /** The publisher the marketplace vouches for; null unless the signature checks. */
  publisher: z.string().nullable(),
});

export const extensionListItem = z.object({
  extensionId: z.string(),
  version: z.string(),
  name: z.string(),
  description: z.string(),
  license: z.string(),
  where: z.enum(["installed", "catalogue", "marketplace"]),
  publisher: z.string().nullable(),
  signatureOk: z.boolean().nullable(),
  /** The version installed in this space, when it is installed here. */
  installedVersion: z.string().nullable(),
  installCount: z.number().int().nonnegative().nullable(),
});

export const extensionsList = defineTool({
  name: "extensions.list",
  description:
    "List extensions: the ones installed in this space, the organization's private catalogue, or the marketplace (when it is on). Use extensions.plan to see what one would change.",
  input: z.object({
    from: z.enum(["installed", "catalogue", "marketplace"]).default("installed"),
    query: z.string().max(200).optional(),
  }),
  output: z.object({
    items: z.array(extensionListItem),
    /** Why the marketplace couldn't be listed, in plain words, or null. */
    unavailable: z.string().nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const planResource = z.object({
  id: z.string(),
  kind: extensionResourceKind,
  /** Where it lands in the space folder. */
  destination: z.string(),
  optional: z.boolean(),
  /**
   * add: new here. replace: an unmodified earlier version is updated. unchanged: the same as installed.
   * keep: the space changed it, so it stays and the new version is offered. conflict: something else is
   * already there. remove: gone from the new version and unmodified.
   */
  action: z.enum(["add", "replace", "unchanged", "keep", "conflict", "remove"]),
  note: z.string().nullable(),
  files: z.number().int().nonnegative(),
  /** What this resource does, in plain words: an automation's schedule and who it runs as, an app's access. */
  summary: z.string().nullable(),
  /** Skill and instruction text is third-party agent instruction, shown in full. */
  shown: z.array(z.object({ path: z.string(), text: z.string() })),
});

export const extensionPlan = z.object({
  extensionId: z.string(),
  version: z.string(),
  name: z.string(),
  description: z.string(),
  license: z.string(),
  compatible: z.boolean(),
  compatibility: z.string(),
  signature: extensionSignatureStatus,
  /** Hash of the manifest; pass it to install to be sure what was reviewed is what installs. */
  digest: z.string(),
  mode: z.enum(["install", "update", "reinstall"]),
  installedVersion: z.string().nullable(),
  resources: z.array(planResource),
  requirements: z.object({
    capabilities: z.array(z.string()),
    integrations: z.array(z.string()),
    models: z.array(z.string()),
  }),
  onboarding: z.array(
    z.object({ id: z.string(), name: z.string(), required: z.boolean(), dependsOn: z.array(z.string()) }),
  ),
  /** What stops the install, in plain words. Empty when it can go ahead. */
  blockers: z.array(z.string()),
  warnings: z.array(z.string()),
});
export type ExtensionPlan = z.infer<typeof extensionPlan>;

export const extensionsPlan = defineTool({
  name: "extensions.plan",
  description:
    "Show what installing (or updating to) an extension would do in this space, before anything changes: every resource and where it lands, conflicts, automations' schedules, the publisher and whether the signature checks. Nothing is written.",
  input: z.object({ source: extensionSource }),
  output: extensionPlan,
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const extensionsInstall = defineTool({
  name: "extensions.install",
  description:
    "Install an extension into this space after reading its plan. `include` leaves out optional resources; `replaceExisting` names conflicting resources to overwrite. Automations install switched off.",
  input: z.object({
    source: extensionSource,
    /** Resource ids to install. Default: all of them. Required resources can't be left out. */
    include: z.array(z.string()).optional(),
    replaceExisting: z.array(z.string()).default([]),
    /** The plan's digest, to refuse a package that changed since it was reviewed. */
    expectedDigest: z.string().optional(),
  }),
  output: z.object({
    extensionId: z.string(),
    version: z.string(),
    written: z.array(z.object({ id: z.string(), kind: extensionResourceKind, path: z.string() })),
    onboarding: z.array(z.object({ id: z.string(), name: z.string(), required: z.boolean() })),
    /** Ids of automations that were installed switched off. */
    automationsOff: z.array(z.string()),
  }),
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
});

export const extensionsUpdate = defineTool({
  name: "extensions.update",
  description:
    "Update an installed extension. Resources nobody changed are replaced; resources the space changed are kept and reported, with the new version saved beside them. Without a source, the one it was installed from is used.",
  input: z.object({
    extensionId: extensionIdText,
    source: extensionSource.optional(),
    expectedDigest: z.string().optional(),
    replaceExisting: z.array(z.string()).default([]),
  }),
  output: z.object({
    extensionId: z.string(),
    fromVersion: z.string(),
    version: z.string(),
    replaced: z.array(z.string()),
    added: z.array(z.string()),
    removed: z.array(z.string()),
    /** Modified resources that were kept, and where the new version was saved. */
    kept: z.array(z.object({ id: z.string(), proposedAt: z.string().nullable() })),
  }),
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
});

export const extensionsRemove = defineTool({
  name: "extensions.remove",
  description:
    "Remove an installed extension. Resources nobody changed are deleted; resources the space changed are kept unless `removeModified` is true, and then they belong to the space.",
  input: z.object({ extensionId: extensionIdText, removeModified: z.boolean().default(false) }),
  output: z.object({
    removed: z.array(z.string()),
    kept: z.array(z.object({ id: z.string(), path: z.string() })),
  }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
});

export const exportSelection = z.object({
  kind: z.enum(["skill", "program", "app", "automation"]),
  /** A skill's folder name, a program's file name, an app's id, an automation's file name without .toml. */
  name: z.string().min(1).max(100),
  optional: z.boolean().optional(),
});

export const extensionsExport = defineTool({
  name: "extensions.export",
  description:
    "Pack chosen skills, programs, apps and automations from this space into an extension package, with hashes filled in. Refuses files that hold keys or tokens. With `saveAs`, the package is saved in the space's exports folder instead of returned.",
  input: z.object({
    extensionId: extensionIdText,
    version: z.string().min(5).max(40),
    name: z.string().min(1).max(100),
    description: z.string().min(1).max(2000),
    license: z.string().min(1).max(100).default("MIT"),
    resources: z.array(exportSelection).min(1).max(128),
    saveAs: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/, "Use a plain file name like sales-desk-1.0.0.tpx.")
      .optional(),
  }),
  output: z.object({
    extensionId: z.string(),
    version: z.string(),
    digest: z.string(),
    resources: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    /** Things worth a look before sharing, such as a path on one computer. Never the text itself. */
    warnings: z.array(z.string()),
    savedAs: z.string().nullable(),
    packageBase64: z.string().nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const extensionsPublish = defineTool({
  name: "extensions.publish",
  description:
    "Publish an extension package to this organization's private catalogue, so its spaces can install it. It is shared with this organization only.",
  input: z.object({ source: extensionSource }),
  output: z.object({ extensionId: z.string(), version: z.string(), replaced: z.boolean() }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
});
