import { z } from "zod";
import { auditEvent } from "../audit.js";
import { page, pageInput, person } from "../entities.js";
import { keyScope, spaceRole, workspaceRole } from "../roles.js";
import { defineTool, exposedTo } from "../tool.js";
import { titleBarColour } from "./settings.js";

export const apiKey = z.object({
  id: z.string(),
  name: z.string(),
  scope: keyScope,
  spaceIds: z.array(z.string()),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  /** The first characters, to tell keys apart; the full key is shown only once, at creation. */
  start: z.string(),
});

export const keysList = defineTool({
  name: "keys.list",
  annotations: { readOnlyHint: true },
  description: "List your API keys: name, scope, spaces, expiry and last use. Values are never shown again.",
  input: z.object({}),
  output: z.object({ items: z.array(apiKey) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const peoplePasskeys = defineTool({
  name: "people.passkeys",
  description:
    "List your passkeys: name, when it was made and the address it belongs to (a passkey works only on the address it was made on). Adding and removing happen in the browser (identity.md section 3).",
  input: z.object({}),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        /** The host name the passkey was made on; null for one made before addresses were recorded. */
        address: z.string().nullable(),
        createdAt: z.string().nullable(),
        deviceType: z.enum(["singleDevice", "multiDevice"]),
      }),
    ),
  }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const keysCreate = defineTool({
  name: "keys.create",
  description:
    "Create an API key limited to some spaces and a scope (read, act or manage). The key is shown once.",
  input: z.object({
    name: z.string().min(1).max(80),
    scope: keyScope,
    spaceIds: z.array(z.string()).min(1),
    expiresInDays: z.number().int().min(1).max(365).default(90),
  }),
  output: z.object({ key: apiKey, value: z.string() }),
  access: "self",
  director: "never",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name", "scope", "spaceIds", "expiresInDays"],
});

export const keysRevoke = defineTool({
  name: "keys.revoke",
  description: "Revoke one of your API keys. Anything using it stops working at once.",
  input: z.object({ keyId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["keyId"],
});

export const peopleMe = defineTool({
  name: "people.me",
  annotations: { readOnlyHint: true },
  description: "Who you are: your person, your organization role, and what kind of credential you are using.",
  input: z.object({}),
  output: z.object({ person, caller: z.enum(["session", "key", "job", "run", "app", "director"]) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
});

/** What anyone in a space may know about the others there: enough to draw a face and a name. */
export const spacePerson = z.object({ id: z.string(), name: z.string(), image: z.string().nullable() });

/** Your own name and photo, and nothing else: what an app needs to draw who is using it. */
export const myProfile = z.object({
  id: z.string(),
  name: z.string(),
  /** A small `data:image/...;base64,` photo, usable as an `<img>` src; null when you have none, so show initials. */
  image: z.string().nullable(),
});
export type MyProfile = z.infer<typeof myProfile>;

export const peopleMyProfile = defineTool({
  name: "people.myProfile",
  annotations: { readOnlyHint: true },
  description:
    "Your own name and profile photo (a data URL to use as an image's src). image is null when you have no photo, so show a fallback such as your initials. Never anyone else's, and no email or role.",
  input: z.object({}),
  output: myProfile,
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "space",
});

export const peopleInSpace = defineTool({
  name: "people.inSpace",
  description:
    "Every person who can reach this space, with their id, name and photo (a data URL, or null when they have none), so jobs, messages and apps can say whose things are. Only this space's people; emails and roles are not included.",
  input: z.object({}),
  output: z.object({ items: z.array(spacePerson) }),
  access: "read",
  // An app reaches it with the declared capability tools:people.inSpace (apps.md section 3).
  exposure: exposedTo("session", "app"),
  scope: "space",
});

export const peopleList = defineTool({
  name: "people.list",
  annotations: { readOnlyHint: true },
  description: "List the people in the organization with their roles.",
  input: z.object({ includeRemoved: z.boolean().default(false) }),
  output: z.object({ items: z.array(person) }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const peopleInvite = defineTool({
  name: "people.invite",
  description:
    "Invite someone by email with an organization role and, optionally, spaces. Without email set up, the result has a single-use link to share.",
  input: z.object({
    email: z.email(),
    role: workspaceRole.exclude(["owner"]),
    spaces: z.array(z.object({ spaceId: z.string(), role: spaceRole })).default([]),
  }),
  output: z.object({
    inviteId: z.string(),
    link: z.string().nullable(),
    emailed: z.boolean(),
    expiresAt: z.string(),
  }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["role"],
});

/** Photos are cropped to a small square in the browser; this is the most the server will keep. */
export const MAX_AVATAR_CHARS = 60_000;
export const PERSON_NAME_MAX_CHARS = 80;

export const personProfile = person.extend({
  /** Only you and workspace admins see when someone last signed in. */
  lastSignInAt: z.string().nullable(),
  /** Spaces you both reach, with the person's role in each. */
  spaces: z.array(
    z.object({ id: z.string(), name: z.string(), icon: z.string().nullable(), role: spaceRole }),
  ),
  /** Their latest jobs in spaces you reach. */
  recentJobs: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      spaceId: z.string(),
      spaceName: z.string(),
      updatedAt: z.string(),
    }),
  ),
});
export type PersonProfile = z.infer<typeof personProfile>;

export const peopleGet = defineTool({
  name: "people.get",
  annotations: { readOnlyHint: true },
  description:
    "Show one person: name, photo, role, the spaces you share with them and their recent jobs there. Email and last sign-in are shown only to organization admins and to the person themselves.",
  input: z.object({ personId: z.string() }),
  output: personProfile,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const peopleUpdateProfile = defineTool({
  name: "people.updateProfile",
  description:
    "Change your own name or photo. The photo is a small square image as a data URL; null removes it.",
  input: z
    .object({
      name: z.string().trim().min(1).max(PERSON_NAME_MAX_CHARS).optional(),
      image: z
        .string()
        .max(MAX_AVATAR_CHARS)
        .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/)
        .nullable()
        .optional(),
    })
    .refine((v) => v.name !== undefined || v.image !== undefined, "Give a name or a photo to change."),
  output: person,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name"],
});

export const pendingInvite = z.object({
  id: z.string(),
  email: z.string(),
  role: workspaceRole.exclude(["owner"]),
  spaceCount: z.number().int(),
  invitedBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  expired: z.boolean(),
});
export type PendingInvite = z.infer<typeof pendingInvite>;

export const peopleInvites = defineTool({
  name: "people.invites",
  description: "List invitations that haven't been accepted yet, with when they expire.",
  input: z.object({}),
  output: z.object({ items: z.array(pendingInvite) }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const peopleResendInvite = defineTool({
  name: "people.resendInvite",
  description:
    "Send a pending invitation again with a fresh link and a new 7 days. The old link stops working. Without email set up, the result has the link to share.",
  input: z.object({ inviteId: z.string() }),
  output: z.object({
    inviteId: z.string(),
    link: z.string().nullable(),
    emailed: z.boolean(),
    expiresAt: z.string(),
  }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["inviteId"],
});

export const peopleRevokeInvite = defineTool({
  name: "people.revokeInvite",
  description: "Cancel a pending invitation. Its link stops working at once.",
  input: z.object({ inviteId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["inviteId"],
});

export const peopleSetRole = defineTool({
  name: "people.setRole",
  description:
    "Change a person's organization role. The owner's role changes only by transferring ownership.",
  input: z.object({ personId: z.string(), role: workspaceRole.exclude(["owner"]) }),
  output: person,
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId", "role"],
});

export const peopleRemove = defineTool({
  name: "people.remove",
  description:
    "Remove a person: their sessions and keys end at once, they leave every space, and automations running as them pause. Their history is kept.",
  input: z.object({ personId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

/** The TurnPanel account linked to a person, for Sign in with TurnPanel (identity.md section 3.1). */
export const turnpanelLink = z.object({
  linked: z.boolean(),
  /** The linked TurnPanel account's email and name as they were when it was linked. */
  email: z.string().nullable(),
  name: z.string().nullable(),
  linkedAt: z.string().nullable(),
  /**
   * Your own link only: pages on TurnPanel's website to open from the avatar menu (screens.md section 1). `account` manages
   * your TurnPanel account; `computer` manages this TurnPanel Cloud computer (its plan, size, backups and billing),
   * given to the person linked to the account the computer belongs to. Null when the readout has none.
   */
  pages: z.object({ account: z.string().nullable(), computer: z.string().nullable() }).optional(),
});
export type TurnpanelLink = z.infer<typeof turnpanelLink>;

export const peopleTurnpanelLink = defineTool({
  name: "people.turnpanelLink",
  description:
    "Show the TurnPanel account linked to you for Sign in with TurnPanel, or to another person (organization admins only). Linking starts in the browser at /api/sign-in/turnpanel/start?purpose=link.",
  input: z.object({ personId: z.string().optional() }),
  output: turnpanelLink,
  access: "self",
  director: "never",
  accessFor: (input) => (input.personId ? "workspace_admin" : "self"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

export const peopleTurnpanelUnlink = defineTool({
  name: "people.turnpanelUnlink",
  description:
    "Unlink the TurnPanel account linked to you, or to another person (organization admins only). They can no longer sign in with it.",
  input: z.object({ personId: z.string().optional() }),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  director: "allow",
  accessFor: (input) => (input.personId ? "workspace_admin" : "self"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

/** What the sign-in page asks before it shows the options (identity.md section 3.1). No session needed. */
export const signInMethods = z.object({
  titleBarColour: titleBarColour.default("default"),
  /** The organization's name, for "Sign in to <name>"; on Personal, the instance's. Null while nobody has named it. */
  organization: z.string().nullable(),
  /** The organization's logo (`/api/sign-in/logo?v=<version>`); on Personal, the instance's. Null when it has none. */
  logoUrl: z.string().nullable(),
  /** Sign in with TurnPanel is offered; in Personal only with a connected account on a paid plan. */
  turnpanel: z.boolean(),
  /** The organization is TurnPanel Personal, which has no accounts (editions.md section 0). */
  personal: z.boolean(),
  /** The request comes from this computer itself, where Personal needs no sign-in at all. */
  here: z.boolean(),
  /** Email and password sign-in is offered: listed in `sign_in_methods`, and not in Personal. */
  password: z.boolean(),
  /** Passkey sign-in is offered: listed in `sign_in_methods`, and not in Personal. */
  passkey: z.boolean().default(true),
  /** Forgot password is offered: passwords are used, it isn't Personal, and the organization can send email. */
  passwordReset: z.boolean().default(false),
  /**
   * The organization's `sign_in_methods` (identity.md section 3), whatever is available right now. Only
   * `["turnpanel"]` sends the sign-in page straight to Sign in with TurnPanel and the invitation page to Accept with
   * TurnPanel.
   */
  methods: z
    .array(z.enum(["password", "code", "passkey", "turnpanel"]))
    .default(["password", "code", "passkey", "turnpanel"]),
});
export type SignInMethods = z.infer<typeof signInMethods>;

export const peopleTransferOwnership = defineTool({
  name: "people.transferOwnership",
  description: "Make another admin the owner. You become an admin.",
  input: z.object({ personId: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "workspace_admin",
  director: "never",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

const auditFilter = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  actor: z.string().optional(),
  action: z.string().optional(),
  category: z.string().optional(),
  outcome: z.enum(["success", "failure", "denied"]).optional(),
  space: z.string().optional(),
  target: z.string().optional(),
});

export const activityList = defineTool({
  name: "activity.list",
  description:
    "Read the space's Activity: what people, jobs and automations did in it, newest first. Members don't see network or authorization detail.",
  input: z.object({
    personal: z.boolean().default(false),
    /**
     * Only what the caller's Director did for them, in every space (director.md section 13), its tool calls included.
     * Implies `personal`.
     */
    via: z.literal("director").optional(),
    ...pageInput,
  }),
  // `summary` is the plain-words sentence the Activity view shows (audit.md §9).
  output: page(auditEvent.extend({ summary: z.string() })),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

export const auditQuery = defineTool({
  name: "audit.query",
  description: "Search the organization's audit log.",
  input: auditFilter.extend(pageInput),
  output: page(auditEvent),
  access: "auditor",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["from", "to", "actor", "action", "category", "outcome", "space", "target"],
});

export const auditExport = defineTool({
  name: "audit.export",
  description: "Export a range of the audit log as TurnPanel JSONL (with seals), OCSF or CSV.",
  input: auditFilter.extend({ format: z.enum(["jsonl", "ocsf", "csv"]).default("jsonl") }),
  output: z.object({ contentType: z.string(), body: z.string(), count: z.number().int() }),
  access: "auditor",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["from", "to", "format"],
});

export const auditVerify = defineTool({
  name: "audit.verify",
  description: "Check every hash chain and seal signature, and report the first break.",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    events: z.number().int(),
    seals: z.number().int(),
    firstBreak: z.object({ node: z.string(), seq: z.number().int(), problem: z.string() }).nullable(),
  }),
  access: "auditor",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});
