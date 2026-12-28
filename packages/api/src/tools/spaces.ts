import { z } from "zod";
import {
  modelOptions,
  networkPolicy,
  SPACE_ICON_MAX,
  space,
  spaceMember,
  spaceResources,
  spaceSandbox,
} from "../entities.js";
import { HARNESS_CATALOGUE } from "../harnesses.js";
import { idOf } from "../ids.js";
import { spaceRole } from "../roles.js";
import { defineTool, exposedTo } from "../tool.js";
import { DEFAULT_STARTUP_GRACE_SECONDS, MAX_STARTUP_GRACE_SECONDS } from "./automations.js";
import { migratedFrom, migratedTo } from "./migrations.js";

export { SPACE_ICON_MAX };

/** The resource presets a space can be made or resized with (space-runtime.md section 4). */
export const spaceResourcePreset = z.enum(["small", "standard", "large"]);
export type SpaceResourcePreset = z.infer<typeof spaceResourcePreset>;

/**
 * Resources by preset or in whole cores and GB, for people, the CLI and tools. A value given wins over the preset;
 * what neither names keeps the default (a new space) or what the space has (a resize).
 */
export const resourceChoice = z.object({
  preset: spaceResourcePreset.optional(),
  /** vCPUs (cores). */
  cpu: z.number().int().min(1).max(64).optional(),
  /** Memory in GB (GiB). */
  memoryGb: z.number().int().min(1).max(1024).optional(),
  /** Data disk in GB (GiB). */
  diskGb: z.number().int().min(1).max(65536).optional(),
});

export const spacesList = defineTool({
  name: "spaces.list",
  description: "List the spaces you can reach, with your role in each and whether its VM is running.",
  input: z.object({ includeArchived: z.boolean().default(false) }),
  output: z.object({ items: z.array(space) }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
});

export const spacesGet = defineTool({
  name: "spaces.get",
  description: "Get one space: its name, resources, network policy, status and your role in it.",
  input: z.object({}),
  output: space,
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const spacesCreate = defineTool({
  name: "spaces.create",
  description:
    "Create a space. You become its admin. `runtime` `container` runs it in a container on a Linux node of TurnPanel Server that can run them, which shares the node's kernel; `vm` runs it in its own VM on a node that can run VMs; without a `runtime` it is a container where the node can run one, else a VM; `host` makes a local space that runs directly on the node's computer, with no sandbox, for organization admins only, and needs `hostRisksAccepted`. Size a sandboxed space with `preset` (`small`, `standard`, the default, or `large`) or `cpu`, `memoryGb` and `diskGb`; more than the node has is refused, and `spaces.capacity` says what it has. A container made without a CPU or memory choice is uncapped: it may use all of the node's CPU and memory (`resources.capped: false`), and its size is then only its disk.",
  input: z.object({
    name: z.string().min(1).max(80),
    icon: z.string().max(SPACE_ICON_MAX).optional(),
    nodeId: z.string().optional(),
    /** Absent: a container where the node can run one, else a VM (space-runtime.md §9.1). */
    runtime: z.enum(["vm", "container", "host"]).optional(),
    /** A local space's jobs can read and change anything the computer's user account can; the caller says they understand. */
    hostRisksAccepted: z.boolean().optional(),
    resources: spaceResources.partial().optional(),
    ...resourceChoice.shape,
    networkPolicy: networkPolicy.optional(),
  }),
  output: space,
  access: "workspace_admin",
  director: (input) => (input.runtime === "host" ? "confirm" : "allow"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name", "nodeId", "runtime", "preset", "cpu", "memoryGb", "diskGb"],
});

export const spaceResourceLimits = z.object({
  /** Most vCPUs one space may have: the node's cores. */
  vcpus: z.number().int(),
  /** Most memory one space may have: the node's memory less what the host and TurnPanel keep. */
  memoryMiB: z.number().int(),
  /** Largest data disk: the disk TurnPanel's data folder is on. */
  diskGiB: z.number().int(),
});

export const spacesCapacity = defineTool({
  name: "spaces.capacity",
  description:
    "What a node can give a new or resized space: its cores, memory and disk, what its spaces already have, what is left, the most one space may have, and the resource presets (`small`, `standard`, the default, and `large`).",
  input: z.object({
    nodeId: z.string().optional(),
    /** Leave this space out of what is already given, for resizing it; its sandbox is then the one sized. */
    spaceId: z.string().optional(),
    /** The sandbox a new space would get, for its default and limits; absent, the node's default sandbox. */
    sandbox: spaceSandbox.optional(),
  }),
  output: z.object({
    nodeId: z.string(),
    nodeName: z.string(),
    presets: z.array(
      z.object({
        id: spaceResourcePreset,
        label: z.string(),
        vcpus: z.number().int(),
        memoryMiB: z.number().int(),
        diskGiB: z.number().int(),
      }),
    ),
    /** Null when the node's machine isn't known here (another node of a cluster): the server then checks nothing. */
    host: z
      .object({
        cpus: z.number().int(),
        memoryMiB: z.number().int(),
        diskTotalGiB: z.number().int(),
        diskFreeGiB: z.number().int(),
        /** Memory kept for the host and TurnPanel: 4 GiB or 10%, whichever is larger (space-runtime.md section 4). */
        reservedMiB: z.number().int(),
      })
      .nullable(),
    /** What the node's other regular spaces (not archived) already have. */
    given: z.object({
      spaces: z.number().int(),
      vcpus: z.number().int(),
      memoryMiB: z.number().int(),
    }),
    /** The sandbox the presets and limits are for; a container's CPU and memory may also be left uncapped. */
    sandbox: spaceSandbox,
    /** What is left: vCPUs up to twice the cores, memory up to the budget. Null with no host. */
    free: z.object({ vcpus: z.number().int(), memoryMiB: z.number().int() }).nullable(),
    limits: spaceResourceLimits.nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});

export const spacesUpdate = defineTool({
  name: "spaces.update",
  description: "Rename a space, change its icon or its network policy.",
  input: z.object({
    name: z.string().min(1).max(80).optional(),
    icon: z.string().max(SPACE_ICON_MAX).nullable().optional(),
    networkPolicy: networkPolicy.optional(),
  }),
  output: space,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["name", "icon"],
});

export const spacesArchive = defineTool({
  name: "spaces.archive",
  description:
    "Archive a space: its VM stops and it leaves the rail. Its data is kept and it can be restored.",
  input: z.object({ restore: z.boolean().default(false) }),
  output: space,
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["restore"],
});

export const spaceMembersList = defineTool({
  name: "space.members.list",
  description: "List the people in a space and their roles.",
  input: z.object({}),
  output: z.object({ items: z.array(spaceMember) }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "space",
});

export const spaceMembersSet = defineTool({
  name: "space.members.set",
  description: "Add a person to a space, change their role in it, or remove them (role null).",
  input: z.object({ personId: z.string(), role: spaceRole.nullable() }),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["personId", "role"],
});

export const spaceResourcesSet = defineTool({
  name: "space.resources.set",
  description:
    "Change a space's vCPUs, memory, disk quota or whether its VM gets the node's GPU, by `preset` or by value (`cpu`, `memoryGb`, `diskGb`, or `vcpus`, `memoryMiB`, `diskGiB`). A container's CPU and memory can also be left uncapped (`capped: false`, all of the node's) or capped again; giving a CPU or memory value caps it. The space restarts to apply it. A disk can grow but not shrink, and more than the node has is refused. Only organization admins can change the GPU.",
  input: spaceResources.partial().extend(resourceChoice.shape),
  output: space,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["vcpus", "memoryMiB", "diskGiB", "gpu", "capped", "preset", "cpu", "memoryGb", "diskGb"],
});

export const spaceRestart = defineTool({
  name: "space.restart",
  description: "Restart the space's VM. Running turns get a stop request and 10 seconds first.",
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
});

export const spaceStop = defineTool({
  name: "space.stop",
  description:
    "Stop the space's VM. Running turns get a stop request first and become interrupted. The data stays; start the space again when it is needed.",
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
});

export const spaceStart = defineTool({
  name: "space.start",
  description:
    "Start the space's VM after it was stopped. Does nothing when it is already running. When this computer is still downloading the base image the space runs on, the space starts by itself once it is here (`waitingForImage`).",
  input: z.object({}),
  output: z.object({ ok: z.literal(true), waitingForImage: z.boolean().optional() }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
});

// ---- Shared host folders (space-runtime.md section 5) -------------------------------------------

export const hostFolder = z.object({
  id: z.string(),
  hostPath: z.string(),
  /** Where the VM sees it: /mnt/<mountName>. */
  mountName: z.string(),
  mode: z.enum(["ro", "rw"]),
  addedBy: z.string().nullable(),
  addedAt: z.string(),
});
export type HostFolder = z.infer<typeof hostFolder>;

export const spaceFoldersList = defineTool({
  name: "space.folders.list",
  description: "List the host folders shared into the space.",
  input: z.object({}),
  output: z.object({
    items: z.array(hostFolder),
    /**
     * False where the deployment closes the host (`host_access`, such as TurnPanel Cloud): no host folder can be
     * shared, and none is given to the space. Absent means true.
     */
    sharing: z.boolean().optional(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const spaceFoldersAdd = defineTool({
  name: "space.folders.add",
  description:
    "Share a folder of the host into the space at /mnt/<name>, read-only or read-write. The root and system folders are refused. The home folder, TurnPanel's data folder and the folders around them can be shared by an organization admin with acknowledgeRisk, since the space can then reach keys, TurnPanel's databases and other spaces' files. The space restarts to apply it.",
  input: z.object({
    hostPath: z.string().min(1),
    mountName: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Use lower-case letters, digits, - and _.")
      .optional(),
    mode: z.enum(["ro", "rw"]).default("ro"),
    /** Share a risky folder anyway (host.folders.list says what the risk is). */
    acknowledgeRisk: z.boolean().optional(),
  }),
  output: hostFolder,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["hostPath", "mountName", "mode"],
});

export const spaceFoldersRemove = defineTool({
  name: "space.folders.remove",
  description: "Stop sharing a host folder with the space. The space restarts to apply it.",
  input: z.object({ folderId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["folderId"],
});

export const hostDirectoryEntry = z.object({
  name: z.string(),
  path: z.string(),
  /** False for a folder `space.folders.add` would refuse; the person may still open it to look inside. */
  shareable: z.boolean(),
  /** What the space could reach through it, for a folder that needs `acknowledgeRisk` to share. */
  risk: z.string().optional(),
});

export const hostFoldersList = defineTool({
  name: "host.folders.list",
  annotations: { readOnlyHint: true },
  description:
    "List the sub-folders of a folder on the host computer, for choosing a folder to share. Names only, never file contents. Dot folders are hidden unless asked for, and system folders and TurnPanel's own data are left out. Without a path it starts in the home folder.",
  input: z.object({
    path: z.string().min(1).optional(),
    showHidden: z.boolean().default(false),
  }),
  output: z.object({
    /** The resolved real path that was listed. */
    path: z.string(),
    /** The folder above, or null at the top of the file system. */
    parent: z.string().nullable(),
    /** Whether the listed folder itself could be shared. */
    shareable: z.boolean(),
    /** Why the listed folder can't be shared, as a clause ("it is the root of the file system"), when it can't. */
    notShareable: z.string().optional(),
    /** What the space could reach through the listed folder, when sharing it needs `acknowledgeRisk`. */
    risk: z.string().optional(),
    /** Quick places: home, and on each OS the usual drives or mount folders. */
    roots: z.array(z.object({ label: z.string(), path: z.string() })),
    entries: z.array(hostDirectoryEntry),
    /** More folders exist than the list holds. */
    truncated: z.boolean(),
  }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["path"],
});

// ---- Space settings, deleting, image updates ----------------------------------------------------

/**
 * Where a new job starts when it names nothing else: a harness and that harness's model (a TurnPanel model for pi
 * and other harnesses that take any model, else one of the harness's own; null is the harness's own default).
 */
export const defaultHarnessModel = z.object({
  harness: z.string().min(1),
  model: z.string().min(1).nullable(),
  modelOptions: modelOptions.optional(),
});
export type DefaultHarnessModel = z.infer<typeof defaultHarnessModel>;

export const BACKGROUND_HARNESSES = HARNESS_CATALOGUE.map(({ id }) => id);
export const backgroundAgentChoice = defaultHarnessModel.extend({
  harness: z.enum(BACKGROUND_HARNESSES),
});
export const backgroundAgent = backgroundAgentChoice.extend({ personId: z.string() });
export type BackgroundAgent = z.infer<typeof backgroundAgent>;

/**
 * One harness agents in the space may start sub-agents on, and which of its models: "all" or the listed ids
 * (a TurnPanel model for pi and other harnesses that take any model, else the harness's own model ids).
 */
export const subAgentHarness = z.object({
  harness: z.string().min(1),
  models: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]),
});
export type SubAgentHarness = z.infer<typeof subAgentHarness>;

/** The allow list for sub-agents. Null is every installed harness and model (the default). */
export const subAgentAllowList = z.array(subAgentHarness).max(50);

export const spaceSettingsView = z.object({
  description: z.string().nullable(),
  /** Null: pi on its default model. */
  defaultHarnessModel: defaultHarnessModel.nullable(),
  /** Which harnesses and models agents may start sub-agents on. Null: any installed harness and model. */
  subagentHarnesses: subAgentAllowList.nullable(),
  fallbackModel: z.string().nullable(),
  backgroundModel: z.string().nullable(),
  backgroundAgent: backgroundAgent.nullable().optional(),
  /** Minutes a harness process may sit idle before it is stopped. */
  idleTimeoutMinutes: z.number().int().min(1),
  /** Minimum settling time after a sandbox restart, capped at ten minutes including readiness. */
  automationStartupGraceSeconds: z
    .number()
    .int()
    .min(0)
    .max(MAX_STARTUP_GRACE_SECONDS)
    .default(DEFAULT_STARTUP_GRACE_SECONDS),
  /** How many jobs may run at once in the space; 0 means no limit. */
  concurrentJobLimit: z.number().int().min(0),
  /** Parallel TurnPanel sub-jobs in this space; 0 means unlimited. */
  maxSubagents: z.number().int().min(0).default(0),
  /** The agent browser's raw DevTools tools (`browser.cdp`), off unless a space admin turns them on. */
  browserCdp: z.boolean(),
  /** Most tabs the space's browser keeps open (browser.md section 6). */
  browserMaxTabs: z.number().int().min(1).max(100),
  /**
   * A job whose account ran out and was switched (automatic switching, harnesses.md section 6) continues by itself
   * on the next account, or waits for usage when every one is out. On by default.
   */
  autoContinue: z.boolean(),
  /** How many times in a row a job continues by itself before it waits for a person. */
  autoContinueLimit: z.number().int().min(1).max(20),
  /**
   * Whether jobs may use a permission mode that acts without asking (Always allow, harnesses.md section 7). On by
   * default; the organization's setting can turn it off for every space.
   */
  alwaysAllow: z.boolean().default(true),
  /** The space this one was migrated from, with the report (space-migration.md §6). */
  migratedFrom: migratedFrom.nullable().optional(),
  /** The space this one was migrated to, while that space exists. */
  migratedTo: migratedTo.nullable().optional(),
});
export type SpaceSettingsView = z.infer<typeof spaceSettingsView>;

export const spaceSettingsGet = defineTool({
  name: "space.settings.get",
  description:
    "Read the space's settings: description, the default harness and model, the fallback and background model, idle timeout and the concurrent job limit.",
  input: z.object({}),
  output: spaceSettingsView,
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const spaceSettingsSet = defineTool({
  name: "space.settings.set",
  description: "Change the space's settings. Give only what changes; null clears a model or the description.",
  input: z.object({
    description: z.string().max(2000).nullable().optional(),
    defaultHarnessModel: defaultHarnessModel.nullable().optional(),
    subagentHarnesses: subAgentAllowList.nullable().optional(),
    fallbackModel: z.string().nullable().optional(),
    backgroundModel: z.string().nullable().optional(),
    backgroundAgent: backgroundAgentChoice.nullable().optional(),
    idleTimeoutMinutes: z.number().int().min(1).max(10080).optional(),
    automationStartupGraceSeconds: z.number().int().min(0).max(MAX_STARTUP_GRACE_SECONDS).optional(),
    concurrentJobLimit: z.number().int().min(0).max(100).optional(),
    maxSubagents: z.number().int().min(0).max(100).optional(),
    browserCdp: z.boolean().optional(),
    browserMaxTabs: z.number().int().min(1).max(100).optional(),
    autoContinue: z.boolean().optional(),
    autoContinueLimit: z.number().int().min(1).max(20).optional(),
    alwaysAllow: z.boolean().optional(),
  }),
  output: spaceSettingsView,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: [
    "defaultHarnessModel",
    "subagentHarnesses",
    "fallbackModel",
    "backgroundModel",
    "backgroundAgent",
    "idleTimeoutMinutes",
    "concurrentJobLimit",
    "maxSubagents",
    "browserCdp",
    "browserMaxTabs",
    "alwaysAllow",
  ],
});

export const spacesDelete = defineTool({
  name: "spaces.delete",
  description:
    "Delete a space for good: its VM is destroyed, then its data. Call once without a token to get a confirmation token and what will be lost, then again with the token. Export what you need first.",
  input: z.object({ confirmationToken: z.string().optional() }),
  output: z.object({
    deleted: z.boolean(),
    confirmationToken: z.string().nullable(),
    willDelete: z.string(),
    cleanup: z
      .object({
        nodeId: z.string(),
        sandbox: spaceSandbox.optional(),
        token: z.string(),
        warnings: z.array(z.string()),
      })
      .optional(),
  }),
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: [],
});

export const spacesRetryCleanup = defineTool({
  name: "spaces.retryCleanup",
  description: "Retry clean-up on the node that held a deleted space, using the receipt from spaces.delete.",
  input: z.object({
    spaceId: idOf("space"),
    nodeId: idOf("node"),
    sandbox: spaceSandbox.optional(),
    token: z.string(),
  }),
  output: z.object({ warnings: z.array(z.string()) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["spaceId", "nodeId"],
});

export const spaceImageUpdate = defineTool({
  name: "space.image.update",
  description:
    "Move the space to the newest base image on its node. The VM restarts on it with an empty system layer and the environment file is reapplied; the previous image is kept for a rollback.",
  input: z.object({ version: z.string().optional() }),
  output: z.object({ imageVersion: z.string(), previous: z.string().nullable(), rolledBack: z.boolean() }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["version"],
});
