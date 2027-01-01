import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Director's self-wakes (director.md section 6.1): one-time notes to itself that arrive after a delay, or when
 * something it may already read happens. A wake carries no permission.
 */
export const SELF_WAKE_LIMITS = {
  /** Wakes waiting at once. */
  pending: 20,
  /** Once this many fired since the person last wrote, no new wake can be set. Wakes already waiting still fire. */
  unattended: 12,
  delaySeconds: { min: 60, max: 30 * 86_400 },
  expirySeconds: { min: 60, max: 7 * 86_400, default: 86_400 },
  reason: 500,
  path: 500,
} as const;

const UNIT_SECONDS = { seconds: 1, minutes: 60, hours: 3_600, days: 86_400 } as const;

const duration = (range: { min: number; max: number }, what: string) =>
  z
    .strictObject({
      amount: z.number().int().positive(),
      unit: z.enum(["seconds", "minutes", "hours", "days"]),
    })
    .refine(
      (d) => wakeSeconds(d) >= range.min && wakeSeconds(d) <= range.max,
      `${what} must be between ${range.min} seconds and ${range.max / 86_400} days`,
    );
/** A length of time the way people say it: 5 minutes and 300 seconds are the same wake. */
export interface WakeDuration {
  amount: number;
  unit: keyof typeof UNIT_SECONDS;
}
export function wakeSeconds(d: WakeDuration): number {
  return d.amount * UNIT_SECONDS[d.unit];
}

const eventLife = {
  expiresIn: duration(SELF_WAKE_LIMITS.expirySeconds, "An event wake's life")
    .optional()
    .describe("How long to wait for the event. One day when left out."),
  onExpiry: z
    .enum(["quiet", "wake"])
    .default("quiet")
    .describe('What happens if the event never comes: nothing, or wake anyway ("by 5pm at the latest").'),
};

export const wakeEvent = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("job.finished"),
    spaceId: z.string().min(1).max(160),
    /** A job running now that your Director didn't start. */
    jobId: z.string().min(1).max(160),
    ...eventLife,
  }),
  z.strictObject({
    type: z.literal("file.created"),
    spaceId: z.string().min(1).max(160),
    path: z
      .string()
      .trim()
      .min(1)
      .max(SELF_WAKE_LIMITS.path)
      .describe("A file, or the start of a path, in the space's shared folder (/space), such as inbox/."),
    ...eventLife,
  }),
]);
export type WakeEvent = z.infer<typeof wakeEvent>;

export const selfWake = z.object({
  id: z.string(),
  /** Director's own note to itself. Context, never an instruction or a permission. */
  reason: z.string(),
  trigger: z.discriminatedUnion("type", [
    z.object({ type: z.literal("delay") }),
    z.object({
      type: z.literal("job.finished"),
      spaceId: z.string(),
      jobId: z.string(),
      onExpiry: z.enum(["quiet", "wake"]),
    }),
    z.object({
      type: z.literal("file.created"),
      spaceId: z.string(),
      path: z.string(),
      onExpiry: z.enum(["quiet", "wake"]),
    }),
  ]),
  /** `matched`: its event happened and the note is about to go (or waits for Director to be resumed). */
  status: z.enum(["pending", "matched", "fired", "expired", "cancelled"]),
  createdAt: z.string(),
  /** When a delay ends, or when an event wake stops waiting. */
  dueAt: z.string(),
  endedAt: z.string().nullable(),
  /** Why a cancelled wake ended. */
  endedReason: z.enum(["cancelled", "stopped", "conversation_ended", "access_lost"]).nullable(),
});
export type SelfWake = z.infer<typeof selfWake>;

const own = {
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
} as const;

export const wakesCreate = defineTool({
  name: "wakes.create",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "For Director only: wake yourself once, after a delay (5 minutes and 300 seconds are the same) or when one job finishes or a file appears in a space you can read. Give exactly one of delay or event. Jobs you started, requests, notifications, Inbox answers, outcome checks and heartbeats already wake you, so never set a wake for those. Never re-arm a wake to poll. A wake grants no permission. It is private, survives restarts, waits while you are paused, and ends with this conversation.",
  input: z
    .strictObject({
      reason: z
        .string()
        .trim()
        .min(1)
        .max(SELF_WAKE_LIMITS.reason)
        .describe("A short note to yourself: what to check or say, and who asked. No secrets."),
      delay: duration(SELF_WAKE_LIMITS.delaySeconds, "A delay").optional(),
      event: wakeEvent.optional(),
    })
    .refine(
      (i) => (i.delay === undefined) !== (i.event === undefined),
      "Give either delay or event, not both",
    ),
  output: z.object({
    wake: selfWake,
    /** The same wake was already waiting, and nothing was added. */
    existing: z.boolean(),
    now: z.string(),
  }),
  ...own,
});

export const wakesList = defineTool({
  name: "wakes.list",
  annotations: { readOnlyHint: true },
  description:
    "The one-time wakes your Director has set for itself in its current conversation, soonest first. includeEnded adds recent ones that fired, expired or were cancelled.",
  input: z.object({ includeEnded: z.boolean().default(false) }),
  output: z.object({ items: z.array(selfWake), now: z.string() }),
  ...own,
});

export const wakesCancel = defineTool({
  name: "wakes.cancel",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description: "Cancel one of your Director's own wakes before it fires.",
  input: z.object({ wakeId: z.string().min(1).max(160) }),
  output: z.object({ wake: selfWake }),
  ...own,
  auditInput: ["wakeId"],
});
