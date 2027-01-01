import { z } from "zod";
import { jobTask } from "./entities.js";
import { machineSpecs } from "./machine.js";
import { titleBarColour } from "./tools/settings.js";

/** Topics on the one WebSocket (api.md §4). */
export const topic = z.union([
  z.templateLiteral(["job:", z.string()]),
  z.templateLiteral(["space:", z.string(), ":jobs"]),
  z.templateLiteral(["space:", z.string(), ":runtime"]),
  z.templateLiteral(["space:", z.string(), ":apps"]),
  z.templateLiteral(["space:", z.string(), ":automations"]),
  z.templateLiteral(["space:", z.string(), ":services"]),
  z.templateLiteral(["space:", z.string(), ":presence"]),
  z.templateLiteral(["space:", z.string(), ":ports"]),
  z.literal("workspace:rail"),
  z.literal("workspace:appearance"),
  z.literal("workspace:notifications"),
  z.literal("workspace:accounts"),
  z.literal("workspace:import"),
  z.literal("workspace:image"),
  z.templateLiteral(["terminal:", z.string(), ":", z.string()]),
  z.templateLiteral(["desktop-job:", z.string().min(1)]),
  z.templateLiteral(["desktop:", z.string().min(1)]),
  z.templateLiteral(["browser:", z.string()]),
  z.templateLiteral(["voice:", z.string()]),
  z.templateLiteral(["actions:", z.string()]),
  z.templateLiteral(["director:", z.string()]),
  z.literal("models"),
]);
export const desktopJobEvent = z.object({ jobId: z.string().min(1).nullable() });
export type Topic = z.infer<typeof topic>;

export const clientFrame = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("sub"),
    id: z.string(),
    topic,
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({ op: z.literal("unsub"), id: z.string() }),
  z.object({ op: z.literal("input"), sub: z.string(), input: z.unknown() }),
  /** A heartbeat: the server answers with pong, so a client can tell a live socket from one that died silently. */
  z.object({ op: z.literal("ping") }),
]);
export type ClientFrame = z.infer<typeof clientFrame>;

export type ServerFrame =
  | { op: "event"; sub: string; event: unknown }
  | { op: "error"; sub: string; code: string; message: string }
  | { op: "pong" };

export type TopicKind =
  | "job"
  | "space-jobs"
  | "space-runtime"
  | "space-presence"
  | "space-ports"
  | "appearance"
  | "rail"
  | "notifications"
  | "accounts"
  | "import"
  | "image"
  | "terminal"
  | "desktop-job"
  | "desktop"
  | "browser"
  | "voice"
  | "actions"
  | "director"
  | "models";

export function parseTopic(t: Topic): { kind: TopicKind; id?: string } {
  if (t === "workspace:appearance") return { kind: "appearance" };
  if (t === "workspace:rail") return { kind: "rail" };
  if (t === "workspace:notifications") return { kind: "notifications" };
  if (t === "workspace:accounts") return { kind: "accounts" };
  if (t === "workspace:import") return { kind: "import" };
  if (t === "workspace:image") return { kind: "image" };
  // `terminal:<spaceId>:<terminalId>`: the id carries the space, the terminal id is checked by the owner.
  if (t.startsWith("terminal:")) return { kind: "terminal", id: t.slice(9) };
  if (t === "models") return { kind: "models" };
  if (t.startsWith("job:")) return { kind: "job", id: t.slice(4) };
  if (t.startsWith("desktop-job:")) return { kind: "desktop-job", id: t.slice(12) };
  if (t.startsWith("desktop:")) return { kind: "desktop", id: t.slice(8) };
  if (t.startsWith("browser:")) return { kind: "browser", id: t.slice(8) };
  if (t.startsWith("voice:")) return { kind: "voice", id: t.slice(6) };
  if (t.startsWith("actions:")) return { kind: "actions", id: t.slice(8) };
  if (t.startsWith("director:")) return { kind: "director", id: t.slice(9) };
  // `space:<id>:runtime`, `:apps`, `:automations` and `:services` share a kind on purpose: all are visible to space members.
  const [, id, sub] = t.split(":");
  return {
    kind:
      sub === "jobs"
        ? "space-jobs"
        : sub === "presence"
          ? "space-presence"
          : sub === "ports"
            ? "space-ports"
            : "space-runtime",
    id,
  };
}

// Event bodies per topic (api.md §4). Job topics carry JobEvent (job-events.md).

/** `workspace:rail`: one space's markers for the signed-in person. */
export const railMarker = z.object({
  spaceId: z.string(),
  /** Approvals and questions this person may answer. */
  attention: z.number().int().nonnegative(),
  running: z.boolean(),
  offline: z.boolean(),
  offlineSince: z.string().optional(),
});
export type RailMarker = z.infer<typeof railMarker>;

/**
 * `workspace:accounts`: which of the signed-in person's accounts with a harness or GitHub is in use changed (a
 * switch, automatic switching, one added, removed or renamed, or its usage ran out), so open account lists, the
 * Tools page and the Usage widget read again (harnesses.md §6, "Several accounts"). Carries no account names and
 * never a credential; each person gets only their own.
 */
export const accountChangedEvent = z.object({
  type: z.literal("account.changed"),
  personId: z.string(),
  /** A harness id, or github. */
  service: z.string(),
});
export type AccountChangedEvent = z.infer<typeof accountChangedEvent>;

/**
 * `workspace:accounts`: a newer usage snapshot (or a failed refresh) of one of the signed-in person's harness
 * accounts is in the server's cache, so an open Usage widget reads `harnesses.usage` again, from that cache, instead
 * of each window asking the provider (harnesses.md §9). Carries no numbers and never a credential.
 */
export const usageChangedEvent = z.object({
  type: z.literal("usage.changed"),
  personId: z.string(),
  harness: z.string(),
});
export type UsageChangedEvent = z.infer<typeof usageChangedEvent>;

/** `space:<spaceId>:jobs`: a job's list entry changed, or the job was deleted. */
export const spaceJobsEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("job.updated"),
    job: z.object({
      id: z.string(),
      title: z.string(),
      status: z.string(),
      resumesAt: z.string().optional(),
      harness: z.string(),
      /** Who owns it now; it changes when someone takes the job over (jobs.md section 9). */
      ownerId: z.string().optional(),
      archivedAt: z.string().nullable(),
      updatedAt: z.string().optional(),
      /** As on Job: present (an empty list when none) whenever the job has a task projection. */
      tasks: z.array(jobTask).optional(),
    }),
  }),
  z.object({ type: z.literal("job.deleted"), jobId: z.string() }),
  /**
   * A job's terminals changed: one started, its state changed, it ended or it was forgotten (terminal.md, "UI and
   * guidance"). It carries nothing else; open sidebars read `terminal.list` again.
   */
  z.object({ type: z.literal("terminals.changed") }),
]);
export type SpaceJobsEvent = z.infer<typeof spaceJobsEvent>;

/** `space:<spaceId>:runtime`: VM status, metrics every 5 seconds, and listening ports. */
export const spaceRuntimeEvent = z.object({
  status: z.enum(["stopped", "starting", "running", "stopping", "restarting", "crashed", "unavailable"]),
  metrics: z
    .object({
      specs: machineSpecs.optional(),
      cpuCores: z.number().optional(),
      workDisk: z.object({ used: z.number(), total: z.number() }).optional(),
      cpuPercent: z.number(),
      memoryUsedMiB: z.number(),
      memoryTotalMiB: z.number(),
      /** The space folder alone. For containers the disk fields below describe the shared filesystem. */
      containerDiskBytes: z.number().nonnegative().optional(),
      diskUsedGiB: z.number(),
      diskTotalGiB: z.number(),
      /**
       * Processes the space's kernel killed for want of memory since it started (its cgroup's, for a container).
       * Absent when its agent doesn't report it.
       */
      oomKills: z.number().int().nonnegative().optional(),
    })
    .optional(),
  ports: z
    .array(
      z.object({
        port: z.number().int(),
        processName: z.string().optional(),
        /** The job whose process started it, when the space's agent could tell (vm-networking.md section 5). */
        jobId: z.string().optional(),
      }),
    )
    .optional(),
});
export type SpaceRuntimeEvent = z.infer<typeof spaceRuntimeEvent>;

/**
 * `space:<spaceId>:apps`: live data for open apps (apps.md §2). Each event is for one app; the host page
 * filters by the app's grants before the app sees it. `personId` marks a person-scope change, which only that
 * person's copy of the app receives. `job.status` (`{ jobId, status, reason? }`) is sent for the jobs the app
 * started, to the person who owns the job. `app.transfer` (`{ transferId, step, done, total }`, bytes) is the progress of
 * a copy or move of the app to another space, for the person who started it (apps.md section 3b). Access follows the
 * space's runtime topic: membership.
 */
export const spaceAppsEvent = z.object({
  appId: z.string(),
  topic: z.enum(["db.changed", "storage.changed", "app.changed", "job.status", "app.transfer"]),
  data: z.record(z.string(), z.unknown()),
  personId: z.string().optional(),
});
export type SpaceAppsEvent = z.infer<typeof spaceAppsEvent>;

/**
 * `space:<spaceId>:automations`: an automation's consent changed (granted, withdrawn or reset), so open lists read
 * again. Access follows the space's runtime topic: membership.
 */
export const spaceAutomationsEvent = z.object({
  type: z.literal("automation.changed"),
  automationId: z.string(),
});
export type SpaceAutomationsEvent = z.infer<typeof spaceAutomationsEvent>;

/**
 * `space:<spaceId>:services`: a service's state changed (read `services.list` again), or it printed lines, which an
 * open log view appends (services.md). Access follows the space's runtime topic: membership. Secret values are
 * already hidden in the lines.
 */
export const spaceServicesEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("service.changed"), serviceId: z.string() }),
  z.object({
    type: z.literal("service.log"),
    serviceId: z.string(),
    lines: z.array(
      z.object({ at: z.string(), stream: z.enum(["stdout", "stderr", "system"]), text: z.string() }),
    ),
  }),
]);
export type SpaceServicesEvent = z.infer<typeof spaceServicesEvent>;

/**
 * `space:<spaceId>:presence`: who is in the space, one event with everyone each time it changes. Subscribing is
 * what puts you in the space. A client sends `presenceInput` up its subscription to say which job it has open and
 * whether it is typing there. Typing lapses after a few seconds unless it is repeated.
 */
export const presenceEvent = z.object({
  type: z.literal("presence"),
  people: z.array(
    z.object({
      personId: z.string(),
      name: z.string(),
      /** The job this person has open, if any. */
      jobId: z.string().nullable(),
      /** The job they are typing in, if any. */
      typingJobId: z.string().nullable(),
    }),
  ),
});
export type PresenceEvent = z.infer<typeof presenceEvent>;

export const presenceInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("viewing"), jobId: z.string().nullable() }),
  z.object({ type: z.literal("typing"), jobId: z.string(), typing: z.boolean() }),
]);
export type PresenceInput = z.infer<typeof presenceInput>;

/**
 * `actions:<personId>`: actions a job, program or app asked this person's open windows to do (actions.md). Only that
 * person may subscribe. A window that is showing does it; a hidden one ignores it.
 */
export const actionRunEvent = z.object({
  type: z.literal("action.run"),
  /** The `actions.run` call's request id. */
  requestId: z.string(),
  id: z.string(),
  params: z.record(z.string(), z.string()),
  /** Who asked, for the line the window shows. */
  from: z.object({
    caller: z.enum(["session", "key", "job", "run", "app", "director"]),
    spaceId: z.string().optional(),
    jobId: z.string().optional(),
    appId: z.string().optional(),
  }),
});
export type ActionRunEvent = z.infer<typeof actionRunEvent>;

/**
 * `director:<personId>`: the person's Director status may have changed (state, attention, budget, settings), so
 * `director.get` should be read again (director.md section 11). Only that person may subscribe.
 */
export const directorChangedEvent = z.object({ type: z.literal("director.changed") });
export type DirectorChangedEvent = z.infer<typeof directorChangedEvent>;

/** Public appearance only, delivered initially and after a settled directory change. */
export const workspaceAppearance = z.object({ titleBarColour });
export type WorkspaceAppearance = z.infer<typeof workspaceAppearance>;

export const desktopClipboardLimit = 128 * 1024;
const clipboardText = z
  .string()
  .min(1)
  .max(desktopClipboardLimit)
  .refine((text) => !text.includes("\0") && new TextEncoder().encode(text).length <= desktopClipboardLimit);
export const desktopClipboardReply = z
  .object({
    id: z.int().positive(),
    status: z.enum(["copied", "empty", "tooLarge", "failed", "interrupt", "pasted"]),
    text: clipboardText.optional(),
  })
  .strict();
export type DesktopClipboardReply = z.infer<typeof desktopClipboardReply>;

/** Inputs to a member's desktop. Only fixed actions reach the compositor. */
export const desktopInput = z.union([
  z.object({ action: z.enum(["copy", "cut"]), id: z.int().positive(), terminalCopy: z.boolean() }).strict(),
  z
    .object({ action: z.literal("paste"), id: z.int().positive(), text: clipboardText, plain: z.boolean() })
    .strict(),
  z.object({ action: z.literal("video"), codec: z.enum(["h264", "jpeg"]) }).strict(),
  z.object({ action: z.literal("ack"), seq: z.number().int().positive() }).strict(),
  z.object({ action: z.enum(["take", "release", "browser"]) }).strict(),
  z
    .object({
      action: z.literal("scroll"),
      x: z.int().min(0).max(1279),
      y: z.int().min(0).max(799),
      button: z.union([z.literal(4), z.literal(5)]),
      distance: z.number().positive().max(1600).optional(),
    })
    .strict(),
  z
    .object({
      action: z.enum(["move", "down", "up"]),
      x: z.int().min(0).max(1279),
      y: z.int().min(0).max(799),
      button: z.int().min(1).max(5),
    })
    .strict(),
  z
    .object({
      action: z.literal("key"),
      key: z
        .string()
        .regex(
          /^(?:[a-zA-Z0-9]|F(?:[1-9]|1[0-2])|Return|space|BackSpace|Tab|Escape|Delete|Left|Right|Up|Down|Home|End|Page_Up|Page_Down)$/,
        ),
      mods: z.array(z.enum(["ctrl", "shift", "alt", "logo"])).max(4),
    })
    .strict(),
  z.object({ action: z.literal("text"), text: z.string().min(1).max(4096) }).strict(),
]);
export type DesktopInput = z.infer<typeof desktopInput>;
