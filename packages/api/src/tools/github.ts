import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * A person's GitHub account (secrets.md §6): the personal access token TurnPanel keeps for them as their own
 * `GH_TOKEN` secret for every space, so `git` and `gh` in every job they start act as them. Status only: no tool
 * returns the token.
 */
export const githubAccount = z.object({
  signedIn: z.boolean(),
  scopes: z.array(z.string()).nullable(),
  expiresAt: z.string().nullable(),
  availableInJob: z.boolean(),
  warnings: z.array(z.string()),
  /** The GitHub user name; shown only to the person it belongs to. */
  login: z.string().nullable(),
  name: z.string().nullable(),
  signedInAt: z.string().nullable(),
  /** Why GitHub can't be reached (air-gapped), in words; null when it can. */
  unavailable: z.string().nullable(),
});
export type GithubAccount = z.infer<typeof githubAccount>;

export const githubAccountTool = defineTool({
  name: "github.account",
  description:
    "Your GitHub authentication status without the secret: connected login, scopes, expiry, warnings and availability in this job. An organization admin can see whether another person is signed in, never as whom.",
  input: z.object({ personId: z.string().optional() }),
  output: githubAccount,
  access: "self",
  director: "allow",
  accessFor: (input) => (input.personId ? "workspace_admin" : "self"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

export const githubUseToken = defineTool({
  name: "github.useToken",
  description:
    "Sign in to GitHub with a personal access token. TurnPanel checks it with GitHub and keeps it as your GH_TOKEN for every space, so git and gh in running and new jobs use it.",
  input: z.object({
    token: z.string().min(20).max(500),
    accountId: z.string().optional(),
    /** Add this token as another account and put it in use, keeping the one before (accounts.list). */
    newAccount: z.boolean().optional(),
  }),
  output: z.object({ login: z.string() }),
  access: "self",
  director: "never",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const githubSignOut = defineTool({
  name: "github.signOut",
  description:
    "Sign out of GitHub: TurnPanel forgets the token it keeps for you, so subsequent git and gh commands in running jobs no longer get it. An organization admin can remove another person's.",
  input: z.object({ personId: z.string().optional() }),
  output: z.object({ signedOut: z.literal(true) }),
  access: "self",
  director: "confirm",
  accessFor: (input) => (input.personId ? "workspace_admin" : "self"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["personId"],
});

/** Native credential delivery contract, not a model tool. */
export const githubCredentialInput = z.object({
  host: z.string().optional(),
  owner: z.string().max(100).optional(),
  repository: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)
    .optional(),
});

export const githubStatus = defineTool({
  name: "github.status",
  description:
    "GitHub access for this member in this space, without the secret: connected login, scopes, expiry, warnings and whether git/gh can use it. For missing authentication call github.connect or open this space’s Integrations; never collect a token in chat.",
  input: z.object({}),
  output: githubAccount,
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "space",
});

/** Public account metadata only. Credentials continue to live in the existing account store. */
export const githubConnection = z.object({
  id: z.string(),
  name: z.string().nullable(),
  login: z.string(),
  host: z.string(),
  avatarUrl: z.string().nullable(),
  method: z.enum(["device", "token"]),
  scopes: z.array(z.string()).nullable(),
  expiresAt: z.string().nullable(),
  active: z.boolean(),
});
export const githubAccountsList = defineTool({
  name: "github.accounts",
  description: "Your GitHub accounts without credentials, including connection method and permissions.",
  input: z.object({}),
  output: z.object({ items: z.array(githubConnection), host: z.string(), deviceAvailable: z.boolean() }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});
export const githubSelection = z.object({
  accountId: z.string().nullable(),
  shared: z.boolean(),
});
export const githubSelectionGet = defineTool({
  name: "github.selection.get",
  description: "Which GitHub account your jobs use in this space. Null uses your default account.",
  input: z.object({}),
  output: githubSelection,
  access: "read",
  exposure: exposedTo("session"),
  scope: "space",
});
export const githubSelectionSet = defineTool({
  name: "github.selection.set",
  description:
    "Choose your GitHub account for this space, or publish your bot account for everyone (space admins only). Takes effect on the next git or gh invocation.",
  input: githubSelection,
  output: githubSelection,
  access: "act",
  accessFor: (input) => (input.shared ? "space_admin" : "act"),
  exposure: exposedTo("session"),
  scope: "space",
});
export const githubDeviceState = z.object({
  id: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  expiresAt: z.string(),
  interval: z.number(),
  status: z.enum(["pending", "approved", "denied", "expired", "failed", "cancelled"]),
  message: z.string().nullable(),
  login: z.string().nullable(),
});
export const githubDeviceStart = defineTool({
  name: "github.connect",
  description:
    "Start GitHub device sign-in for the person. Shows a one-time code and authorization link in their request panel; never ask for a token in chat. TurnPanel polls for approval automatically.",
  input: z.object({ newAccount: z.boolean().optional(), accountId: z.string().optional() }),
  output: githubDeviceState,
  access: "act",
  exposure: exposedTo("session", "job"),
  scope: "space",
});
export const githubDeviceStatus = defineTool({
  name: "github.connectStatus",
  description: "Read your pending GitHub device sign-in, without a token or device secret.",
  input: z.object({ id: z.string() }),
  output: githubDeviceState,
  access: "read",
  exposure: exposedTo("session", "job"),
  scope: "space",
});
export const githubDeviceCancel = defineTool({
  name: "github.cancelConnect",
  description: "Cancel your pending GitHub device sign-in.",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "act",
  director: "never",
  exposure: exposedTo("session"),
  scope: "space",
});
