import { z } from "zod";
import { machineSpecs } from "../machine.js";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Workspace settings, the tunnel add-on and the machine (config-and-air-gap.md, reaching.md, base-image.md).
 * Every tool here is for workspace admins in a signed-in session.
 */

const adminTool = { access: "workspace_admin", exposure: exposedTo("session"), scope: "workspace" } as const;

export const TITLE_BAR_COLOURS = [
  "default",
  "obsidian",
  "graphite",
  "slate",
  "stone",
  "espresso",
  "bronze",
  "midnight",
  "cobalt",
  "ocean",
  "lagoon",
  "aurora",
  "forest",
  "sage",
  "olive",
  "citrus",
  "amber",
  "sunset",
  "ember",
  "crimson",
  "rose",
  "berry",
  "plum",
  "lavender",
  "indigo",
] as const;
export const titleBarColour = z.enum(TITLE_BAR_COLOURS);
export type TitleBarColour = z.infer<typeof titleBarColour>;

export const HTTPS_MODES = ["off", "acme", "tailscale", "files"] as const;
export const UPDATE_POLICIES = ["manual", "notify", "window"] as const;

export const emailSettings = z.object({
  host: z.string().nullable(),
  port: z.number().int(),
  security: z.enum(["tls", "starttls"]),
  username: z.string().nullable(),
  from: z.string().nullable(),
  /** Whether a password is stored; the value is never shown. */
  passwordSet: z.boolean(),
  configured: z.boolean(),
});

/** The organization's name: what invitations and the invitation page call it. One machine or a whole cluster. */
export const organizationName = z.string().trim().min(1).max(80);

/** The biggest logo upload (screens.md section 7): the file's bytes, before base64. */
export const LOGO_MAX_BYTES = 512 * 1024;
/** The logo as a data URL: PNG, JPEG, WebP or SVG. The server checks the bytes, not this pattern alone. */
export const logoDataUrl = z
  .string()
  .max(Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 64)
  .regex(/^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/);

export const workspaceSettings = z.object({
  /** The organization's name (identity.md section 6): invitations say "Join <name>". */
  name: z.string(),
  titleBarColour: titleBarColour.default("default"),
  /** The organization's logo, `/api/sign-in/logo?v=<version>`; null when it has none. */
  logoUrl: z.string().nullable(),
  publicUrl: z.string().nullable(),
  email: emailSettings,
  https: z.object({
    mode: z.enum(HTTPS_MODES),
    /** The host of the public URL, the name the certificate covers. */
    domain: z.string().nullable(),
    acmeEmail: z.string().nullable(),
    certFile: z.string().nullable(),
    keyFile: z.string().nullable(),
    /**
     * This machine's public IP addresses, for the DNS record a domain needs (an A record for IPv4, AAAA for IPv6).
     * Empty behind NAT, where only the provider's console knows the public address.
     */
    addresses: z.array(z.string()),
    /** Whether Caddy serves the domain on ports 80 and 443 (reaching.md section 2), so both must be open. */
    front: z.boolean(),
    /** What the running certificate provider reports: the name it serves, expiry, the last problem. */
    status: z.object({
      domain: z.string().nullable(),
      notAfter: z.string().nullable(),
      lastError: z.string().nullable(),
      notes: z.array(z.string()),
    }),
  }),
  telemetry: z.object({
    enabled: z.boolean(),
    /** False when DO_NOT_TRACK, air-gapped mode or a build without a collector keeps it off. */
    sending: z.boolean(),
    reason: z.string().nullable(),
  }),
  updates: z.object({
    checks: z.boolean(),
    channel: z.enum(["stable", "beta", "nightly"]),
    policy: z.enum(UPDATE_POLICIES),
    /** For policy `window`: the local hour a maintenance window starts and how long it lasts. */
    window: z.object({ startHour: z.number().int().min(0).max(23), hours: z.number().int().min(1).max(12) }),
  }),
  airGap: z.boolean(),
  /** Who the workspace is set up for (editions.md section 0): only the setup wizard's words, order and defaults depend on it. */
  variant: z.enum(["personal", "server"]).default("server"),
  /** Whether people who linked a TurnPanel account may sign in with it (identity.md section 3.1). */
  signInWithTurnpanel: z.boolean(),
  /** Whether a correct password also needs a code sent by email (identity.md section 3.2). */
  emailSecondFactor: z.boolean(),
  /**
   * Why that code can't be emailed now (no email set up, or a mail bridge that doesn't send codes), or null when it
   * can. While it isn't null nobody is asked for a code, whatever `emailSecondFactor` says.
   */
  emailSecondFactorUnavailable: z.string().nullable(),
  /** Whether jobs may use a permission mode that acts without asking (Always allow, harnesses.md section 7). */
  alwaysAllow: z.boolean(),
  /** Whether organization admins may have a Director (`director`, director.md section 1). */
  director: z.boolean(),
  /** Whether people may share a port forward on their local network (vm-networking.md section 5a). */
  lanSharing: z.boolean(),
  internalAllow: z.array(z.string()),
  allowedAddresses: z.array(z.string()),
  /** Setting keys (as in the config file, e.g. `smtp_host`) the server's configuration manages: shown read-only. */
  managed: z.array(z.object({ key: z.string(), source: z.enum(["env", "file"]) })),
  /**
   * The variant chosen in Settings > Developer over the one the server's configuration sets (screens.md section
   * 7.1), with what the configuration says. Null when there is none.
   */
  variantOverride: z
    .object({
      variant: z.enum(["personal", "server"]).default("server"),
      configured: z.enum(["personal", "server"]),
    })
    .nullable()
    .default(null),
});
export type WorkspaceSettings = z.infer<typeof workspaceSettings>;

export const settingsGet = defineTool({
  name: "settings.get",
  annotations: { readOnlyHint: true },
  description:
    "Read the organization settings: email, HTTPS, telemetry, update policy, air-gapped mode and the allow lists. Values the server's configuration manages are listed in `managed` and can't be changed here.",
  input: z.object({}),
  output: workspaceSettings,
  ...adminTool,
  director: "allow",
});

export const settingsSet = defineTool({
  name: "settings.set",
  description:
    "Change organization settings. Give only the groups to change. Settings managed by the server's configuration are refused. HTTPS changes restart the certificate provider. Air-gapped mode has its own tool.",
  input: z.object({
    /** Renames the organization. */
    name: organizationName.optional(),
    titleBarColour: titleBarColour.optional(),
    email: z
      .object({
        host: z.string().min(1),
        port: z.number().int().min(1).max(65535).default(587),
        security: z.enum(["tls", "starttls"]).default("starttls"),
        username: z.string().optional(),
        /** Omitted keeps the stored password. */
        password: z.string().optional(),
        from: z.string().min(3),
      })
      .nullable()
      .optional(),
    https: z
      .object({
        mode: z.enum(HTTPS_MODES),
        domain: z.string().min(3).optional(),
        acmeEmail: z.email().optional(),
        certFile: z.string().optional(),
        keyFile: z.string().optional(),
      })
      .optional(),
    telemetry: z.object({ enabled: z.boolean() }).optional(),
    signInWithTurnpanel: z.boolean().optional(),
    emailSecondFactor: z.boolean().optional(),
    alwaysAllow: z.boolean().optional(),
    director: z.boolean().optional(),
    lanSharing: z.boolean().optional(),
    variant: z.enum(["personal", "server"]).optional(),
    /** Developer mode only: a variant over the configuration's, or null to go back to it. Only while it is managed. */
    variantOverride: z.enum(["personal", "server"]).nullable().optional(),
    updates: z
      .object({
        checks: z.boolean().optional(),
        channel: z.enum(["stable", "beta", "nightly"]).optional(),
        policy: z.enum(UPDATE_POLICIES).optional(),
        window: z
          .object({ startHour: z.number().int().min(0).max(23), hours: z.number().int().min(1).max(12) })
          .optional(),
      })
      .optional(),
    internalAllow: z.array(z.string().min(1)).optional(),
    allowedAddresses: z.array(z.string().min(1)).optional(),
  }),
  output: workspaceSettings,
  ...adminTool,
  director: "confirm",
});

export const settingsSetLogo = defineTool({
  name: "settings.setLogo",
  description:
    "Set or remove the organization's logo. The logo is a PNG, JPEG, WebP or SVG of up to 512 KiB as a data URL; null removes it. It shows in the space panel, on the sign-in and invitation pages and as the browser's tab icon.",
  input: z.object({ image: logoDataUrl.nullable() }),
  output: z.object({ logoUrl: z.string().nullable() }),
  ...adminTool,
  auditInput: [],
  director: "allow",
});

export const settingsAirGap = defineTool({
  name: "settings.airGap",
  description:
    "Turn air-gapped mode on or off. On: every outside call stops and every space goes offline for outside hosts. Off needs `confirm: true`, a second confirmation after the first call explained what changes.",
  input: z.object({ enabled: z.boolean(), confirm: z.boolean().default(false) }),
  output: z.object({ airGap: z.boolean(), managedByConfig: z.boolean() }),
  ...adminTool,
  auditInput: ["enabled"],
  director: "confirm",
});

export const settingsTestEmail = defineTool({
  name: "settings.testEmail",
  description: "Send a test email with the saved SMTP settings and report the server's actual reply.",
  input: z.object({ to: z.email() }),
  output: z.object({ ok: z.boolean(), reply: z.string(), error: z.string().nullable() }),
  ...adminTool,
  sink: true,
  auditInput: [],
  director: "allow",
});

export const telemetryEvent = z.object({ name: z.string(), properties: z.record(z.string(), z.unknown()) });
export type TelemetryEvent = z.infer<typeof telemetryEvent>;

/** An event sent when something happens: what sets it off and what each of its properties holds. */
export const telemetryActionEvent = z.object({
  name: z.string(),
  when: z.string(),
  properties: z.record(z.string(), z.string()),
});
export type TelemetryActionEvent = z.infer<typeof telemetryActionEvent>;

/** What goes around the events in every batch, besides a random installation id and each event's time. */
export const telemetryEnvelope = z.object({
  build: z.object({ version: z.string(), edition: z.string(), os: z.string(), arch: z.string() }),
  /** Where batches go: TurnPanel (through the add-on), the deployment's own collector, or nowhere (no add-on). */
  destination: z.enum(["turnpanel", "collector", "none"]),
  /** Batches carry the connected account's token, so they are not anonymous. The token is never shown. */
  accountLinked: z.boolean(),
});
export type TelemetryEnvelope = z.infer<typeof telemetryEnvelope>;

export const settingsTelemetryPreview = defineTool({
  name: "settings.telemetryPreview",
  description:
    "Show what telemetry would send: the organization details as they are now, the events that follow actions, and what goes around them. Installed harnesses are those in spaces this node hosts, not on other nodes. Nothing is sent.",
  input: z.object({}),
  output: z.object({
    events: z.array(telemetryEvent),
    onAction: z.array(telemetryActionEvent),
    envelope: telemetryEnvelope,
    neverSent: z.array(z.string()),
  }),
  ...adminTool,
  director: "allow",
});

// ---- The tunnel add-on (reaching.md section 4) ---------------------------------------------------

export const tunnelStatusView = z.object({
  /** An admin, or the server's configuration (`tunnel`), turned the tunnel on. */
  enabled: z.boolean(),
  /** Whether it can be turned on here (a connected account, the add-on, not air-gapped), with the reason when not. */
  available: z.boolean(),
  reason: z.string().nullable(),
  /** The add-on binary: downloaded and verified on this node. */
  installed: z.boolean(),
  version: z.string().nullable(),
  /** This node is the front door, so it is the one running the add-on. */
  frontDoor: z.boolean(),
  state: z.enum(["off", "downloading", "starting", "connected", "disconnected", "error", "not_front_door"]),
  address: z.string().nullable(),
  lastError: z.string().nullable(),
  /** The server's configuration turns it on or off (`tunnel`), so the switch is read-only. */
  managed: z.boolean().optional(),
  /**
   * The name the account's address is held under (the first label of `address`), or null before one is claimed. Added
   * 2026-11-12 with free addresses; absent from an older server.
   */
  name: z.string().nullable().optional(),
  /** Whether the name can be claimed, changed or released here: false when the deployment gives the licence (Cloud). */
  nameEditable: z.boolean().optional(),
  /** A free-looking name to offer before one is claimed, from the organization's name. */
  suggestedName: z.string().nullable().optional(),
  /** The organization's own domain the tunnel serves, when one is paid for and active: the public address then. */
  domain: z.string().nullable().optional(),
});
export type TunnelStatus = z.infer<typeof tunnelStatusView>;

export const tunnelStatus = defineTool({
  name: "tunnel.status",
  annotations: { readOnlyHint: true },
  description: "Whether the tunnel add-on is on, connected, and its address.",
  input: z.object({}),
  output: tunnelStatusView,
  ...adminTool,
  director: "allow",
});

export const tunnelEnable = defineTool({
  name: "tunnel.enable",
  description:
    "Turn the tunnel add-on on: gets the licence from the connected account and starts the tunnel on the front door. The address needs a name first (tunnel.claim).",
  input: z.object({}),
  output: tunnelStatusView,
  ...adminTool,
  needsOutside: true,
  director: "confirm",
});

const tunnelName = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, "A name is at least 3 characters.")
  .max(63, "A name is at most 63 characters.")
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
    "Only lowercase letters, digits and hyphens, not at either end.",
  );

export const tunnelCheckName = defineTool({
  name: "tunnel.checkName",
  description:
    "Whether a name is free for this organization's tunnel address, and the address it would make, or why not.",
  input: z.object({ name: z.string().max(80) }),
  output: z.object({
    name: z.string(),
    hostname: z.string().nullable(),
    available: z.boolean(),
    reason: z.string().nullable(),
  }),
  ...adminTool,
  needsOutside: true,
  director: "allow",
});

export const tunnelClaim = defineTool({
  name: "tunnel.claim",
  description:
    "Claim a name for this organization's tunnel address, included in the account's remote-access machine allowance, and turn the tunnel on.",
  input: z.object({ name: tunnelName }),
  output: tunnelStatusView,
  ...adminTool,
  needsOutside: true,
  auditInput: ["name"],
  director: "confirm",
});

export const tunnelRename = defineTool({
  name: "tunnel.rename",
  description:
    "Change the name of this organization's tunnel address. The old address stops working at once and anyone may claim it.",
  input: z.object({ name: tunnelName }),
  output: tunnelStatusView,
  ...adminTool,
  needsOutside: true,
  auditInput: ["name"],
  director: "confirm",
});

export const tunnelRelease = defineTool({
  name: "tunnel.release",
  description:
    "Release this organization's tunnel address and turn the tunnel off. Anyone may claim the name afterwards.",
  input: z.object({}),
  output: tunnelStatusView,
  ...adminTool,
  needsOutside: true,
  director: "confirm",
});

const tunnelDomain = z.object({
  hostname: z.string(),
  /** What the domain must be CNAMEd to: the tunnel's address. */
  target: z.string().nullable(),
  paid: z.boolean(),
  state: z.enum(["awaiting_payment", "pending", "active", "failed"]),
  /** The records to set at the domain's DNS provider. */
  records: z.array(z.object({ type: z.string(), name: z.string(), value: z.string() })),
  error: z.string().nullable(),
  createdAt: z.number(),
});
const tunnelDomainsView = z.object({
  domains: z.array(tunnelDomain),
  /** Where to pay for them, $1 a month each: a page on TurnPanel's site, from the add-on. */
  payUrl: z.string(),
});

export const tunnelDomainsList = defineTool({
  name: "tunnel.domains.list",
  annotations: { readOnlyHint: true },
  description:
    "This organization's own domains for the tunnel's address: each one's state, the DNS records to set, and where to pay for them ($1 a month each).",
  input: z.object({}),
  output: tunnelDomainsView,
  ...adminTool,
  needsOutside: true,
  director: "allow",
});

export const tunnelDomainsAdd = defineTool({
  name: "tunnel.domains.add",
  description:
    "Add one of the organization's own domains (such as app.example.com) to the tunnel's address. It works once it is CNAMEd to the address and paid for.",
  input: z.object({ hostname: z.string().trim().toLowerCase().min(4).max(253) }),
  output: tunnelDomainsView,
  ...adminTool,
  needsOutside: true,
  auditInput: ["hostname"],
  director: "confirm",
});

export const tunnelDomainsRemove = defineTool({
  name: "tunnel.domains.remove",
  description: "Remove one of the organization's own domains from the tunnel. Its payment ends with it.",
  input: z.object({ hostname: z.string().trim().toLowerCase().min(4).max(253) }),
  output: tunnelDomainsView,
  ...adminTool,
  needsOutside: true,
  auditInput: ["hostname"],
  director: "confirm",
});

export const tunnelDisable = defineTool({
  name: "tunnel.disable",
  description: "Turn the tunnel add-on off and stop it everywhere.",
  input: z.object({}),
  output: tunnelStatusView,
  ...adminTool,
  director: "confirm",
});

// ---- The public address (reaching.md section 3.1) -----------------------------------------------

const addressOption = z.object({
  /** Where people reach this workspace, with no trailing slash. */
  url: z.string(),
  /** Your own domain, the tunnel, or this computer's local address. */
  source: z.enum(["domain", "tunnel", "local"]),
});
export const reachingAddressView = addressOption.extend({
  options: z.array(addressOption),
});
export type ReachingAddress = z.infer<typeof reachingAddressView>;

export const reachingAddress = defineTool({
  name: "reaching.address",
  description:
    "The primary address people reach this organization at and the available choices. Use the primary address for links you share.",
  input: z.object({}),
  output: reachingAddressView,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const reachingSetAddress = defineTool({
  name: "reaching.setAddress",
  description: "Choose the organization's primary address from the available addresses.",
  input: z.object({ url: z.url() }),
  output: reachingAddressView,
  ...adminTool,
  director: "confirm",
});

// ---- This machine and the base image -----------------------------------------------------------

export const diskEncryption = z.object({
  /** `unknown` when this OS gives no way to tell without administrator rights. */
  state: z.enum(["on", "off", "unknown"]),
  /** How to turn it on, for this OS, in words. */
  howToEnable: z.string(),
});

export const machineView = z.object({
  containerNode: z.string().optional(),
  /**
   * Who this organization is set up for (editions.md section 0). Personal is one person with no accounts: in on this
   * computer, and from other devices only through Sign in with TurnPanel on a paid plan.
   */
  variant: z.enum(["personal", "server"]).default("server"),
  /**
   * The website's pages for TurnPanel Server and TurnPanel Cloud, which Personal's People pages point to. Null in a
   * build from source, which knows no TurnPanel address (official builds set it, config-and-air-gap.md section 2).
   */
  teamLinks: z.object({ server: z.string(), cloud: z.string() }).nullable(),
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.string(),
  vms: z.object({
    available: z.boolean(),
    reason: z.string().nullable(),
    howToFix: z.string().nullable(),
    /** Whether a space's VM can be given this machine's GPU (space-runtime.md section 4). */
    gpu: z.boolean(),
  }),
  /** Container spaces (space-runtime.md section 9): Linux and TurnPanel Server only. */
  containers: z.object({
    available: z.boolean(),
    reason: z.string().nullable(),
    howToFix: z.string().nullable(),
    /** Whether a container gets its vCPU and memory limits here (the service's cgroup is delegated to it). */
    limits: z.boolean(),
  }),
  memory: z.object({ totalMiB: z.number().int(), freeMiB: z.number().int() }),
  cpus: z.number().int(),
  gpu: z.object({ name: z.string().nullable(), memoryMiB: z.number().int().nullable() }),
  disk: z.object({ dataDir: z.string(), freeGiB: z.number(), totalGiB: z.number() }),
  diskEncryption,
  baseImage: z.object({
    /** The version new spaces boot, or null when none is on this node yet. */
    current: z.string().nullable(),
    /** Versions kept in <data>/images/. */
    kept: z.array(z.string()),
    /** The published version when it is newer than every version on this node; null when none, unchecked or air-gapped. */
    available: z.string().nullable(),
    /** Why a download is unavailable now (air-gapped, no VMs); null when it can start. */
    downloadUnavailable: z.string().nullable(),
    download: z.object({
      state: z.enum(["idle", "downloading", "verifying", "done", "failed"]),
      version: z.string().nullable(),
      receivedBytes: z.number().int(),
      totalBytes: z.number().int().nullable(),
      error: z.string().nullable(),
      /**
       * Why a failed download failed, for the words around it: the network (TurnPanel tries again by itself), the
       * disk (not enough free space), or anything else. Absent unless `state` is failed.
       */
      reason: z.enum(["network", "disk", "other"]).optional(),
    }),
  }),
  /**
   * The machine is looked after by whoever runs the computer, not by the organization's admins: the system
   * extension install (`TURNPANEL_INSTALL=sysext`, such as a TurnPanel Cloud computer) or a base image file the
   * configuration gives (`base_image`). The setup wizard leaves its machine page out then (screens.md section 3.2).
   */
  managed: z.boolean().optional(),
  /**
   * Whether people may work on the host itself: Computer and local spaces (`host_access`, config-and-air-gap.md
   * section 1). False on a computer whose deployment closes the host, such as TurnPanel Cloud: new spaces then run only
   * in a sandbox, and the create dialogs offer no "Computer". Absent means true.
   */
  hostAccess: z.boolean().optional(),
});
export type MachineView = z.infer<typeof machineView>;

export const machineGet = defineTool({
  name: "machine.get",
  annotations: { readOnlyHint: true },
  description:
    "What this machine can run: the organization's variant (personal or server), whether local models fit, VM support with the reason when missing, memory, GPU, disk space, whether disk encryption is on (with how to turn it on) and the state of the base image.",
  input: z.object({}),
  output: machineView,
  ...adminTool,
  director: "allow",
});

/** Live readings of this node, for the right sidebar's widgets and its folded strip. */
export const vitalsView = z.object({
  specs: machineSpecs.optional(),
  workDisk: z.object({ usedBytes: z.number(), totalBytes: z.number() }).optional(),
  cpu: z.object({
    usagePct: z.number(),
    cores: z.number().int(),
    /** Null when the OS reports no clock speed (Apple silicon). */
    speedGHz: z.number().nullable(),
  }),
  ram: z.object({ usedBytes: z.number(), totalBytes: z.number() }),
  /** Null when there is no GPU. A GPU with no utilisation source has `usagePct: null`, and the UI draws no gauge. */
  gpu: z
    .object({
      name: z.string(),
      usagePct: z.number().nullable(),
      vramUsedBytes: z.number().nullable(),
      vramTotalBytes: z.number().nullable(),
      temperatureC: z.number().nullable(),
    })
    .nullable(),
  /** The disk holding the data folder. */
  disk: z.object({ usedBytes: z.number(), totalBytes: z.number() }),
  sampledAt: z.string(),
});
export type VitalsView = z.infer<typeof vitalsView>;

export const machineVitals = defineTool({
  name: "machine.vitals",
  description:
    "Live CPU, memory, GPU (utilisation and video memory where the machine reports them) and data-disk use of this node. Cheap to poll every few seconds; the server samples at most about once a second.",
  input: z.object({}),
  output: vitalsView,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const baseImageDownload = defineTool({
  name: "baseImage.download",
  description:
    "Download the current base image for this node (signature and hash checked) into <data>/images/. Progress arrives on the `workspace:image` topic. Air-gapped installs import the file instead.",
  input: z.object({ version: z.string().optional() }),
  output: machineView.shape.baseImage.shape.download,
  ...adminTool,
  needsOutside: true,
  auditInput: ["version"],
  director: "confirm",
});

/** `workspace:image`: base image download progress. */
export const imageProgressEvent = machineView.shape.baseImage.shape.download;
export type ImageProgressEvent = z.infer<typeof imageProgressEvent>;

export const hostedAccessView = z.object({
  /** `all`, or the ids of the spaces that may use TurnPanel-hosted models. */
  allowedSpaces: z.union([z.literal("all"), z.array(z.string())]),
});

export const hostedAccessGet = defineTool({
  name: "models.hostedAccessGet",
  description: "Which spaces may use TurnPanel-hosted models.",
  input: z.object({}),
  output: hostedAccessView,
  ...adminTool,
  director: "allow",
});

export const hostedAccessSet = defineTool({
  name: "models.hostedAccessSet",
  description: "Choose which spaces may use TurnPanel-hosted models: all, or a list of space ids.",
  input: hostedAccessView,
  output: hostedAccessView,
  ...adminTool,
  auditInput: ["allowedSpaces"],
  director: "allow",
});

/**
 * This server's own update (distribution.md §4.2): the newest version on the release channel and whether this
 * install can put it in place from the browser. Only a Linux install from the tarball can (`install.sh --system` or
 * `--user`); the desktop app updates through its own updater, Docker through a new image.
 */
export const combinedUpdateRun = z.object({
  id: z.string(),
  spaceId: z.string(),
  version: z.string(),
  imageVersion: z.string(),
  previousImage: z.string(),
  state: z.enum(["server", "image", "applying", "failed", "done"]),
  failedStep: z.enum(["server", "image", "applying"]).optional(),
  message: z.string().nullable(),
  at: z.string(),
});
export type CombinedUpdateRun = z.infer<typeof combinedUpdateRun>;
export const serverUpdateView = z.object({
  combined: combinedUpdateRun.nullable().optional(),
  current: z.string(),
  channel: z.enum(["stable", "beta", "nightly"]),
  /** Whether checks can be made at all, and if not why: switched off, air-gapped, or a build with no channel. */
  checks: z.enum(["on", "switched_off", "air_gap", "not_configured"]),
  /** The newest version found, or null when this is the newest (or nothing has been checked yet). */
  available: z
    .object({ version: z.string(), notes: z.string().nullable(), publishedAt: z.string().nullable() })
    .nullable(),
  checkedAt: z.string().nullable(),
  /** The last check's failure, in words. */
  checkError: z.string().nullable(),
  /** How this install updates: from here (`server`), its own app (`desktop`), a new image (`docker`), or by hand. */
  how: z.enum(["server", "desktop", "docker", "manual"]),
  /** What updating takes when it isn't from here, in one sentence. */
  howTo: z.string().nullable(),
  /** An update in progress or the last one's outcome; null when none was started. */
  progress: z
    .object({
      state: z.enum(["requested", "downloading", "installing", "failed", "done"]),
      version: z.string(),
      message: z.string().nullable(),
      at: z.string(),
    })
    .nullable(),
});
export type ServerUpdateView = z.infer<typeof serverUpdateView>;

export const serverUpdateStatus = defineTool({
  name: "server.updateStatus",
  description:
    "This server's version, the newest on its release channel from the last check, how this install updates and any update in progress.",
  input: z.object({}),
  output: serverUpdateView,
  ...adminTool,
  director: "allow",
});

export const serverCheckUpdate = defineTool({
  name: "server.checkUpdate",
  description: "Ask the release channel now whether a newer version of this server is out.",
  input: z.object({}),
  output: serverUpdateView,
  ...adminTool,
  needsOutside: true,
  director: "allow",
});

export const serverUpdate = defineTool({
  name: "server.update",
  description:
    "Download the newest version from the release channel, check it, install it and restart the server. Space VMs keep running; the web UI reconnects when the server is back. Only a Linux install can do this from here.",
  input: z.object({ version: z.string().min(1).max(64) }),
  output: serverUpdateView,
  ...adminTool,
  needsOutside: true,
  auditInput: ["version"],
  director: "confirm",
});

export const serverUpdateSpace = defineTool({
  name: "server.updateSpace",
  description:
    "Update TurnPanel, download its pinned base image after the server restarts, and apply it to one regular space on this node. Track all steps with server.updateStatus. Running jobs in the space are interrupted for its restart.",
  input: z.object({ spaceId: z.string().min(1).max(80) }),
  output: combinedUpdateRun,
  ...adminTool,
  needsOutside: true,
  auditInput: ["spaceId"],
  director: "confirm",
});
