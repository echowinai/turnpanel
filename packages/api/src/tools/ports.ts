import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Port forwarding (vm-networking.md section 5a): a space port reached on the selected forwarding host.
 * A server listener works without a desktop app. A device (the desktop app or `turnpanel forward`)
 * listens on its own loopback and carries each connection to the space through the tunnel at
 * `portTunnelPath`. Forwards are private: only the person who made one can use its tunnel.
 */

export const port = z.number().int().min(1).max(65535);

/** A device's own id (the desktop app or the CLI make one up and keep it), so each realises only its own forwards. */
export const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const deviceId = z.string().regex(DEVICE_ID, "A device id is 1 to 64 letters, digits, _ and -.");

/** The supported host choices. A browser cannot bind its own computer. */
export const forwardingHost = z.enum(["server", "device"]);
export const forwardExecution = z.object({
  state: z.enum(["pending", "binding", "listening", "disconnected", "failed"]),
  host: z.string(),
  bindAddress: z.string().nullable(),
  port: port.nullable(),
  /** HTTP convenience URL for this TCP endpoint, not an authenticated preview. Loopback is on the named host. */
  url: z.string().nullable(),
  error: z.string().nullable(),
});
export type ForwardExecution = z.infer<typeof forwardExecution>;
export const serverForwardingHost = z.object({ name: z.string(), addresses: z.array(z.string()) });

export const portForward = z.object({
  spaceId: z.string(),
  /** Absent on existing desktop/CLI forwards. */
  host: forwardingHost.optional(),
  /** The port in the space. */
  port,
  /** The port asked for on the computer; null means the same as the space's. The next free one is used when taken. */
  localPort: port.nullable(),
  /** The port the device actually listens on, as it last reported; null until it has. */
  boundPort: port.nullable(),
  /** Opened again the next time the app opens. Off by default: a forward ends with the app. */
  keep: z.boolean(),
  /**
   * Shared on the local network: the device listens on its network instead of only on 127.0.0.1, so other devices
   * there reach it. Off by default; only the person turns it on, never an agent or an automatic forward.
   */
  allowLan: z.boolean(),
  /** While shared, the one address of the device to listen on; null means every interface. */
  bindAddress: z.string().nullable(),
  /**
   * An agent asked to share it on the local network and the person hasn't answered: it stays on the computer only
   * until they approve (`ports.confirm` with `share`, or turning sharing on themselves). Null when nobody asked.
   */
  lanRequest: z
    .object({ bindAddress: z.string().nullable(), jobId: z.string().nullable(), at: z.string() })
    .nullable(),
  /**
   * Where the device last said it listens: `127.0.0.1` (this computer only), `::` or `0.0.0.0` (every interface)
   * or one address. Null until a device that reports it has.
   */
  listenAddress: z.string().nullable(),
  /** Why the device couldn't listen where the forward should (the port is taken there), until it can. */
  lanError: z.string().nullable(),
  /** The device that runs it; null until one of the person's devices takes it (an agent's request). */
  device: z.string().nullable(),
  /** `pending`: an agent asked and the person hasn't answered yet. */
  status: z.enum(["pending", "active"]),
  requestedBy: z.object({ type: z.enum(["person", "job"]), jobId: z.string().optional() }),
  createdAt: z.string(),
});
export type PortForward = z.infer<typeof portForward>;

/**
 * Where a forward stands on the local network, in one word every surface shows the same way (`lanStatus`):
 * `local` this computer only; `requested` an agent asked to share it and the person hasn't answered; `enabling` the
 * person shared it and the device hasn't moved its listener yet; `shared` the device listens on the network;
 * `disabling` taken back, the device still listens on the network; `failed` the device couldn't listen there;
 * `unavailable` the organization turned sharing off.
 */
export const LAN_STATES = [
  "local",
  "requested",
  "enabling",
  "shared",
  "disabling",
  "failed",
  "unavailable",
] as const;
export type LanState = (typeof LAN_STATES)[number];

export const lanStatusSchema = z.object({
  state: z.enum(LAN_STATES),
  /** In words, for a person: why it is in that state and what to do. Null when there is nothing to say. */
  reason: z.string().nullable(),
});
export type LanStatus = z.infer<typeof lanStatusSchema>;

/** What the organization's `lan_sharing` off means for a person, wherever it shows. */
export const LAN_OFF_REASON =
  "Your organization has turned off sharing ports on the local network. Forwards listen on their host loopback only.";

/** 127.0.0.0/8 and ::1: the computer only. */
export const isLoopback = (address: string) => address === "::1" || /^127\./.test(address);

/**
 * The one reading of a forward's sharing (vm-networking.md section 5a), from what the server keeps and what the
 * device last reported. `f` is the forward as stored, before `lan_sharing` off hides its choice.
 */
export function lanStatus(
  f: Pick<
    PortForward,
    "port" | "host" | "allowLan" | "bindAddress" | "lanRequest" | "listenAddress" | "lanError" | "device"
  >,
  lanSharing: boolean,
): LanStatus {
  const listen = f.listenAddress;
  const onNetwork = listen !== null && !isLoopback(listen);
  if (!lanSharing) {
    if (onNetwork)
      return {
        state: "disabling",
        reason: `${LAN_OFF_REASON} Waiting for the device to take port ${f.port} back.`,
      };
    return f.allowLan || f.lanRequest
      ? { state: "unavailable", reason: LAN_OFF_REASON }
      : { state: "local", reason: null };
  }
  if (f.lanError) return { state: "failed", reason: f.lanError };
  if (f.lanRequest && !f.allowLan)
    return {
      state: "requested",
      reason: `An agent asked to share port ${f.port} on the local network. It stays on the person's computer only until they approve it on the Ports page.`,
    };
  if (f.allowLan) {
    if (f.device === null && !("host" in f && f.host === "server"))
      return {
        state: "enabling",
        reason: "Waiting for a desktop app or CLI on the selected device to take this forward.",
      };
    // A device that doesn't report where it listens (an older one) listens before it records a forward.
    const there =
      (listen === null && f.device !== null) ||
      (f.bindAddress
        ? listen === f.bindAddress
        : onNetwork && (f.host === "server" || listen === "::" || listen === "0.0.0.0"));
    return there
      ? { state: "shared", reason: null }
      : {
          state: "enabling",
          reason:
            f.host === "server"
              ? "Waiting for the listener on the server to move onto its network."
              : "Waiting for the device to listen on the network. It shares when the desktop app is open.",
        };
  }
  if (onNetwork)
    return {
      state: "disabling",
      reason: "Waiting for the device to take its listener back to the computer.",
    };
  return { state: "local", reason: null };
}

/** A forward as the server answers with it: its sharing read for you (`lanStatus`). */
export const portForwardOut = portForward.extend({
  lan: lanStatusSchema,
  execution: forwardExecution.optional(),
});
export type PortForwardOut = z.infer<typeof portForwardOut>;

export const listeningPort = z.object({
  port,
  processName: z.string(),
  /** The Linux user that opened it. */
  user: z.string(),
  /** The job whose process started the server, when the space's agent could tell. */
  jobId: z.string().nullable(),
  jobTitle: z.string().nullable(),
});
export type ListeningPort = z.infer<typeof listeningPort>;

/** An IPv4 or IPv6 address of the device, for a forward shared on one interface only. */
export const bindAddress = z.union([z.ipv4(), z.ipv6()]);

export const portSettings = z.object({
  /** Forward every new port in this space without asking. Off by default. */
  autoForward: z.boolean(),
  /** The person allowed agents to forward ports in this space (asked the first time). */
  agentAllowed: z.boolean(),
  /**
   * Forwards the person adds by hand start shared on the local network. Off by default. Automatic forwards and
   * agents' forwards never are.
   */
  lanByDefault: z.boolean(),
});
export type PortSettings = z.infer<typeof portSettings>;

/** Where a space port's HTTP preview is served through the front door (vm-networking.md section 5). */
export const portPreviewPath = (spaceId: string, p: number) =>
  `/spaces/${encodeURIComponent(spaceId)}/ports/${p}/`;

/** The WebSocket a device opens per connection; each binary message is bytes of the TCP stream. */
export const portTunnelPath = (spaceId: string, p: number) =>
  `/api/v1/spaces/${encodeURIComponent(spaceId)}/ports/${p}/connect`;

/** `space:<spaceId>:ports`: the person's forwards in the space changed; read `ports.list` again. Own events only. */
export const portsChangedEvent = z.object({ type: z.literal("forwards.changed"), personId: z.string() });
export type PortsChangedEvent = z.infer<typeof portsChangedEvent>;

export const portsList = defineTool({
  name: "ports.list",
  description:
    "List the ports listening in the space (with the program and the job that started each) and your own port forwards. Use it before ports.forward to find a dev server's port.",
  input: z.object({}),
  output: z.object({
    /** The space runs directly on its node (Computer, a local space): its ports are the node's own. */
    onHost: z.boolean(),
    listening: z.array(listeningPort),
    forwards: z.array(portForwardOut),
    settings: portSettings,
    /** The organization lets people share forwards on their local network (`lan_sharing`). */
    lanSharing: z.boolean(),
    serverHost: serverForwardingHost.optional(),
  }),
  access: "read",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
});

export const portsForward = defineTool({
  name: "ports.forward",
  description:
    "Forward a TCP port from the space to the selected host. Without a device id it listens on the TurnPanel server, not automatically on the browser user's computer. `forward.execution` reports the host, actual address, port, readiness and errors. The default is loopback on that host (a dev server, an API, a database). Works for any TCP service. When an agent asks, the person confirms the first time; the answer says whether they still have to. Also returns the private HTTPS preview address for web servers. Sharing on the person's local network is their choice: when an agent passes `allowLan: true` the forward stays on their computer and the request waits for them to approve it; `lan` in the answer says where it stands (requested, shared, failed, unavailable) and why, and `lan.action` is a button to show them (an <action> tag) that opens the forward's sharing control. Forwarding again without `allowLan` keeps what they chose; `allowLan: false` stops sharing.",
  input: z.object({
    port,
    /** Defaults to the server without a device id. Device means a desktop app or CLI must run the listener. */
    host: forwardingHost.optional(),
    /** A different port on the computer; by default the same, or the next free one. */
    localPort: port.optional(),
    keep: z.boolean().optional(),
    /**
     * Share it on the local network (off by default). False takes it back to this computer only. From an agent,
     * true asks the person, who approves it on the Ports page.
     */
    allowLan: z.boolean().optional(),
    /** While shared, listen on this one address of the device only; null for every interface. */
    bindAddress: bindAddress.nullable().optional(),
    /** Sent by the device that runs the forward; agents leave it out. */
    device: deviceId.optional(),
    /** The device reports the port it listens on. */
    boundPort: port.optional(),
    /** The device reports the address it listens on (`127.0.0.1`, `::`, `0.0.0.0` or one address). */
    listenAddress: bindAddress.optional(),
    /** The device reports why it couldn't listen where the forward should, or null once it does. */
    lanError: z.string().max(500).nullable().optional(),
  }),
  output: z.object({
    forward: portForwardOut,
    /** True while the person still has to allow it. */
    needsConfirmation: z.boolean(),
    /** Sharing on the local network: what this call asked for, where the forward stands, and what the person can do. */
    lan: lanStatusSchema.extend({
      /** What this call asked for: true, false, or null when it didn't say. */
      requested: z.boolean().nullable(),
      /** Whether the forward is meant to be shared now (the person's approved choice). */
      allowLan: z.boolean(),
      bindAddress: z.string().nullable(),
      listenAddress: z.string().nullable(),
      /** The device that runs it; null until one of the person's desktop apps takes it. */
      device: z.string().nullable(),
      /** The person still has to approve sharing. */
      needsPerson: z.boolean(),
      /** A button for the person: opens this forward's sharing control on the Ports page. */
      action: z.object({ id: z.literal("ports.open"), params: z.object({ port: z.string() }) }).nullable(),
    }),
    /** The preview path under the front door, for HTTP servers. */
    previewPath: z.string(),
  }),
  access: "act",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  sink: true,
  auditInput: ["port", "localPort", "keep", "allowLan", "bindAddress"],
});

export const portsConfirm = defineTool({
  name: "ports.confirm",
  description:
    "Answer an agent's request to forward a port. Allowing it also lets agents forward ports in this space from now on without asking. With `share`, answers its request to share the forward on the local network instead.",
  input: z.object({
    port,
    host: forwardingHost.optional(),
    allow: z.boolean(),
    device: deviceId.optional(),
    /** Answer the request to share it on the local network (`lanRequest`), not the request to forward it. */
    share: z.boolean().optional(),
  }),
  output: z.object({ forward: portForwardOut.nullable() }),
  access: "act",
  director: (input) => (input.share ? "never" : "allow"),
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["port", "allow", "share"],
});

export const portsStop = defineTool({
  name: "ports.stop",
  description:
    "Stop forwarding a port. With host, stops only that host type; with device, only that device. Without either, stops it on all your hosts. The server keeps running: stop it with terminal.stop when you started it with terminal.start, else end its process yourself.",
  input: z.object({ port, host: forwardingHost.optional(), device: deviceId.optional() }),
  output: z.object({ stopped: z.number().int() }),
  access: "act",
  exposure: exposedTo("session", "key", "job"),
  scope: "space",
  auditInput: ["port"],
});

export const portsSettings = defineTool({
  name: "ports.settings",
  description:
    "Change your port forwarding settings for this space: forward every new port without asking, whether agents may forward ports, and whether forwards you add start shared on your local network.",
  input: portSettings.partial(),
  output: portSettings,
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["autoForward", "agentAllowed", "lanByDefault"],
});

export const portsMine = defineTool({
  name: "ports.mine",
  description:
    "Your port forwards in every space, for a device to restore its kept forwards when it starts. Give the device to get only its own and the ones no device has taken yet.",
  input: z.object({ device: deviceId.optional() }),
  output: z.object({ forwards: z.array(portForwardOut.extend({ spaceName: z.string() })) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});
