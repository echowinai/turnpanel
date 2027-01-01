import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * A person's several accounts with one service (harnesses.md §6, "Several accounts"; secrets.md §6): a harness
 * whose sign-in TurnPanel keeps (Claude Code, Codex, Grok Build, Cursor), or GitHub. One is in use at a time; the
 * others wait, sealed like the one in use. Status only: no tool returns a credential.
 */
export const accountService = z
  .string()
  .min(1)
  .max(40)
  .describe("A harness id (such as claude-code), or github.");

export const savedAccount = z.object({
  id: z.string(),
  /** The person's own name for it; null until they give one. */
  name: z.string().nullable(),
  /** Who the service knows it as (an email, a GitHub login), when it says. */
  accountLabel: z.string().nullable(),
  /** The one jobs started from now on use. */
  active: z.boolean(),
  /** Whether automatic switching may move to it. */
  rotation: z.boolean(),
  /** Its place in the switching order, from 0. */
  position: z.number().int(),
  /** Set while it is out of usage, as far as TurnPanel saw: until when it is passed over. */
  limitedUntil: z.string().nullable(),
  /** TurnPanel saw it bill extra usage (overage) or offer to: automatic switching passes over it unless allowed. */
  billsExtra: z.boolean(),
  signedInAt: z.string().nullable(),
});
export type SavedAccount = z.infer<typeof savedAccount>;

export const accountsOutput = z.object({
  service: z.string(),
  label: z.string(),
  /** Automatic switching when the account in use runs out of usage. Off unless the person turns it on. */
  rotation: z.boolean(),
  /** Whether automatic switching may move to an account that bills extra usage. Off unless the person allows it. */
  allowPaidUsage: z.boolean(),
  items: z.array(savedAccount),
});
export type AccountsOutput = z.infer<typeof accountsOutput>;

export const accountsList = defineTool({
  name: "accounts.list",
  annotations: { readOnlyHint: true },
  description:
    "List your accounts with a harness or GitHub: which one is in use, the order automatic switching follows, and whether it is on. Never shows a credential.",
  input: z.object({ service: accountService }),
  output: accountsOutput,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["service"],
});

export const accountsSwitch = defineTool({
  name: "accounts.switch",
  description:
    "Use another of your accounts with a harness or GitHub. Jobs started from now on, and running jobs at their next start, use it.",
  input: z.object({ service: accountService, accountId: z.string() }),
  output: accountsOutput,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["service", "accountId"],
});

export const accountsUpdate = defineTool({
  name: "accounts.update",
  description:
    "Name one of your accounts, choose whether automatic switching may move to it, or move it in the switching order.",
  input: z.object({
    service: accountService,
    accountId: z.string(),
    name: z.string().max(60).nullable().optional(),
    rotation: z.boolean().optional(),
    /** Its new place in the order, from 0. */
    position: z.number().int().min(0).optional(),
  }),
  output: accountsOutput,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["service", "accountId"],
});

export const accountsRemove = defineTool({
  name: "accounts.remove",
  description:
    "Forget one of your accounts with a harness or GitHub. Removing the one in use moves to the next in the order, or signs you out when it was the last.",
  input: z.object({ service: accountService, accountId: z.string() }),
  output: accountsOutput,
  access: "self",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["service", "accountId"],
});

export const accountsSetRotation = defineTool({
  name: "accounts.setRotation",
  description:
    "Turn automatic switching on or off for a harness or GitHub: when the account in use runs out of usage or hits a rate limit, TurnPanel moves to the next one in the order and tells you. Off by default. `allowPaidUsage` lets it move to an account that bills extra usage (overage); off unless given.",
  input: z.object({ service: accountService, enabled: z.boolean(), allowPaidUsage: z.boolean().optional() }),
  output: accountsOutput,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["service", "enabled"],
});
