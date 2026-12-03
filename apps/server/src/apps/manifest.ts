import { createHash } from "node:crypto";
import { appTools, toolAnnotationsSchema } from "@turnpanel/api";
import { z } from "zod";

const APP_ID = appTools.APP_ID;
const appFilePath = appTools.appFilePath;

/**
 * The app manifest (apps.md §1) and its capabilities (apps.md §3). A capability is a string a person can read
 * at install: `storage`, `shared:<name>`, `tools:<tool>`, `files:<path>`, `net:<origin>`, `agent.ask`.
 * What an app may do is the intersection of its granted capabilities and the rights of the person using it; this
 * file only knows the first half. Opening a web link from a click needs none (apps.md §2, `link.open`).
 */

export type Capability =
  | { kind: "storage" }
  | { kind: "shared"; name: string }
  | { kind: "tools"; tool: string }
  | { kind: "files"; path: string }
  | { kind: "net"; origin: string }
  | { kind: "agent.ask" };

const ORIGIN = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

/** Parses one capability string, or says what is wrong with it. */
export function parseCapability(
  text: string,
): { ok: true; capability: Capability } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (text === "storage") return { ok: true, capability: { kind: "storage" } };
  if (text === "agent.ask") return { ok: true, capability: { kind: "agent.ask" } };
  const colon = text.indexOf(":");
  if (colon < 0)
    return fail(
      `"${text}" isn't a capability. Use storage, shared:<name>, tools:<tool>, files:<path>, net:<origin> or agent.ask.`,
    );
  const kind = text.slice(0, colon);
  const rest = text.slice(colon + 1);
  switch (kind) {
    case "shared":
      return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(rest)
        ? { ok: true, capability: { kind: "shared", name: rest } }
        : fail(`"${text}": a shared namespace is letters, digits and . _ -, like shared:reading-list.`);
    case "tools":
      return /^[a-z][a-zA-Z]*(\.[a-z][a-zA-Z]*)+$/.test(rest)
        ? { ok: true, capability: { kind: "tools", tool: rest } }
        : fail(`"${text}": name a registry tool, like tools:memory.search.`);
    case "files":
      return rest.startsWith("/") && !rest.split("/").includes("..") && rest.length <= 300
        ? { ok: true, capability: { kind: "files", path: rest.replace(/\/+$/, "") || "/" } }
        : fail(`"${text}": name an absolute path without .., like files:/space/notes.`);
    case "net":
      return ORIGIN.test(rest)
        ? { ok: true, capability: { kind, origin: rest } }
        : fail(`"${text}": name an origin like https://api.example.org (no path).`);
    case "links":
      return fail(`"${text}": apps open https and http links from a click without a capability. Remove it.`);
    default:
      return fail(
        `"${text}" isn't a capability. Use storage, shared:<name>, tools:<tool>, files:<path>, net:<origin> or agent.ask.`,
      );
  }
}

/** The capability in plain words, as the person sees it at install (apps.md §3). */
export function describeCapability(text: string): string {
  const parsed = parseCapability(text);
  if (!parsed.ok) return text;
  const c = parsed.capability;
  switch (c.kind) {
    case "storage":
      return "Keep its own data in the space, and your private settings for it";
    case "shared":
      return `Read and write the shared data set "${c.name}", which other apps and programs also use`;
    case "tools":
      if (c.tool === "people.inSpace") return "See the names and photos of the people in this space";
      return `Use the ${c.tool} tool, with your rights`;
    case "files":
      return `Read files under ${c.path}`;
    case "net":
      return `Fetch pages from ${c.origin}`;
    case "agent.ask":
      return "Ask the space's background model one question at a time, when you ask it to";
  }
}

const capabilityText = z
  .string()
  .min(1)
  .max(400)
  .superRefine((value, ctx) => {
    const parsed = parseCapability(value);
    if (!parsed.ok) ctx.addIssue({ code: "custom", message: parsed.message });
  });

const semver = z.string().regex(/^\d+\.\d+\.\d+$/, "Use a version like 1.0.0.");
const programName = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/, "A program is a file name in the app's bin folder.");
const id = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, "Use lowercase letters, digits, - and _, starting with a letter.");

export const FIRST_PARTY_LIBS = ["echarts", "slides"] as const;
export const SDK_VERSION = "1.0.0";

export const appManifest = z.strictObject({
  id: APP_ID,
  name: z.string().min(1).max(80),
  version: semver,
  description: z.string().max(300).default(""),
  runtime: z.literal("web"),
  entry: appFilePath.default("main.jsx"),
  /** An SVG in the app's files that is its icon (up to 64 KiB, a picture only). */
  icon: appFilePath
    .refine((p) => /\.svg$/i.test(p), { message: "The icon must be an .svg file." })
    .optional(),
  /** A semver range of the registry version, such as ^1.0.0. */
  sdk: z.string().min(1).max(40).default("^1.0.0"),
  dependencies: z
    .record(
      z.string().regex(/^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/),
      z.string().min(1).max(100),
    )
    .default({}),
  libs: z.array(z.enum(FIRST_PARTY_LIBS)).default([]),
  capabilities: z.array(capabilityText).max(50).default([]),
  secrets: z
    .array(z.strictObject({ name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), reason: z.string().max(300) }))
    .max(20)
    .default([]),
  tools: z
    .array(
      z.strictObject({
        name: id,
        description: z.string().min(1).max(500),
        input: z.record(z.string(), z.unknown()).default({ type: "object" }),
        program: programName,
        annotations: toolAnnotationsSchema.optional(),
      }),
    )
    .max(30)
    .default([]),
  automations: z
    .array(
      z.strictObject({
        name: id,
        schedule: z.string().max(120).optional(),
        webhook: z.boolean().optional(),
        program: programName,
      }),
    )
    .max(10)
    .default([]),
  views: z
    .array(z.strictObject({ id, title: z.string().min(1).max(80) }))
    .max(30)
    .default([]),
});
export type AppManifest = z.infer<typeof appManifest>;

/** Reads manifest.json text into a manifest, or into sentences the author can act on. */
export function parseManifest(
  text: string,
): { ok: true; manifest: AppManifest } | { ok: false; problems: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, problems: [`manifest.json isn't valid JSON: ${(error as Error).message}.`] };
  }
  const parsed = appManifest.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map(
        (i) => `manifest.json ${i.path.join(".") || "(top level)"}: ${i.message}`,
      ),
    };
  }
  const manifest = parsed.data;
  const problems: string[] = [];
  const dupe = (names: string[], what: string) => {
    const seen = new Set<string>();
    for (const n of names) {
      if (seen.has(n)) problems.push(`manifest.json has two ${what} named ${n}.`);
      seen.add(n);
    }
  };
  dupe(
    manifest.tools.map((t) => t.name),
    "tools",
  );
  dupe(
    manifest.views.map((v) => v.id),
    "views",
  );
  dupe(
    manifest.automations.map((a) => a.name),
    "automations",
  );
  return problems.length ? { ok: false, problems } : { ok: true, manifest };
}

/** Every capability the app has: `storage` is always granted (apps.md §3), the rest are as declared. */
export function declaredCapabilities(manifest: AppManifest): string[] {
  return [...new Set(["storage", ...manifest.capabilities])].sort();
}

/** A hash of what a person approves: the manifest as parsed, so reordering keys or whitespace changes nothing. */
export function manifestHash(manifest: AppManifest): string {
  const canonical = JSON.stringify(manifest, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export interface CapabilityDiff {
  added: string[];
  removed: string[];
}

export function diffCapabilities(before: readonly string[], after: readonly string[]): CapabilityDiff {
  const had = new Set(before);
  const has = new Set(after);
  return {
    added: after.filter((c) => !had.has(c)).sort(),
    removed: before.filter((c) => !has.has(c)).sort(),
  };
}

// Permission checks: what the granted capabilities allow a running app to call.

export interface GrantDecision {
  allowed: boolean;
  /** Plain words for the app's author, when refused. */
  message?: string;
}

const STORAGE_TOOLS = new Set(["storage.get", "storage.set", "storage.delete", "storage.list"]);
const DB_TOOLS = new Set(["db.query", "db.exec", "db.batch"]);

function underPath(path: string, root: string): boolean {
  if (root === "/") return true;
  return path === root || path.startsWith(`${root}/`);
}

function normalisePath(path: string): string | undefined {
  if (!path.startsWith("/")) return undefined;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return undefined;
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/**
 * Whether the granted capabilities let an app call a tool with these arguments. This narrows what the broker
 * would allow the person; it never widens it. Own storage and database, and the viewer's own profile, are always allowed.
 */
export function grantAllows(granted: readonly string[], tool: string, args: unknown): GrantDecision {
  const caps = granted.flatMap((g) => {
    const p = parseCapability(g);
    return p.ok ? [p.capability] : [];
  });
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const refuse = (message: string): GrantDecision => ({ allowed: false, message });

  if (DB_TOOLS.has(tool)) return { allowed: true };
  // The viewer's own name and photo: the name is in the app's context already, so the photo needs no grant either.
  if (tool === "people.myProfile") return { allowed: true };
  if (STORAGE_TOOLS.has(tool)) {
    const scope = typeof a.scope === "string" ? a.scope : "app";
    if (scope === "app" || scope === "person") return { allowed: true };
    if (
      scope.startsWith("shared:") &&
      caps.some((c) => c.kind === "shared" && `shared:${c.name}` === scope)
    ) {
      return { allowed: true };
    }
    return refuse(
      `This app didn't declare ${scope}. Add "${scope}" to capabilities in manifest.json and reinstall.`,
    );
  }
  if (tool === "files.read" || tool === "files.list" || tool === "files.write") {
    const path = typeof a.path === "string" ? normalisePath(a.path) : undefined;
    if (!path) return refuse("A file path must be absolute and stay inside its folder.");
    const roots = caps.flatMap((c) => (c.kind === "files" ? [c.path] : []));
    if (!roots.some((r) => underPath(path, r))) {
      return refuse(
        `This app didn't declare access to ${path}. Add "files:<folder>" to capabilities and reinstall.`,
      );
    }
    if (tool === "files.write" && !caps.some((c) => c.kind === "tools" && c.tool === "files.write")) {
      return refuse('Writing files needs both "files:<folder>" and "tools:files.write" in capabilities.');
    }
    return { allowed: true };
  }
  if (tool === "web.fetch") {
    let origin: string | undefined;
    try {
      origin = typeof a.url === "string" ? new URL(a.url).origin : undefined;
    } catch {
      origin = undefined;
    }
    if (origin && caps.some((c) => c.kind === "net" && c.origin === origin)) return { allowed: true };
    return refuse(
      `This app didn't declare net:${origin ?? "<origin>"}. Add it to capabilities and reinstall.`,
    );
  }
  if (tool === "agent.ask") {
    return caps.some((c) => c.kind === "agent.ask") || caps.some((c) => c.kind === "tools" && c.tool === tool)
      ? { allowed: true }
      : refuse('This app didn\'t declare "agent.ask". Add it to capabilities and reinstall.');
  }
  if (caps.some((c) => c.kind === "tools" && c.tool === tool)) return { allowed: true };
  return refuse(
    `This app didn't declare tools:${tool}. Add it to capabilities in manifest.json and reinstall.`,
  );
}

/** Whether the granted capabilities cover a path for the file tools, for `SpaceFiles.appMayAccess`. */
export function filesAllowed(granted: readonly string[], path: string, mode: "read" | "write"): boolean {
  return grantAllows(granted, mode === "read" ? "files.read" : "files.write", { path }).allowed;
}
