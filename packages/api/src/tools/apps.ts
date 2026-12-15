import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Custom apps (apps.md). The project tools build and install an app; the storage and db tools are what a
 * running app calls through the host bridge, so they are exposed to the `app` caller only and act on the
 * calling app's own data: the app is never named in the input, it comes from the credential.
 */

export const APP_ID = z.string().regex(/^app_[0-9a-z]{26}$/, "An app id looks like app_01j...");
export const APP_FILE_MAX_BYTES = 1024 * 1024;
export const APP_FILES_MAX = 400;

/** A path inside an app's folder: relative, no `..`, no hidden or build folders. */
export const appFilePath = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/, "Use a relative path like main.jsx or db/001_init.sql.")
  .refine((p) => !p.split("/").some((s) => s === ".." || s === "." || s === "node_modules"), {
    message: "A path can't contain .., ., or node_modules.",
  });

export const appSummary = z.object({
  id: APP_ID,
  name: z.string(),
  description: z.string(),
  version: z.string(),
  /** A folder that has not been installed yet is a draft. */
  status: z.enum(["draft", "installed"]),
  enabled: z.boolean(),
  capabilities: z.array(z.string()),
  views: z.array(z.object({ id: z.string(), title: z.string() })),
  /** Where to load the app's icon.svg as an image, when it ships one. Draw it with <img>, never inline. */
  iconUrl: z.string().nullable().optional(),
  /** Set when the manifest can't be read; the text says what to fix. */
  problem: z.string().nullable(),
});
export type AppSummary = z.infer<typeof appSummary>;

/** Response when the signed-in host opens an app session. The token stays in the host. */
export interface AppOpen {
  token: string;
  openId: string;
  expiresAt: number;
  app: Pick<AppSummary, "id" | "name" | "iconUrl" | "version" | "views">;
  capabilities: string[];
  /** Live topics this app may subscribe to, from its grants. */
  topics: string[];
  /** Where the built page is served, relative to the server. */
  contentUrl: string;
  context: { appId: string; person: { displayName: string }; sdkVersion: string };
}

export const appsList = defineTool({
  name: "apps.list",
  description:
    "List the space's apps, installed ones and drafts, with their views and what they may do. Read an app's files with files.read under /space/apps/<id>/.",
  input: z.object({}),
  output: z.object({ items: z.array(appSummary) }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const APP_TEMPLATES = ["blank", "tracker", "report", "calculator"] as const;

export const appFile = z.object({
  path: appFilePath,
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
});

export const appsCreate = defineTool({
  name: "apps.create",
  description:
    "Create an app folder in the space from a scaffold and return its files. Edit them with apps.write, check with apps.test, then apps.install. If an app misbehaves later: apps.logs, apps.inspect, apps.query. Apps are React (main.jsx). Read the build-apps skill first (skills.use build-apps, or /space/skills/build-apps/SKILL.md): it has the design language, the tokens and classes every app already has, and an example. Start from the returned scaffold and use plain HTML plus those classes; write little CSS and never hard-code colours or fonts.",
  input: z.object({
    kind: z.literal("web").default("web"),
    template: z.enum(APP_TEMPLATES).default("blank"),
    name: z.string().min(1).max(80),
    description: z.string().max(300).default(""),
  }),
  output: z.object({ appId: APP_ID, files: z.array(appFile) }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["template", "name"],
});

export const appsWrite = defineTool({
  name: "apps.write",
  description:
    "Write files into an app's folder (replacing files with the same path) and optionally delete others. Returns problems found in manifest.json right away. Styling follows the build-apps skill: var(--tp-*) tokens only, no hard-coded colours or fonts, no gradients or shadows.",
  input: z.object({
    appId: APP_ID,
    files: z.array(appFile).max(APP_FILES_MAX).default([]),
    delete: z.array(appFilePath).max(APP_FILES_MAX).default([]),
  }),
  output: z.object({
    written: z.array(z.string()),
    deleted: z.array(z.string()),
    problems: z.array(z.string()),
  }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId"],
});

export const appLintFinding = z.object({
  rule: z.string(),
  message: z.string(),
  blocking: z.boolean(),
});

export const appsTest = defineTool({
  name: "apps.test",
  description:
    "Build the app and report what a person would meet: build errors and warnings, bundle size, dependencies with licences, the capabilities it asks for and, when a browser is available, the app really running in it (against a scratch database built from db/*.sql) at 390px and 1280px: screenshots saved as PNG files (open them with files.read), console output, uncaught errors, failed calls to the host and the design lint. Optional steps (click, type, wait by CSS selector) drive the app before each screenshot. Run it before apps.install and look at the screenshots. Accessibility findings block install; style findings (hard-coded colour or font, gradient, shadow, filler copy, emoji in controls, a missing empty or error state) do not, but fix them using the build-apps skill, then review the screenshots and refine before installing. For a problem someone met in an installed app, read apps.logs and check its data with apps.inspect and apps.query.",
  input: z.object({
    appId: APP_ID,
    theme: z.enum(["light", "dark", "both"]).default("both"),
    steps: z
      .array(
        z.object({
          action: z.enum(["click", "type", "wait"]),
          selector: z.string().max(300).optional(),
          text: z.string().max(500).optional(),
          ms: z.number().int().min(0).max(5000).optional(),
        }),
      )
      .max(30)
      .optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    build: z.object({
      ok: z.boolean(),
      errors: z.array(z.string()),
      warnings: z.array(z.string()),
      bytes: z.number().int(),
    }),
    problems: z.array(z.string()),
    dependencies: z.array(z.object({ name: z.string(), version: z.string(), license: z.string() })),
    capabilities: z.array(z.string()),
    /** False when no browser is available to render the app; the other fields still apply. */
    rendered: z.boolean(),
    renderNote: z.string().nullable(),
    screenshots: z.array(
      z.object({ theme: z.enum(["light", "dark"]), width: z.number().int(), path: z.string() }),
    ),
    console: z.array(z.string()),
    /** Uncaught errors, unhandled rejections, failed calls to the host and scripted steps that did not work. Any of them makes ok false. */
    errors: z.array(z.string()),
    lint: z.array(appLintFinding),
  }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId"],
});

export const capabilityChange = z.object({
  capability: z.string(),
  /** The capability in plain words, as the person sees it. */
  description: z.string(),
  /** Not granted to the installed version. */
  added: z.boolean(),
});

export const appsInstall = defineTool({
  name: "apps.install",
  description:
    "Build and install an app. An app that asks for more than its own storage needs the person's approval: the call returns status needs_approval with the capabilities in plain words and a manifestHash, and the person approves on the card that appears in the job's chat or in the app's page. Do not retry in a loop: wait to be told. Updating keeps the app's data.",
  input: z.object({
    appId: APP_ID,
    /** The manifestHash the person was shown. Honoured only for a signed-in person, never for a key or a job. */
    approvedHash: z.string().max(100).optional(),
  }),
  output: z.object({
    status: z.enum(["installed", "needs_approval"]),
    appId: APP_ID,
    version: z.string(),
    manifestHash: z.string(),
    updated: z.boolean(),
    capabilities: z.array(capabilityChange),
  }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId"],
});

export const appsUninstall = defineTool({
  name: "apps.uninstall",
  description:
    "Uninstall an app: deletes its database and each person's saved values for it. shared: namespaces stay. The files in /space/apps stay unless removeFiles is true.",
  input: z.object({ appId: APP_ID, removeFiles: z.boolean().default(false) }),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["appId", "removeFiles"],
});

// Copying and moving an app to another space (apps.md section 3b).

/** Copy leaves the app where it is and adds an independent one; move ends with the app only in the other space. */
export const APP_TRANSFER_MODES = ["copy", "move"] as const;

const transferInput = {
  appId: APP_ID,
  toSpace: z.string().min(1),
  /** Bring the database, app storage and each person's saved values; false starts the copy empty and migrated. */
  withData: z.boolean(),
};

/** What a copy or move will do, shown to the person before they confirm. */
export const appTransferPlan = z.object({
  mode: z.enum(APP_TRANSFER_MODES),
  appId: APP_ID,
  /** The app's name in the other space, suffixed when the name is taken there. */
  name: z.string(),
  /** The app's name here. */
  sourceName: z.string(),
  /** Whether the other space already has an app with this name. */
  nameTaken: z.boolean(),
  /** The id the app will have there: a new one for a copy, the same one for a move. */
  targetAppId: APP_ID.nullable(),
  toSpace: z.object({ id: z.string(), name: z.string() }),
  /** Installed apps arrive installed; a draft arrives as a draft. */
  installed: z.boolean(),
  withData: z.boolean(),
  /** What goes, in plain words. */
  includes: z.array(z.string()),
  data: z.object({
    /** The app's database file, which holds its tables and app storage. */
    bytes: z.number().int(),
    rows: z.number().int(),
    /** People's own saved values that go along. */
    personValues: z.number().int(),
    /** Bytes of the app's folder that are copied in either case. */
    fileBytes: z.number().int(),
  }),
  /** The capabilities the app will be granted there; a person approves them with manifestHash. */
  capabilities: z.array(capabilityChange),
  manifestHash: z.string(),
  needsApproval: z.boolean(),
  /** Secrets and variables the app names: never copied, set them up again there when missing. */
  secrets: z.array(z.object({ name: z.string(), reason: z.string(), presentThere: z.boolean() })),
  /** What will change or stop working, each in one sentence (references to the app, jobs, automations). */
  notes: z.array(z.string()),
  /** Why it can't be done; when set, apps.copy and apps.move refuse the same way. */
  problem: z.string().nullable(),
});
export type AppTransferPlan = z.infer<typeof appTransferPlan>;

export const appsTransferPlan = defineTool({
  name: "apps.transferPlan",
  description:
    "Before copying or moving an app to another space: what will go (code, schema, data when asked), how much data, the name it will have there, the capabilities to approve, the secrets to set up again there and what will stop working. Changes nothing.",
  input: z.object({ ...transferInput, mode: z.enum(APP_TRANSFER_MODES) }),
  output: appTransferPlan,
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId", "toSpace", "mode", "withData"],
});

const transferOutput = z.object({
  status: z.enum(["copied", "moved", "needs_approval", "cancelled"]),
  /** The app in the other space (for needs_approval, the id it would have). */
  appId: APP_ID.nullable(),
  spaceId: z.string(),
  name: z.string(),
  /** For needs_approval: what to approve, with the hash to send back as approvedHash. */
  capabilities: z.array(capabilityChange),
  manifestHash: z.string(),
  /** What the person should know now: secrets to set up again, references that no longer resolve. */
  notes: z.array(z.string()),
});

const transferCall = z.object({
  ...transferInput,
  /** The manifestHash from apps.transferPlan. Honoured only for a signed-in person, as for apps.install. */
  approvedHash: z.string().max(100).optional(),
  /** A name of the caller's choosing, so progress (`app.transfer` on `space:<id>:apps`) and apps.transferCancel can name this run. */
  transferId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
});

export const appsCopy = defineTool({
  name: "apps.copy",
  description:
    'Copy an app into another space you can install apps in, as a new, independent app with a new id. withData true brings its database, app storage and your own saved values; false starts it empty with its migrations applied. The app here is not touched. A name the other space already uses gets "(copy)". An app that asks for more than its storage answers needs_approval until a signed-in person approves with approvedHash.',
  input: transferCall,
  output: transferOutput,
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId", "toSpace", "withData", "transferId"],
});

export const appsMove = defineTool({
  name: "apps.move",
  description:
    "Move an app into another space you can install apps in. It keeps its id, so its tools keep their names (apps.<id>.<tool>) and work in that space. withData true (usual) brings its database, app storage, people's saved values and Home app choices. The app is removed from this space only after the copy there has fully succeeded; a failure leaves it here as it was. An app that asks for more than its storage answers needs_approval until a signed-in person approves with approvedHash.",
  input: transferCall,
  output: transferOutput,
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId", "toSpace", "withData", "transferId"],
});

export const appsTransferCancel = defineTool({
  name: "apps.transferCancel",
  description:
    "Stop a copy or move you started (by its transferId) while it is still copying. Nothing is left behind in the other space and the app here stays as it was.",
  input: z.object({ transferId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }),
  output: z.object({ cancelled: z.boolean() }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["transferId"],
});

/** A person's Home app in one space (apps.md section 3a), or null for the new job page. */
const appHome = z.object({ appId: APP_ID.nullable() });

export const appsHome = defineTool({
  name: "apps.home",
  description:
    "Your Home app in this space: the app that opens when you open the space, or null when it opens the new job page.",
  input: z.object({}),
  output: appHome,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});

export const appsSetHome = defineTool({
  name: "apps.setHome",
  description:
    "Make an installed app your Home app in this space, replacing any other, or clear it with null. It is yours alone and follows you to every device.",
  input: appHome,
  output: appHome,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["appId"],
});

export const appsOpen = defineTool({
  name: "apps.open",
  description:
    "Show an installed app inline in this job, at one of its views, like <app id=... view=... />. You read only what the app exposes through its tools.",
  input: z.object({
    appId: APP_ID,
    view: z.string().max(64).optional(),
    props: z.record(z.string(), z.unknown()).optional(),
  }),
  output: z.object({ surfaceId: z.string(), seen: z.boolean() }),
  access: "read",
  exposure: exposedTo("job"),
  scope: "space",
  auditInput: ["appId", "view"],
});

// What a running app calls through the bridge.

/** `app` is the app's own key/value table in its database, `person` is the viewer's private values, `shared:<name>` a granted namespace. */
export const storageScope = z.union([
  z.literal("app"),
  z.literal("person"),
  z.string().regex(/^shared:[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/, "A shared scope looks like shared:<name>."),
]);
export type StorageScope = z.infer<typeof storageScope>;
export const storageKey = z
  .string()
  .regex(/^[A-Za-z0-9._:/-]{1,200}$/, "Keys are 1 to 200 letters, digits and . _ : / -.");
export const STORAGE_VALUE_MAX_BYTES = 64 * 1024;

/** Person scope is the viewer's own data, so any viewer may write it; the rest changes what everyone sees. */
const storageWriteAccess = (input: { scope: StorageScope }) => (input.scope === "person" ? "read" : "manage");

export const storageGet = defineTool({
  name: "storage.get",
  description: "Read a saved value in a scope. Returns found: false when there is none.",
  input: z.object({ scope: storageScope.default("app"), key: storageKey }),
  output: z.object({
    found: z.boolean(),
    value: z.unknown().optional(),
    version: z.number().int().nullable(),
  }),
  access: "read",
  exposure: exposedTo("app"),
  scope: "space",
});

export const storageSet = defineTool({
  name: "storage.set",
  description: "Save a JSON value (up to 64 KiB) under a key in a scope.",
  input: z.object({ scope: storageScope.default("app"), key: storageKey, value: z.unknown() }),
  output: z.object({ version: z.number().int() }),
  access: "manage",
  accessFor: storageWriteAccess,
  exposure: exposedTo("app"),
  scope: "space",
});

export const storageDelete = defineTool({
  name: "storage.delete",
  description: "Remove a saved value.",
  input: z.object({ scope: storageScope.default("app"), key: storageKey }),
  output: z.object({ removed: z.boolean() }),
  access: "manage",
  accessFor: storageWriteAccess,
  exposure: exposedTo("app"),
  scope: "space",
});

export const storageList = defineTool({
  name: "storage.list",
  description: "List the keys in a scope, optionally under a prefix.",
  input: z.object({
    scope: storageScope.default("app"),
    prefix: z.string().max(200).default(""),
    limit: z.number().int().min(1).max(500).default(100),
  }),
  output: z.object({ keys: z.array(z.string()) }),
  access: "read",
  exposure: exposedTo("app"),
  scope: "space",
});

export const sqlValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const sqlParams = z.union([z.array(sqlValue), z.record(z.string(), sqlValue)]);
export const SQL_MAX_CHARS = 100 * 1024;
const sql = z.string().min(1).max(SQL_MAX_CHARS);

export const dbQuery = defineTool({
  name: "db.query",
  description:
    "Run one read-only SQL statement on the app's own database and return rows. Values go in params, never spliced into the SQL. At most 10,000 rows or 4 MB.",
  input: z.object({ sql, params: sqlParams.default([]) }),
  output: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
    truncated: z.boolean(),
  }),
  access: "read",
  exposure: exposedTo("app"),
  scope: "space",
});

export const dbExec = defineTool({
  name: "db.exec",
  description: "Run one writing SQL statement on the app's own database.",
  input: z.object({ sql, params: sqlParams.default([]) }),
  output: z.object({ changes: z.number().int(), lastInsertRowid: z.number() }),
  access: "manage",
  exposure: exposedTo("app"),
  scope: "space",
});

export const dbBatch = defineTool({
  name: "db.batch",
  description:
    "Run several writing statements in one transaction: all of them happen or none. Nothing stays open between calls.",
  input: z.object({
    statements: z
      .array(z.object({ sql, params: sqlParams.default([]) }))
      .min(1)
      .max(200),
  }),
  output: z.object({
    results: z.array(z.object({ changes: z.number().int(), lastInsertRowid: z.number() })),
  }),
  access: "manage",
  exposure: exposedTo("app"),
  scope: "space",
});

// Debugging an installed app (apps.md section 4). These read; they never change an app or its data.

export const APP_LOG_LEVELS = ["warn", "error"] as const;

export const appLogEntry = z.object({
  at: z.string(),
  level: z.enum(APP_LOG_LEVELS),
  /** `console` is what the app printed, `error` an uncaught error or rejection, `bridge` a call to the host that failed. */
  source: z.enum(["console", "error", "bridge"]),
  message: z.string(),
  /** The same message repeated back to back is one entry with a count. */
  count: z.number().int(),
  personId: z.string().nullable(),
  view: z.string().nullable(),
});
export type AppLogEntry = z.infer<typeof appLogEntry>;

export const appsLogs = defineTool({
  name: "apps.logs",
  description:
    "What people's copies of an installed app have printed as warnings or errors lately: console.warn and console.error output, uncaught errors and failed calls to the host (a tool the manifest did not declare, a bad SQL statement), oldest first, with who met it and in which view. Kept in memory, the last 200 per app, so a server restart clears them. Never contains values the app stores. Use it after someone reports a problem, then reproduce with apps.test, look at the data with apps.inspect and apps.query, fix with apps.write, and run apps.test and apps.install again.",
  input: z.object({
    appId: APP_ID,
    /** Only entries after this ISO time. */
    since: z.string().max(40).optional(),
    /** `error` leaves out warnings. */
    level: z.enum(APP_LOG_LEVELS).default("warn"),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  output: z.object({ entries: z.array(appLogEntry), total: z.number().int() }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId", "level"],
});

export const appsInspect = defineTool({
  name: "apps.inspect",
  annotations: { readOnlyHint: true },
  description:
    "Look inside an installed app to debug it: its manifest, installed version and build id, the capabilities it was granted, its own tools (and whether each one's program exists), its database tables with columns and row counts, and the key names (never the values) in its app storage. People's private storage and shared namespaces are not listed. To read rows, use apps.query. For what went wrong when people used it, use apps.logs.",
  input: z.object({ appId: APP_ID }),
  output: z.object({
    appId: APP_ID,
    name: z.string(),
    version: z.string(),
    buildId: z.string().nullable(),
    enabled: z.boolean(),
    installedAt: z.string(),
    manifest: z.record(z.string(), z.unknown()),
    capabilities: z.array(z.string()),
    /** The app's own tools, as the registry names them, and whether the program each one runs exists. */
    tools: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        program: z.string(),
        programExists: z.boolean(),
      }),
    ),
    database: z.object({
      version: z.number().int(),
      bytes: z.number().int(),
      tables: z.array(
        z.object({
          name: z.string(),
          rows: z.number().int(),
          columns: z.array(
            z.object({
              name: z.string(),
              type: z.string(),
              notNull: z.boolean(),
              primaryKey: z.boolean(),
            }),
          ),
        }),
      ),
    }),
    storage: z.object({ appKeys: z.array(z.string()), truncated: z.boolean() }),
  }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId"],
});

export const APPS_QUERY_MAX_ROWS = 200;

export const appsQuery = defineTool({
  name: "apps.query",
  description:
    "Run one read-only SQL statement (a single SELECT, or WITH ... SELECT) on an installed app's shared database and return up to 200 rows. Values go in params. Anything that writes is refused. Everyone who can open the app can read this data, so treat it as such. Use apps.inspect first to see the tables.",
  input: z.object({ appId: APP_ID, sql: z.string().min(1).max(10_000), params: sqlParams.default([]) }),
  output: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
    truncated: z.boolean(),
  }),
  access: "manage",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["appId"],
});
