import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Services (services.md): long-lived processes a space keeps running, supervised by the server. Agents create them
 * through these tools (or `turnpanel call services.create`); people see and control them under Automations.
 */

/** A service's name: what agents and people call it, unique in the space. */
export const SERVICE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const serviceName = z
  .string()
  .regex(
    SERVICE_NAME,
    "Use lowercase letters, digits and dashes (up to 63), starting with a letter or digit.",
  );

/** Signals a service may be asked to stop with; SIGKILL follows after the stop timeout. */
export const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGQUIT", "SIGHUP", "SIGUSR1", "SIGUSR2"] as const;
export const stopSignal = z.enum(STOP_SIGNALS);
export type StopSignal = z.infer<typeof stopSignal>;

export const RESTART_POLICIES = ["always", "on_failure", "never"] as const;
export const restartPolicy = z.enum(RESTART_POLICIES);
export type RestartPolicy = z.infer<typeof restartPolicy>;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const serviceRestart = z
  .object({
    /** `always`: start again whatever the exit. `on_failure`: only after a non-zero exit, a signal or an unhealthy check. */
    policy: restartPolicy.default("on_failure"),
    /** Restarts in a row before the service is marked failed and its creator is told. */
    maxRetries: z.number().int().min(0).max(100).default(5),
    /** The first pause before a restart; it doubles each time, up to `maxBackoffSeconds`. */
    backoffSeconds: z.number().int().min(1).max(3600).default(2),
    maxBackoffSeconds: z.number().int().min(1).max(3600).default(300),
    /** A run at least this long counts as a success: the retries in a row start again from zero. */
    resetAfterSeconds: z.number().int().min(1).max(86_400).default(60),
  })
  .strict();

export const serviceHealthCheck = z
  .object({
    /** `http`: a GET answered 2xx or 3xx. `tcp`: the port accepts a connection. `command`: the command exits 0. */
    type: z.enum(["http", "tcp", "command"]),
    /** For `http`: an address as the space sees it, like http://127.0.0.1:3000/health. */
    url: z
      .url({ protocol: /^https?$/ })
      .max(500)
      .optional(),
    /** For `tcp`: a port in the space. */
    port: z.number().int().min(1).max(65535).optional(),
    /** For `command`: run with /bin/sh -c as the service's user, in its folder. */
    command: z.string().min(1).max(2000).optional(),
    intervalSeconds: z.number().int().min(2).max(3600).default(30),
    timeoutSeconds: z.number().int().min(1).max(120).default(5),
    /** Failed checks in a row that make it unhealthy, which restarts it. */
    failures: z.number().int().min(1).max(20).default(3),
    /** Time after a start before checks count. */
    startSeconds: z.number().int().min(0).max(3600).default(10),
  })
  .strict()
  .superRefine((h, ctx) => {
    const need = { http: "url", tcp: "port", command: "command" } as const;
    const field = need[h.type];
    if (h[field] === undefined)
      ctx.addIssue({ code: "custom", path: [field], message: `A ${h.type} health check needs ${field}.` });
    for (const other of Object.values(need))
      if (other !== field && h[other] !== undefined)
        ctx.addIssue({
          code: "custom",
          path: [other],
          message: `${other} doesn't go with a ${h.type} health check.`,
        });
  });
export type ServiceHealthCheck = z.infer<typeof serviceHealthCheck>;

export const serviceStop = z
  .object({
    signal: stopSignal.default("SIGTERM"),
    /** How long the process tree gets to end after the signal before SIGKILL. */
    timeoutSeconds: z.number().int().min(1).max(300).default(10),
  })
  .strict();

export const serviceLimits = z
  .object({
    /** The most memory (address space) each process may take, in MiB; enforced with `ulimit -v`. */
    memoryMiB: z.number().int().min(16).max(1_048_576).optional(),
    /** CPU priority, 0 (normal) to 19 (lowest), with `nice`. A hard CPU cap needs cgroups, which members don't have. */
    nice: z.number().int().min(0).max(19).optional(),
    /** The most open files per process (`ulimit -n`). */
    openFiles: z.number().int().min(64).max(1_048_576).optional(),
  })
  .strict();

export const serviceLogs = z
  .object({
    /** The most log kept per file, in KiB; the oldest file goes when there are more than `files`. */
    maxKiB: z.number().int().min(16).max(65_536).default(1024),
    files: z.number().int().min(1).max(10).default(2),
  })
  .strict();

export const serviceDefinition = z
  .object({
    name: serviceName,
    description: z.string().max(500).optional(),
    /** A shell command line (run with /bin/sh -c), or a program and its arguments. */
    command: z.union([z.string().min(1).max(8000), z.array(z.string().max(4000)).min(1).max(200)]),
    /** The folder it starts in, as the space sees it; `/work` by default. */
    cwd: z.string().min(1).max(500).optional(),
    /**
     * Environment variables. A value may name the space's variables and secrets as `${NAME}`, which are filled in
     * at each start, so a secret never has to be written here; `$${` is a literal `${`.
     */
    env: z
      .record(z.string().regex(ENV_NAME, "Variable names are letters, digits and _."), z.string().max(8000))
      .default({}),
    /** `space` (the space's service user), or a member's short id: the creator's own by default. */
    runAs: z.string().min(1).max(60).optional(),
    /** Start whenever the space starts (a boot, a restart, TurnPanel starting on a computer with no VM). */
    startOnBoot: z.boolean().default(true),
    restart: serviceRestart.prefault({}),
    healthCheck: serviceHealthCheck.optional(),
    /** The port it listens on in the space, shown with a preview address; `forward` also forwards it for its creator. */
    port: z.number().int().min(1).max(65535).optional(),
    forward: z.boolean().optional(),
    /** Services that must be running (and healthy, when they check) before this one starts. */
    dependsOn: z.array(serviceName).max(20).default([]),
    limits: serviceLimits.prefault({}),
    logs: serviceLogs.prefault({}),
    stop: serviceStop.prefault({}),
  })
  .strict()
  .refine((d) => !d.forward || d.port !== undefined, {
    message: "forward needs a port.",
    path: ["forward"],
  })
  .refine((d) => !d.dependsOn.includes(d.name), {
    message: "A service can't depend on itself.",
    path: ["dependsOn"],
  });
export type ServiceDefinition = z.infer<typeof serviceDefinition>;
export type ServiceDraft = z.input<typeof serviceDefinition>;

export const SERVICE_STATUSES = [
  "starting",
  "running",
  "stopping",
  "stopped",
  "restarting",
  "waiting",
  "failed",
] as const;
export const serviceStatus = z.enum(SERVICE_STATUSES);
export type ServiceStatus = z.infer<typeof serviceStatus>;

export const serviceActor = z.object({
  type: z.enum(["person", "director", "job", "run", "key", "app", "system"]),
  id: z.string(),
  /** The person behind it, when there is one. */
  personId: z.string().nullable(),
  /** A name to show: the person's, or the job's title. */
  name: z.string().nullable(),
});
export type ServiceActor = z.infer<typeof serviceActor>;

export const serviceView = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: serviceStatus,
  /** Why it is in that state, in plain words, or null. */
  statusReason: z.string().nullable(),
  /** Whether someone wants it running (start, restart, create) or stopped (stop). */
  desired: z.enum(["running", "stopped"]),
  health: z.enum(["unknown", "healthy", "unhealthy"]).nullable(),
  pid: z.number().int().nullable(),
  startedAt: z.string().nullable(),
  uptimeSeconds: z.number().int().nullable(),
  /** Restarts TurnPanel made by the restart policy since the service was created. */
  restartCount: z.number().int(),
  /** The restarts in a row now counting toward `restart.maxRetries`. */
  retriesInARow: z.number().int(),
  nextRestartAt: z.string().nullable(),
  lastExitCode: z.number().int().nullable(),
  lastExitSignal: z.string().nullable(),
  lastExitAt: z.string().nullable(),
  port: z.number().int().nullable(),
  /** The space port's preview under the front door, when it has a port. */
  previewPath: z.string().nullable(),
  /** The Linux user it runs as. */
  user: z.string(),
  runAs: z.string(),
  authorization: z.object({
    state: z.enum(["space", "pending", "member"]),
    personId: z.string().nullable(),
    revision: z.string(),
  }),
  createdBy: serviceActor,
  createdAt: z.string(),
  updatedBy: serviceActor.nullable(),
  updatedAt: z.string(),
  definition: serviceDefinition,
});
export type ServiceView = z.infer<typeof serviceView>;

export const serviceLogLine = z.object({
  at: z.string(),
  stream: z.enum(["stdout", "stderr", "system"]),
  text: z.string(),
});
export type ServiceLogLine = z.infer<typeof serviceLogLine>;

/** A service by its id or its name. */
const ref = { id: z.string().min(1).max(100) };

const readExposure = exposedTo("session", "key", "job", "run");
const manageExposure = exposedTo("session", "key", "job");

export const servicesList = defineTool({
  name: "services.list",
  description:
    "List the space's services (long-lived processes TurnPanel keeps running): each one's status (running, stopped, restarting, failed...), PID, uptime, restart count, last exit and port.",
  input: z.object({}),
  output: z.object({ items: z.array(serviceView) }),
  access: "read",
  exposure: readExposure,
  scope: "space",
});

export const serviceProposal = z.object({
  id: z.string().uuid(),
  definition: serviceDefinition,
  by: serviceActor,
  proposedAt: z.string(),
  requiresRestart: z.boolean(),
});
export type ServiceProposal = z.infer<typeof serviceProposal>;

export const servicesGet = defineTool({
  name: "services.get",
  description: "One service by id or name, with its status and its most recent log lines.",
  input: z.object({ ...ref, lines: z.number().int().min(0).max(500).default(50) }),
  output: z.object({
    service: serviceView,
    logs: z.array(serviceLogLine),
    pendingUpdate: serviceProposal.optional(),
  }),
  access: "read",
  exposure: readExposure,
  scope: "space",
  auditInput: ["id"],
});

export const servicesCreate = defineTool({
  name: "services.create",
  director: (input) => (input.definition?.runAs === "space" ? "confirm" : "allow"),
  description:
    "Run something as a service: a long-lived process (a web server, a worker, a database) that TurnPanel keeps running after your job ends, starts again when the space starts (startOnBoot, default true) and restarts after a crash by its restart policy (on_failure by default, with doubling backoff and maxRetries before it is marked failed and its creator is told). command is a shell line or an argv list; env values may name the space's variables and secrets as $\u007bNAME}. Optional: cwd (default /work), healthCheck (http url, tcp port or command; unhealthy restarts it), port (with forward: true to forward it for you, as ports.forward does), dependsOn (services to start first), limits (memoryMiB, nice, openFiles), logs retention, stop signal and timeout. It defaults to the calling member and waits for their approval in the service page before running. With runAs 'space' it starts at once unless start is false. People see and control it under Automations, Services. Read its output with services.logs.",
  input: z.object({ definition: serviceDefinition, start: z.boolean().default(true) }),
  output: z.object({
    service: serviceView,
    /** What forwarding the port answered, when `forward` was asked for. */
    forward: z.object({ ok: z.boolean(), message: z.string().nullable() }).nullable(),
  }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  sink: true,
});

export const servicesUpdate = defineTool({
  name: "services.update",
  description:
    "Change a service's settings. Pass only what changes: top-level keys replace the old ones, and restart, healthCheck, limits, logs and stop merge key by key (null removes healthCheck or port). A running service restarts when the change affects its process (command, cwd, env, runAs, limits, healthCheck); name, description, startOnBoot, restart policy, port, dependsOn and logs take effect without one. Director may edit name, description and restart policy directly. Other Director edits and job edits to member-authorized services require review under the same identity. A proposalId means nothing changed yet. The signed-in member can review it inline in Director or on the service page. Wait for their decision.",
  input: z.object({ ...ref, changes: z.record(z.string(), z.unknown()) }),
  output: z.object({
    service: serviceView,
    restarted: z.boolean(),
    proposalId: z.string().uuid().optional(),
  }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  sink: true,
  auditInput: ["id"],
});

export const servicesReviewUpdate = defineTool({
  name: "services.reviewUpdate",
  description: "Approve or reject the exact settings proposed for a service you authorized.",
  input: z.object({ ...ref, proposalId: z.string().uuid(), approve: z.boolean() }),
  output: z.object({ service: serviceView, restarted: z.boolean() }),
  access: "manage",
  director: "never",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["id", "proposalId", "approve"],
});

export const servicesConsent = defineTool({
  name: "services.consent",
  description:
    "Authorize this service to act as you in its space, or withdraw your authorization and stop it.",
  input: z.object({ ...ref, grant: z.boolean(), revision: z.string().length(64).optional() }),
  output: z.object({ service: serviceView }),
  access: "manage",
  director: "never",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["id", "grant"],
});

export const servicesStart = defineTool({
  name: "services.start",
  description:
    "Start a stopped or failed service (its dependencies first). It clears the restart count of a failed one.",
  input: z.object(ref),
  output: z.object({ service: serviceView }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id"],
});

export const servicesStop = defineTool({
  name: "services.stop",
  description:
    "Stop a service: its stop signal goes to its whole process tree, then SIGKILL after the stop timeout. It stays stopped until started again (or the space starts again, when startOnBoot is on).",
  input: z.object(ref),
  output: z.object({ service: serviceView }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id"],
});

export const servicesRestart = defineTool({
  name: "services.restart",
  description: "Stop a service's whole process tree and start it again.",
  input: z.object(ref),
  output: z.object({ service: serviceView }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id"],
});

export const servicesLogs = defineTool({
  name: "services.logs",
  description:
    "A service's recent output (stdout and stderr, plus TurnPanel's own lines about starts, exits and health checks), oldest first. Secret values are hidden.",
  input: z.object({
    ...ref,
    lines: z.number().int().min(1).max(5000).default(200),
    /** Only lines containing this text. */
    grep: z.string().max(200).optional(),
  }),
  output: z.object({ lines: z.array(serviceLogLine), truncated: z.boolean() }),
  access: "read",
  exposure: readExposure,
  scope: "space",
  auditInput: ["id"],
});

export const servicesDelete = defineTool({
  name: "services.delete",
  director: "confirm",
  description: "Stop a service's whole process tree and delete it with its logs.",
  input: z.object(ref),
  output: z.object({ ok: z.literal(true) }),
  access: "manage",
  exposure: manageExposure,
  scope: "space",
  auditInput: ["id"],
});
