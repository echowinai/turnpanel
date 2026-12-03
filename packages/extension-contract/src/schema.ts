import { z } from "zod";
import { isSafePackagePath } from "./paths.js";

/** Limits stay as in v1 (extensions.md §1). */
export const EXTENSION_LIMITS = {
  files: 512,
  fileBytes: 512 * 1024,
  packageBytes: 8 * 1024 * 1024,
  resources: 128,
  steps: 32,
} as const;

export const EXTENSION_SCHEMA_VERSION = 2 as const;

export const RESOURCE_KINDS = [
  "skill",
  "program",
  "app",
  "automation",
  "integration_template",
  "harness_recipe",
  "instructions",
] as const;
export const resourceKind = z.enum(RESOURCE_KINDS);
export type ResourceKind = z.infer<typeof resourceKind>;

/**
 * Where each kind lives, as a package path. A package's folders mirror the space folder, so
 * installing is copying and exporting is the reverse. `dir` kinds are a folder, the others a file.
 */
export const RESOURCE_LAYOUT: Record<ResourceKind, { pattern: RegExp; shape: string }> = {
  skill: { pattern: /^skills\/[a-z0-9][a-z0-9-]*\/$/, shape: "skills/<name>/" },
  program: { pattern: /^bin\/[^/]+$/, shape: "bin/<file>" },
  app: { pattern: /^apps\/[a-z0-9][a-z0-9-]*\/$/, shape: "apps/<id>/" },
  automation: { pattern: /^automations\/[^/]+\.toml$/, shape: "automations/<name>.toml" },
  integration_template: {
    pattern: /^integration-templates\/[^/]+\.json$/,
    shape: "integration-templates/<name>.json",
  },
  harness_recipe: { pattern: /^harness-recipes\/[^/]+\.json$/, shape: "harness-recipes/<name>.json" },
  instructions: { pattern: /^instructions\/[^/]+\.md$/, shape: "instructions/<name>.md" },
};

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?$/;
const semver = z.string().regex(SEMVER, "Use a version like 1.2.0.");
const localId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "Use lower case letters, digits, dots, dashes.");

/** Reverse-DNS style, "com.acme.sales-desk". */
export const extensionId = z
  .string()
  .max(128)
  .regex(/^[a-z0-9]+(\.[a-z0-9][a-z0-9-]*)+$/, 'Use a reverse-DNS name like "com.acme.sales-desk".');

export const extensionResource = z.object({
  id: localId,
  kind: resourceKind,
  path: z.string().refine((p) => isSafePackagePath(p, true), "That path can't be used in a package."),
  hash: z.string().regex(/^[0-9a-f]{64}$/, "Expected a SHA-256 hash."),
  optional: z.boolean().optional(),
  requires: z.array(localId).max(EXTENSION_LIMITS.resources).optional(),
});
export type ExtensionResource = z.infer<typeof extensionResource>;

export const onboardingStep = z.object({
  id: localId,
  name: z.string().min(1).max(100),
  kind: z.literal("job"),
  instructions: z.string().min(1).max(4000),
  required: z.boolean(),
  dependsOn: z.array(localId).max(EXTENSION_LIMITS.steps).optional(),
});
export type OnboardingStep = z.infer<typeof onboardingStep>;

const manifestShape = z.object({
  schemaVersion: z.literal(EXTENSION_SCHEMA_VERSION),
  extensionId,
  version: semver,
  name: z.string().min(1).max(100),
  description: z.string().min(1).max(2000),
  /** An SPDX identifier. */
  license: z.string().min(1).max(100),
  /** A semver range of the registry (tool catalogue) version this package was written for. */
  compatibility: z.object({ registry: z.string().min(1).max(100) }),
  resources: z.array(extensionResource).max(EXTENSION_LIMITS.resources),
  onboarding: z.object({ steps: z.array(onboardingStep).max(EXTENSION_LIMITS.steps) }).optional(),
  requirements: z
    .object({
      capabilities: z.array(z.string().max(100)).max(32).optional(),
      integrations: z.array(z.string().max(100)).max(32).optional(),
      models: z.array(z.string().max(100)).max(32).optional(),
    })
    .optional(),
});

/** Cross-field rules shared by the draft (hashes optional) and the finished manifest. */
function checkManifest(
  m: {
    resources: { id: string; kind: ResourceKind; path: string; requires?: string[] | undefined }[];
    onboarding?: { steps: { id: string; dependsOn?: string[] | undefined }[] } | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const ids = new Set<string>();
  m.resources.forEach((r, i) => {
    if (ids.has(r.id))
      ctx.addIssue({
        code: "custom",
        path: ["resources", i, "id"],
        message: `Resource id ${r.id} is used twice.`,
      });
    ids.add(r.id);
    const layout = RESOURCE_LAYOUT[r.kind];
    if (!layout.pattern.test(r.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["resources", i, "path"],
        message: `A ${r.kind} lives at ${layout.shape}, not ${r.path}.`,
      });
    }
  });
  m.resources.forEach((r, i) => {
    for (const other of m.resources) {
      if (
        other !== r &&
        (other.path === r.path || (other.path.endsWith("/") && r.path.startsWith(other.path)))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["resources", i, "path"],
          message: `${r.path} overlaps ${other.path}.`,
        });
      }
    }
    for (const dep of r.requires ?? []) {
      if (!ids.has(dep))
        ctx.addIssue({
          code: "custom",
          path: ["resources", i, "requires"],
          message: `Resource ${r.id} requires ${dep}, which isn't in the package.`,
        });
    }
  });
  const steps = new Set((m.onboarding?.steps ?? []).map((s) => s.id));
  if (steps.size !== (m.onboarding?.steps ?? []).length) {
    ctx.addIssue({
      code: "custom",
      path: ["onboarding", "steps"],
      message: "Onboarding step ids must be unique.",
    });
  }
  (m.onboarding?.steps ?? []).forEach((s, i) => {
    for (const dep of s.dependsOn ?? []) {
      if (!steps.has(dep))
        ctx.addIssue({
          code: "custom",
          path: ["onboarding", "steps", i, "dependsOn"],
          message: `Step ${s.id} depends on ${dep}, which isn't a step.`,
        });
    }
  });
}

export const extensionManifest = manifestShape.superRefine(checkManifest);
export type ExtensionManifest = z.infer<typeof extensionManifest>;

/** What an author writes: the hashes are filled in when packing. */
export const extensionManifestDraft = manifestShape
  .extend({ resources: z.array(extensionResource.partial({ hash: true })).max(EXTENSION_LIMITS.resources) })
  .superRefine(checkManifest);
export type ExtensionManifestDraft = z.infer<typeof extensionManifestDraft>;

export const extensionSignature = z.object({
  algorithm: z.literal("ed25519"),
  /** Which of the signer's keys made it, so keys can rotate. */
  keyId: z.string().min(1).max(64),
  /** Who signed, as the marketplace names the publisher. Covered by the signature. */
  publisher: z.string().min(1).max(100),
  /** Base64. */
  signature: z.string().min(1),
});
export type ExtensionSignature = z.infer<typeof extensionSignature>;

/** What the marketplace shows for one extension (extensions.md §3). */
export const marketplaceListing = z.object({
  manifest: extensionManifest,
  publisher: z.string(),
  preview: z
    .object({ summary: z.string().max(500).optional(), images: z.array(z.url()).max(8).optional() })
    .optional(),
  installCount: z.number().int().nonnegative(),
  /** Where the package can be downloaded from, relative to the marketplace address. */
  packagePath: z.string(),
});
export type MarketplaceListing = z.infer<typeof marketplaceListing>;

export const marketplacePage = z.object({ items: z.array(marketplaceListing) });
