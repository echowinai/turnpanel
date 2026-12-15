import { z } from "zod";
import { page, pageInput } from "../entities.js";
import { approvalOption, personRef } from "../job-events.js";
import { spaceRole } from "../roles.js";
import { defineTool, exposedTo } from "../tool.js";

/** The groups notifications fall into (notifications.md §2). Settings list kinds under them. */
export const NOTIFICATION_TYPES = [
  "needs_you",
  "job_finished",
  "automation_failed",
  "mention",
  "agent",
  "access",
  "integration",
  "system",
  "security",
] as const;
export const notificationType = z.enum(NOTIFICATION_TYPES);
export type NotificationType = z.infer<typeof notificationType>;

/** How much a notification matters (notifications.md §2a). The defaults deliver more the higher it is. */
export const NOTIFICATION_PRIORITIES = ["info", "important", "urgent"] as const;
export const notificationPriority = z.enum(NOTIFICATION_PRIORITIES);
export type NotificationPriority = z.infer<typeof notificationPriority>;

/** What each priority does until the person changes it: everything shows in the inbox (notifications.md §2a). */
export const PRIORITY_DEFAULTS: Record<NotificationPriority, { push: boolean; email: boolean }> = {
  info: { push: false, email: false },
  important: { push: true, email: false },
  urgent: { push: true, email: true },
};

export interface NotificationKindInfo {
  /** Shown in Settings, in sentence case. */
  label: string;
  group: NotificationType;
  priority: NotificationPriority;
}

/**
 * Every notification TurnPanel itself sends, by identifier (notifications.md §2). A sender has to name one of
 * these, or for `notify.send` a custom one in its space, so each person can turn every kind on or off.
 */
export const NOTIFICATION_KINDS = {
  "job.needs_approval": { label: "A job needs your approval", group: "needs_you", priority: "urgent" },
  "job.question": { label: "A job has a question for you", group: "needs_you", priority: "urgent" },
  "job.input": { label: "A connected server asks for input", group: "needs_you", priority: "urgent" },
  "job.browser_handoff": { label: "A job needs you in the browser", group: "needs_you", priority: "urgent" },
  "job.failed": { label: "A job failed", group: "job_finished", priority: "important" },
  "job.usage_paused": {
    label: "A job paused at a usage limit",
    group: "job_finished",
    priority: "important",
  },
  "job.account": { label: "A job's account needs attention", group: "system", priority: "important" },
  "job.taken_over": { label: "Someone took over your job", group: "access", priority: "important" },
  "automation.needs_approval": {
    label: "An automation's job needs an answer",
    group: "needs_you",
    priority: "urgent",
  },
  "director.needs_you": {
    label: "Your Director needs you",
    group: "needs_you",
    priority: "urgent",
  },
  "director.answered": { label: "Your Director answered for you", group: "agent", priority: "info" },
  "director.budget": { label: "Your Director's budget", group: "system", priority: "important" },
  "director.paused": { label: "Your Director paused", group: "system", priority: "important" },
  "automation.failed": { label: "An automation failed", group: "automation_failed", priority: "important" },
  "automation.finished": { label: "An automation finished", group: "job_finished", priority: "info" },
  "automation.consent": { label: "An automation needs your consent", group: "access", priority: "important" },
  "automation.blocked": { label: "An automation didn't run", group: "access", priority: "important" },
  "service.update_requested": {
    label: "A service update needs review",
    group: "access",
    priority: "important",
  },
  "service.failed": {
    label: "A service stopped restarting",
    group: "automation_failed",
    priority: "important",
  },
  "integration.needs_sign_in": {
    label: "A connection needs you to sign in",
    group: "integration",
    priority: "important",
  },
  "integration.failing": { label: "A connection is failing", group: "integration", priority: "important" },
  "system.health": { label: "A health check is critical", group: "system", priority: "urgent" },
  "system.backups": { label: "Backups", group: "system", priority: "important" },
  "system.update": { label: "A TurnPanel update is ready", group: "system", priority: "info" },
  "security.account": {
    label: "A sign-in, password, passkey or key change",
    group: "security",
    priority: "urgent",
  },
} as const satisfies Record<string, NotificationKindInfo>;
export type SystemNotificationKind = keyof typeof NOTIFICATION_KINDS;
export const SYSTEM_NOTIFICATION_KINDS = Object.keys(NOTIFICATION_KINDS) as SystemNotificationKind[];

/** The identifier an agent gives `notify.send`: lowercase words joined by dots, dashes or underscores. */
export const customKindSlug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "Use lowercase letters, digits, dots, dashes or underscores.");

/** A custom kind's identifier: `custom:<spaceId>:<slug>`, so two spaces' kinds of the same name stay apart. */
export const customKindId = (spaceId: string, slug: string) => `custom:${spaceId}:${slug}`;

/** One kind a person can choose about: TurnPanel's own, or one an agent in a space declared. */
export const notificationKind = z.object({
  id: z.string(),
  label: z.string(),
  group: notificationType,
  priority: notificationPriority,
  /** The space a custom kind belongs to; null for TurnPanel's own kinds. */
  spaceId: z.string().nullable(),
  custom: z.boolean(),
});
export type NotificationKindView = z.infer<typeof notificationKind>;

/**
 * Something the person can answer from the inbox: a job's approval with its options. Questions and input
 * requests open the job. Kept in the app; never in a push payload or an email.
 */
export const notificationRequest = z.object({
  kind: z.enum(["approval", "question", "input"]),
  jobId: z.string(),
  requestId: z.string(),
  /** The command, file or action asked about, so an approval is never given blind. */
  summary: z.string().nullable(),
  options: z.array(approvalOption),
});
export type NotificationRequest = z.infer<typeof notificationRequest>;

export const notification = z.object({
  id: z.string(),
  personId: z.string(),
  /** The group, for batching and the 30 minute email wait (notifications.md §2). */
  type: notificationType,
  /** The identifier the sender declared: a key of NOTIFICATION_KINDS, or `custom:<spaceId>:<slug>`. */
  kind: z.string(),
  priority: notificationPriority,
  spaceId: z.string().nullable(),
  /** One line, no emoji. */
  title: z.string(),
  body: z.string().nullable(),
  /** Where clicking it goes: a job, an automation run, a settings page. */
  link: z.object({ route: z.string() }).nullable(),
  source: z.object({
    kind: z.enum(["job", "automation", "app", "system", "agent"]),
    id: z.string().optional(),
  }),
  request: notificationRequest.nullable(),
  createdAt: z.string(),
  readAt: z.string().nullable(),
});
export type NotificationView = z.infer<typeof notification>;

export const quietHours = z.object({
  /** Local clock times, 24 hour `HH:MM`. The window may cross midnight. */
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  /** An IANA time zone such as Europe/Dublin. */
  timeZone: z.string().min(1),
});
export type QuietHours = z.infer<typeof quietHours>;

/** `*` matches every kind or every priority. */
export const ANY = "*";

/**
 * One choice a person made (notifications.md §2b). `kind` is an identifier or `*`; `priority` is one priority or `*`.
 * The most specific rule that matches decides: kind and priority, then the kind, then the priority, then the defaults.
 */
export const notificationRule = z.object({
  kind: z.string().min(1).max(200),
  priority: z.union([notificationPriority, z.literal(ANY)]),
  /** Off means it isn't created at all: no inbox entry, push or email. */
  enabled: z.boolean(),
  push: z.boolean(),
  email: z.boolean(),
});
export type NotificationRule = z.infer<typeof notificationRule>;

export const notificationPreferences = z.object({
  rules: z.array(notificationRule),
  quietHours: quietHours.nullable(),
  /** Whether a pop-up shows in the app when one of your jobs needs you while you look elsewhere. */
  popups: z.boolean(),
  /** Why email can't be used, or null when it can (notifications.md §3). */
  emailUnavailable: z.string().nullable(),
});

const listFilters = {
  unreadOnly: z.boolean().default(false),
  /** Only this space's notifications: the space's inbox. */
  spaceId: z.string().optional(),
  priority: notificationPriority.optional(),
};

export const notificationsList = defineTool({
  name: "notifications.list",
  annotations: { readOnlyHint: true },
  description:
    "Your inbox: your notifications across spaces or in one space, newest first, with how many are unread.",
  input: z.object({ ...listFilters, ...pageInput }),
  output: page(notification).extend({ unread: z.number().int().nonnegative() }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "job"),
  scope: "workspace",
});

const unreadCount = z.object({
  unread: z.number().int().nonnegative(),
  /** Unread at `urgent`, which the badge shows in the attention colour. */
  urgent: z.number().int().nonnegative(),
});

export const notificationsCounts = defineTool({
  name: "notifications.counts",
  annotations: { readOnlyHint: true },
  description: "How many of your notifications are unread, in all and for each space, for the inbox badges.",
  input: z.object({}),
  output: unreadCount.extend({ spaces: z.record(z.string(), unreadCount) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const notificationsMarkRead = defineTool({
  name: "notifications.markRead",
  description:
    "Mark some of your notifications read, all of them, or all of them in one space. Read state syncs across your devices.",
  input: z.object({
    ids: z.array(z.string()).max(200).optional(),
    all: z.boolean().default(false),
    /** With `all`, only this space's. */
    spaceId: z.string().optional(),
  }),
  output: z.object({ updated: z.number().int().nonnegative() }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const notificationsKinds = defineTool({
  name: "notifications.kinds",
  annotations: { readOnlyHint: true },
  description:
    "Every kind of notification you can turn on or off: TurnPanel's own and the custom ones agents declared in your spaces, with each one's identifier, group and default priority.",
  input: z.object({}),
  output: z.object({ items: z.array(notificationKind) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "job"),
  scope: "workspace",
});

export const notificationsPreferencesGet = defineTool({
  name: "notifications.preferences.get",
  annotations: { readOnlyHint: true },
  description:
    "Your notification rules (which kinds and priorities are on, and which also come by push or email), your quiet hours and pop-ups.",
  input: z.object({}),
  output: notificationPreferences,
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "job"),
  scope: "workspace",
});

export const notificationsPreferencesSet = defineTool({
  name: "notifications.preferences.set",
  description:
    "Change how notifications reach the person you work for. `rule` sets one choice: a kind's identifier (see notifications.kinds) or `*` for all, a priority (info, important, urgent) or `*` for all, and whether it is on and comes by push and email. For example kind automation.failed, priority urgent, push and email true. `clear` removes a rule so the defaults apply again. Only change these when the person asks. Security email can't be turned off.",
  input: z
    .object({
      rule: z
        .object({
          kind: z.string().min(1).max(200),
          priority: z.union([notificationPriority, z.literal(ANY)]).default(ANY),
          enabled: z.boolean().optional(),
          push: z.boolean().optional(),
          email: z.boolean().optional(),
        })
        .optional(),
      clear: z
        .object({
          kind: z.string().min(1).max(200),
          priority: z.union([notificationPriority, z.literal(ANY)]).default(ANY),
        })
        .optional(),
      /** `null` clears quiet hours. */
      quietHours: quietHours.nullable().optional(),
      /** Pop-ups in the app when one of your jobs needs you. */
      popups: z.boolean().optional(),
    })
    .refine(
      (v) =>
        v.rule !== undefined || v.clear !== undefined || v.quietHours !== undefined || v.popups !== undefined,
      { message: "Give a rule to set or clear, or set quietHours or popups." },
    ),
  output: notificationPreferences,
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "job"),
  scope: "workspace",
  auditInput: ["rule", "clear", "popups"],
});

export const pushPublicKey = defineTool({
  name: "push.publicKey",
  description: "The organization's public Web Push key, which a browser needs to subscribe.",
  input: z.object({}),
  output: z.object({ key: z.string() }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const pushSubscription = z.object({
  id: z.string(),
  deviceLabel: z.string().nullable(),
  createdAt: z.string(),
  lastOkAt: z.string().nullable(),
});

export const pushList = defineTool({
  name: "push.list",
  annotations: { readOnlyHint: true },
  description: "The devices you enabled push notifications on.",
  input: z.object({}),
  output: z.object({ items: z.array(pushSubscription) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const pushSubscribe = defineTool({
  name: "push.subscribe",
  description: "Enable push notifications on this device with the browser's push subscription.",
  input: z.object({
    endpoint: z.url({ protocol: /^https$/ }),
    keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
    deviceLabel: z.string().max(80).optional(),
  }),
  output: pushSubscription,
  access: "self",
  director: "never",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["deviceLabel"],
});

export const pushUnsubscribe = defineTool({
  name: "push.unsubscribe",
  description: "Stop push notifications on one of your devices.",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  director: "never",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["id"],
});

export const notify = defineTool({
  name: "notify.send",
  description:
    "Tell people something that needs their attention, such as a finished long task. Name the kind in `id` (for example deploy.finished; the same id each time for the same kind of news) so people can turn it on or off, and give it a `priority`: info (inbox only by default), important (also push) or urgent (also email). Goes to the person you work for unless `to` names members of this space or `roles` names space roles (viewer, member, admin); both may be given. Keep it to a short title and body with no secrets.",
  input: z.object({
    id: customKindSlug,
    /** How the kind is named in Settings, the first time it is used or to rename it. */
    label: z.string().min(1).max(80).optional(),
    title: z.string().min(1).max(120),
    body: z.string().max(500).optional(),
    priority: notificationPriority.default("info"),
    to: z.array(personRef).min(1).max(20).optional(),
    roles: z.array(spaceRole).min(1).max(3).optional(),
  }),
  output: z.object({ sent: z.number().int().nonnegative(), kind: z.string() }),
  access: "act",
  exposure: exposedTo("job", "run", "app"),
  scope: "space",
  auditInput: ["id", "priority", "roles"],
});

/** Events on the `workspace:notifications` topic. Each carries `personId`; the stream delivers a person only their own. */
export const notificationStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("notification.created"), personId: z.string(), notification }),
  z.object({ type: z.literal("notification.read"), personId: z.string(), ids: z.array(z.string()) }),
  z.object({ type: z.literal("notification.removed"), personId: z.string(), spaceId: z.string() }),
  z.object({ type: z.literal("inbox.tasks.changed"), personId: z.string() }),
]);
