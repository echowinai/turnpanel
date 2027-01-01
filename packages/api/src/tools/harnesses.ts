import { z } from "zod";
import {
  HARNESS_MODEL_SOURCES,
  harnessCapabilities,
  harnessModel,
  harnessPermissionMode,
  isAlwaysAllow,
} from "../harnesses.js";
import { idOf } from "../ids.js";
import { defineTool, exposedTo } from "../tool.js";

/**
 * A person's sign-in state for one harness (harnesses.md §6). For most harnesses it is the person's in every space
 * (`accountScope: "person"`); Cursor's is per space. Status only: no credentials.
 */
export const HARNESS_LOGIN_STATES = ["signed_in", "signed_out", "pending", "unknown"] as const;
export const harnessLoginState = z.enum(HARNESS_LOGIN_STATES);
export type HarnessLoginState = z.infer<typeof harnessLoginState>;

export const harnessMemberLogin = z.object({
  personId: z.string(),
  state: harnessLoginState,
  /** The account the harness reports (an email), shown only to the person it belongs to. */
  accountLabel: z.string().nullable(),
  checkedAt: z.string().nullable(),
});

/**
 * Whether the installed harness runs (harnesses.md §6, "Repair"). `broken` comes from a check that failed or from a
 * job it didn't start for; `ok` from a check or a start that worked; `unchecked` until either happens.
 */
export const harnessHealth = z.object({
  state: z.enum(["ok", "broken", "unchecked"]),
  /** What failed, in the harness's own words, when broken. */
  problem: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
export type HarnessHealth = z.infer<typeof harnessHealth>;

/**
 * Which releases a space installs of a harness (harnesses.md §6, "Release channel"). `pinned`: the version this
 * TurnPanel pins and tests (the default). `latest`: the newest release, with the newest release of its ACP package,
 * which TurnPanel hasn't tested. Only harnesses installed with npm offer `latest`.
 */
export const HARNESS_CHANNELS = ["pinned", "latest"] as const;
export const harnessChannel = z.enum(HARNESS_CHANNELS);
export type HarnessChannel = z.infer<typeof harnessChannel>;

/** One row of the Tools page. */
export const harnessInfo = z.object({
  id: z.string(),
  label: z.string(),
  adapter: z.string(),
  builtIn: z.boolean(),
  installed: z.boolean(),
  /** The version the harness reports, when installed. */
  version: z.string().nullable(),
  /** The version the catalogue pins; installing or updating moves to it on the pinned channel. */
  pinnedVersion: z.string().nullable(),
  /** The release channel this space installs the harness from. */
  channel: harnessChannel,
  /** Whether the harness offers the latest channel (installed with npm). */
  offersLatest: z.boolean(),
  /**
   * On the latest channel, the newest release found and, where it has one, its ACP package's; null when it can't be
   * looked up (air-gapped, the registry switched off or not answering), or on the pinned channel.
   */
  latestVersion: z.string().nullable(),
  latestAcpVersion: z.string().nullable(),
  /** Installing or updating would change the installed version: the harness's or its ACP package's. */
  updateAvailable: z.boolean(),
  health: harnessHealth,
  installedAt: z.string().nullable(),
  installedBy: z.string().nullable(),
  loginFlow: z.string(),
  /** `person`: one sign-in counts in every space; `space`: the person signs in to it in each space. */
  accountScope: z.enum(["person", "space"]),
  permissionModes: z.array(harnessPermissionMode),
  /** The mode this space starts the harness in. */
  permissionMode: z.string(),
  capabilities: harnessCapabilities,
  /** Every member's state for an admin; only the caller's own otherwise. */
  logins: z.array(harnessMemberLogin),
});
export type HarnessInfo = z.infer<typeof harnessInfo>;

const harnessId = z.string().min(1).max(40);

export const harnessesList = defineTool({
  name: "harnesses.list",
  description:
    "List the harnesses TurnPanel supports: which are installed in this space (with version), which has an update, the permission mode each starts in, and whether each member is signed in.",
  input: z.object({}),
  output: z.object({ items: z.array(harnessInfo) }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const harnessesInstall = defineTool({
  name: "harnesses.install",
  description:
    "Install a harness into this space's data disk at the version the catalogue pins. It stays installed across image updates. Takes a minute or two.",
  input: z.object({ harness: harnessId }),
  output: harnessInfo,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  needsOutside: true,
  auditInput: ["harness"],
});

export const harnessesUpdate = defineTool({
  name: "harnesses.update",
  description:
    "Move an installed harness to the version its release channel names: the version the catalogue now pins, or on the latest channel its newest release. Running jobs keep the old one until they restart.",
  input: z.object({ harness: harnessId }),
  output: harnessInfo,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  needsOutside: true,
  auditInput: ["harness"],
});

export const harnessesSetChannel = defineTool({
  name: "harnesses.setChannel",
  description:
    "Choose whether this space installs a harness at the version TurnPanel pins and tests (pinned) or at its newest release, with the newest release of its ACP package (latest, untested). Only harnesses installed with npm offer latest. Takes effect at the next update; switching back to pinned offers the pinned version as an update.",
  input: z.object({ harness: harnessId, channel: harnessChannel }),
  output: harnessInfo,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["harness", "channel"],
});

export const harnessesCheck = defineTool({
  name: "harnesses.check",
  description:
    "Run an installed harness's version check now, to see whether it still runs in this space. A broken one says what failed; reinstalling it repairs it.",
  input: z.object({ harness: harnessId }),
  output: harnessInfo,
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["harness"],
});

export const harnessesReinstall = defineTool({
  name: "harnesses.reinstall",
  description:
    "Repair a harness in this space: delete its install folder and install it again from scratch, at the version the catalogue pins (or the vendor's latest, for a vendor script). Members' sign-ins stay. Takes a minute or two.",
  input: z.object({ harness: harnessId }),
  output: harnessInfo,
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  needsOutside: true,
  auditInput: ["harness"],
});

export const harnessesRemove = defineTool({
  name: "harnesses.remove",
  description:
    "Remove a harness from this space. Members' sign-ins stay until they sign out. Jobs that use it can't be resumed until it is installed again.",
  input: z.object({ harness: harnessId }),
  output: z.object({ removed: z.literal(true) }),
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["harness"],
});

export const harnessLoginStart = z.object({
  loginId: z.string(),
  flow: z.string(),
  /** Where to sign in. */
  url: z.string().nullable(),
  /** The code to enter there, for device-code flows. */
  userCode: z.string().nullable(),
  /** One plain sentence telling the person what to do next. */
  instructions: z.string(),
  expiresAt: z.string().nullable(),
  /** For local-callback flows: the loopback port the harness listens on, forwarded to this node's loopback when the browser is on the node. */
  callbackPort: z.number().int().nullable().optional(),
  /** For local-callback flows: whether the redirect reaches the harness from where this browser is (it was forwarded). False means `instructions` says why not. */
  callbackReachable: z.boolean().optional(),
  /** Set when finishing a copy-code flow: signed_in, pending (the code wasn't accepted, paste again) or signed_out (the attempt ended). */
  state: harnessLoginState.optional(),
});

export const harnessesLogin = defineTool({
  name: "harnesses.login",
  description:
    "Start your sign-in to a harness, run as your own user in this space. Returns a link and, for device-code flows, a code to enter there. For copy-code flows, call again with the loginId and the code the harness showed you. TurnPanel keeps the sign-in for you, so it counts in every space (except Cursor's, which stays in this space). With newAccount the sign-in is added as another account and put in use, keeping the one before.",
  input: z.object({
    harness: harnessId,
    /** Set together with `code` to finish a copy-code flow. */
    loginId: z.string().optional(),
    code: z.string().min(1).max(2000).optional(),
    /** Add the account this sign-in makes beside the one in use, rather than replacing it (accounts.list). */
    newAccount: z.boolean().optional(),
  }),
  output: harnessLoginStart,
  access: "self",
  director: "never",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["harness"],
});

export const harnessesLoginStatus = defineTool({
  name: "harnesses.loginStatus",
  description:
    "Check your sign-in to a harness, from this space. Pass the loginId from harnesses.login to see whether that attempt finished.",
  input: z.object({ harness: harnessId, loginId: z.string().optional() }),
  output: z.object({
    state: harnessLoginState,
    accountLabel: z.string().nullable(),
    checkedAt: z.string(),
    /** Set when a login attempt failed or expired, saying what to do. */
    message: z.string().nullable(),
  }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["harness"],
});

export const harnessesLogout = defineTool({
  name: "harnesses.logout",
  description:
    "Sign out of a harness: TurnPanel forgets the sign-in it keeps for you, in every space. An organization admin can remove another person's (never see it). For a harness signed in per space (Cursor), name the space.",
  input: z.object({
    harness: harnessId,
    /** Another person's sign-in (workspace admins only); omit for your own. */
    personId: z.string().optional(),
    /** For a harness signed in per space: the space to sign out of. */
    spaceId: z.string().optional(),
  }),
  output: z.object({ signedOut: z.literal(true) }),
  access: "self",
  director: "confirm",
  accessFor: (input) => (input.personId ? "workspace_admin" : "self"),
  exposure: exposedTo("session"),
  scope: "workspace",
  spaceFrom: (input) => input.spaceId,
  auditInput: ["harness", "personId", "spaceId"],
});

/** One of a person's harness accounts, as the Accounts list shows it. Never a credential. */
export const harnessAccount = z.object({
  harness: z.string(),
  label: z.string(),
  loginFlow: z.string(),
  accountScope: z.enum(["person", "space"]),
  state: harnessLoginState,
  /** Shown only to the person it belongs to. */
  accountLabel: z.string().nullable(),
  /** `api_key` when the person uses a provider's API key (saved for every space) rather than a sign-in. */
  method: z.enum(["sign_in", "api_key"]).nullable(),
  checkedAt: z.string().nullable(),
  signedInAt: z.string().nullable(),
  /** A space the person can open where the harness is installed, to run its sign-in in; null when there is none. */
  signInSpace: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type HarnessAccount = z.infer<typeof harnessAccount>;

export const harnessesAccounts = defineTool({
  name: "harnesses.accounts",
  description:
    "List your harness accounts: which harnesses you are signed in to (for every space), as whom, and where you can sign in. An organization admin can list another person's, without account names.",
  input: z.object({ personId: z.string().optional() }),
  output: z.object({ items: z.array(harnessAccount) }),
  access: "self",
  director: "allow",
  accessFor: (input) => (input.personId ? "workspace_admin" : "self"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

export const harnessesSetPermissionMode = defineTool({
  name: "harnesses.setPermissionMode",
  description:
    "Choose the permission mode a harness starts in for this space, such as Claude Code's accept-edits or Codex's untrusted. Applies to jobs started afterwards; each change is recorded in the audit log.",
  input: z.object({ harness: harnessId, mode: z.string().min(1).max(40) }),
  output: z.object({ harness: z.string(), mode: z.string(), previous: z.string() }),
  access: "space_admin",
  director: (input) => (isAlwaysAllow(input.harness, input.mode) ? "confirm" : "allow"),
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["harness", "mode"],
});

export const harnessesModels = defineTool({
  name: "harnesses.models",
  description:
    "List a harness's own models in this space, with the options each takes (such as effort), for harnesses that choose their own models (capabilities.anyModel false). Pi uses TurnPanel's models: use models.list for it.",
  input: z.object({ harness: harnessId }),
  output: z.object({
    harness: z.string(),
    items: z.array(harnessModel),
    /** The id of the model a new job starts on. */
    defaultModel: z.string().nullable(),
    source: z.enum(HARNESS_MODEL_SOURCES),
    /** One plain sentence about the list, such as why it may be incomplete. */
    note: z.string().nullable(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["harness"],
});

/** How long a burn projection stays fresh after its latest provider reading. */
export const USAGE_BURN_FRESH_MS = 2 * 60_000;

/** Account allowances, as reported by the caller's own installed harness. Never inferred from tokens or cost. */
export const harnessUsageWindow = z.object({
  id: z.string(),
  label: z.string(),
  usedPercent: z.number().min(0).max(100).nullable(),
  resetsAt: z.string().nullable(),
  remainingPercent: z.number().min(0).max(100).nullable().optional(),
  burnPercentPerMinute: z.number().nonnegative().nullable().optional(),
  minutesToLimit: z.number().nonnegative().nullable().optional(),
});
/**
 * One of the person's accounts with a harness and its last known usage, for the Usage widget's every-account view
 * (harnesses.md §9, "Every account"). Never a credential.
 */
export const harnessAccountUsage = z.object({
  /** The saved account's id (`accounts.list`). */
  id: z.string(),
  /** The person's own name for it, or null until they give one. */
  name: z.string().nullable(),
  /** The account's email, or null when the harness doesn't say. */
  account: z.string().nullable(),
  active: z.boolean(),
  /** `signed_out`: no sign-in is kept for it any more; `expired`: the account refused it. Both need a sign-in. */
  status: z.enum(["reported", "signed_out", "expired", "rate_limited", "unavailable"]),
  windows: z.array(harnessUsageWindow),
  /** When its numbers were fetched, or null when they never were. */
  checkedAt: z.string().nullable(),
  /** The last refresh failed, so these are the numbers from before it. */
  stale: z.boolean(),
  note: z.string().nullable(),
  retryAt: z.string().nullable().optional(),
  /** While TurnPanel saw it out of usage (automatic switching passes over it), until when. */
  limitedUntil: z.string().nullable(),
  billsExtra: z.boolean().optional(),
});
export type HarnessAccountUsage = z.infer<typeof harnessAccountUsage>;
export const harnessUsage = z.object({
  harness: z.string(),
  label: z.string(),
  /** `expired`: the account refused its kept sign-in, sign in again. `rate_limited`: the provider asked for a pause. */
  status: z.enum([
    "reported",
    "not_installed",
    "signed_out",
    "expired",
    "rate_limited",
    "unsupported",
    "unavailable",
  ]),
  windows: z.array(harnessUsageWindow),
  /** When these numbers were fetched from the harness or its provider (the snapshot's age), or null when never. */
  checkedAt: z.string().nullable(),
  /** The last refresh failed, so these are the numbers from before it. */
  stale: z.boolean(),
  /**
   * Answered from the last snapshot (`stale` input) while a newer reading is fetched in the background; when it
   * lands `usage.changed` says so on `workspace:accounts`.
   */
  refreshing: z.boolean().optional(),
  note: z.string().nullable(),
  /** When the provider allows the next reading, while it asks for a pause. */
  retryAt: z.string().nullable().optional(),
  /**
   * Newer numbers only come with the harness's next job (Antigravity's kept sign-in has run out, and only agy renews
   * it while it runs), so a refresh now can't help: the widget shows the note, not a failed refresh.
   */
  untilNextJob: z.boolean().optional(),
  /**
   * Whose usage it is: the email of the account the harness is signed in with (harnesses.md §6, "Account email"), or
   * null when the harness doesn't say. Never a credential.
   */
  account: z.string().nullable().optional(),
  /**
   * How many accounts the person keeps with the harness (harnesses.md §6, "Several accounts"). With more than one,
   * `account` is the one in use, and the widget marks it so.
   */
  accounts: z.number().int().nonnegative().optional(),
  /**
   * The person's own name for the account in use (`accounts.update`), or null until they give one. The widget names
   * the account by it, falling back to `account`, when there are several.
   */
  accountName: z.string().nullable().optional(),
  runningSubagents: z.number().int().nonnegative().optional(),
  /** With the `allAccounts` input and several accounts: every one, the one in use first. */
  allAccounts: z.array(harnessAccountUsage).optional(),
});
export type HarnessUsageWindow = z.infer<typeof harnessUsageWindow>;
export type HarnessUsage = z.infer<typeof harnessUsage>;
export const harnessesUsage = defineTool({
  name: "harnesses.usage",
  description:
    "Read your harness accounts' remaining usage, reset times and recent burn projections (Claude Code from Claude's usage endpoint first). Jobs see their own harness and running sub-agent count. No prompts are sent.",
  input: z.object({
    /** Read again now when the last reading is a couple of minutes old. */
    refresh: z.boolean().optional(),
    /**
     * Answer at once from the last snapshot, whatever its age, and fetch a newer one in the background when it is
     * due (stale-while-revalidate). A harness never read before is read before answering.
     */
    stale: z.boolean().optional(),
    /** Also give every account the person keeps with each harness (`allAccounts`). Not for jobs. */
    allAccounts: z.boolean().optional(),
  }),
  output: z.object({ items: z.array(harnessUsage) }),
  access: "read",
  exposure: exposedTo("session", "job", "app"),
  scope: "space",
  needsOutside: true,
});

const preparation = z.object({
  harness: harnessId.regex(/^[a-z0-9-]+$/),
  model: z.string().min(1).max(256).optional(),
});
const prepared = z.object({
  space: z.string(),
  status: z.enum([
    "ready",
    "denied",
    "unsupported",
    "offline",
    "host_install_required",
    "sign_in_required",
    "repair_required",
    "update_required",
    "model_unavailable",
    "model_unverified",
    "failed",
  ]),
  installed: z.boolean().nullable(),
  changed: z.boolean(),
  model: z.string().nullable(),
  next: z.string(),
});
export type PreparedHarness = z.infer<typeof prepared>;

export const harnessesPrepare = defineTool({
  name: "harnesses.prepare",
  description:
    "Prepare a requested agent in this space. Install only if missing in an isolated space with admin rights. Check executable, account and optional model id.",
  input: preparation.extend({ forWorker: z.boolean().optional() }),
  output: prepared,
  access: "act",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["harness", "model"],
});

export const harnessesEnsure = defineTool({
  name: "harnesses.ensure",
  description:
    "Install and verify an agent across explicit space IDs. Keep healthy installs. Report each blocker separately. Retry only affected IDs.",
  input: preparation.extend({ spaces: z.array(idOf("space")).min(1).max(32) }),
  output: z.object({ items: z.array(prepared) }),
  access: "self",
  director: (input) => (new Set(input.spaces).size > 1 ? "confirm" : "allow"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["harness", "spaces", "model"],
});
