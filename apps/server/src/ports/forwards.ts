import { ApiError, type Principal, portTools, type Topic } from "@turnpanel/api";
import type { CallContext, ToolRegistry } from "../registry/registry.js";
import type { GuestPort } from "../runtime/types.js";
import type { Database } from "../storage/database.js";

type PortForward = portTools.PortForward;
type PortForwardOut = portTools.PortForwardOut;
type PortSettings = portTools.PortSettings;

/** What `ports.forward` answers about sharing on the local network (the tool's `lan`). */
type LanAnswer = portTools.LanStatus & {
  requested: boolean | null;
  allowLan: boolean;
  bindAddress: string | null;
  listenAddress: string | null;
  device: string | null;
  needsPerson: boolean;
  action: { id: "ports.open"; params: { port: string } } | null;
};

/** The `space_settings` key behind port forwarding (data-schemas.md section 3): each person's forwards and settings. */
export const PORT_FORWARDS_KEY = "port_forwards";

/** A person may not hold more forwards than this in one space. */
const MAX_PER_PERSON = 32;

interface PersonPorts {
  forwards: PortForward[];
  settings: PortSettings;
}

const DEFAULT_SETTINGS: PortSettings = { autoForward: false, agentAllowed: false, lanByDefault: false };

const LAN_OFF = portTools.LAN_OFF_REASON;
const hostOf = (f: Pick<PortForward, "host" | "device">) =>
  f.host ?? (f.device === null ? "server" : "device");

function readAll(db: Database): Record<string, PersonPorts> {
  const row = db.get<{ value: string }>("select value from space_settings where key = ?", [
    PORT_FORWARDS_KEY,
  ]);
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, PersonPorts>) : {};
  } catch {
    return {};
  }
}

function writeAll(db: Database, all: Record<string, PersonPorts>): void {
  db.run(
    "insert into space_settings (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
    [PORT_FORWARDS_KEY, JSON.stringify(all)],
  );
}

function personPorts(all: Record<string, PersonPorts>, personId: string): PersonPorts {
  const found = all[personId];
  return {
    // Forwards kept before sharing on one address, agents' sharing requests or devices reporting where they
    // listen existed lack those fields: every interface when shared, nobody asked, not reported.
    forwards: Array.isArray(found?.forwards)
      ? found.forwards.map((f) => ({
          ...f,
          host: hostOf(f),
          bindAddress: f.bindAddress ?? null,
          lanRequest: f.lanRequest ?? null,
          listenAddress: f.listenAddress ?? null,
          lanError: f.lanError ?? null,
        }))
      : [],
    settings: { ...DEFAULT_SETTINGS, ...(found?.settings ?? {}) },
  };
}

export interface PortForwardingDeps {
  /** The space's database. */
  db(spaceId: string): Database;
  /** No VM: the space runs on its node's host, so its ports are the node's own. */
  onHost(spaceId: string): boolean;
  /** What listens in the space now; empty while its VM isn't running. */
  listPorts(spaceId: string): Promise<GuestPort[]>;
  /** A job's title, for "started by"; undefined when there is no such job here. */
  jobTitle(spaceId: string, jobId: string): string | undefined;
  /** The spaces on this node the person is a member of, for ports.mine. */
  spacesOf(personId: string): { id: string; name: string }[];
  /** Whether the organization lets people share forwards on their local network (`lan_sharing`). Absent: it does. */
  lanSharing?(): boolean;
  publish(topic: Topic, event: unknown): void;
  now?: () => Date;
}

/**
 * Who forwards which port of a space to their own computer (vm-networking.md section 5a). The forwards themselves
 * run on the person's device; this keeps the list each device works from, the person's answers to agents, and
 * decides who may open a tunnel (`mayTunnel`).
 */
export class PortForwarding {
  private readonly now: () => Date;
  server?: import("./server-forwards.js").ServerForwards;

  /** All server requests on this node. Authorization is checked again by the tunnel before binding or use. */
  serverRequests(spaces: readonly string[]): import("./server-forwards.js").ServerForwardRequest[] {
    return spaces.flatMap((spaceId) =>
      Object.entries(readAll(this.d.db(spaceId))).flatMap(([personId]) =>
        this.forwards(spaceId, personId)
          .filter((f) => f.host === "server")
          .map((forward) => ({ personId, forward })),
      ),
    );
  }

  /** Kept server forwards restart; transient ones ended with the old process. Never trust persisted readiness. */
  restoreServer(spaces: readonly string[]): void {
    for (const spaceId of spaces) {
      const db = this.d.db(spaceId);
      const all = readAll(db);
      for (const mine of Object.values(all))
        mine.forwards = mine.forwards.filter(
          (f) => hostOf(f) !== "server" || f.keep || f.status === "pending",
        );
      if (Object.keys(all).length) writeAll(db, all);
    }
  }

  constructor(private readonly d: PortForwardingDeps) {
    this.now = d.now ?? (() => new Date());
  }

  private update<T>(spaceId: string, personId: string, fn: (mine: PersonPorts) => T): T {
    const db = this.d.db(spaceId);
    return db.transaction(() => {
      const all = readAll(db);
      const mine = personPorts(all, personId);
      const result = fn(mine);
      all[personId] = mine;
      writeAll(db, all);
      return result;
    });
  }

  private read(spaceId: string, personId: string): PersonPorts {
    return personPorts(readAll(this.d.db(spaceId)), personId);
  }

  private changed(spaceId: string, personId: string): void {
    this.d.publish(`space:${spaceId}:ports`, { type: "forwards.changed", personId });
  }

  onHost(spaceId: string): boolean {
    return this.d.onHost(spaceId);
  }

  lanSharing(): boolean {
    return this.d.lanSharing?.() !== false;
  }

  async list(spaceId: string): Promise<portTools.ListeningPort[]> {
    if (this.d.onHost(spaceId)) return [];
    const ports = await this.d.listPorts(spaceId).catch(() => [] as GuestPort[]);
    return ports.map((p) => {
      const jobId = p.jobId ?? null;
      return {
        port: p.port,
        processName: p.processName || "Unknown program",
        user: p.user,
        jobId,
        jobTitle: jobId ? (this.d.jobTitle(spaceId, jobId) ?? null) : null,
      };
    });
  }

  /**
   * A forward as answered: its sharing read (`lan`). While the organization doesn't allow sharing on the local
   * network it reads as not shared, so each device takes its listener back to its own computer; the choice comes
   * back if it is allowed again.
   */
  private out(f: PortForward, personId?: string): PortForwardOut {
    const allowed = this.lanSharing();
    let effective: PortForwardOut = { ...f, lan: portTools.lanStatus(f, allowed) };
    if (f.host === "server" && this.server && personId) {
      const execution = this.server.execution(personId, effective);
      effective = {
        ...effective,
        execution,
        boundPort: execution.port,
        listenAddress: execution.bindAddress,
        lanError: execution.error,
      };
    }
    const lan = portTools.lanStatus(effective, allowed);
    f = effective;
    return allowed ? { ...f, lan } : { ...f, allowLan: false, bindAddress: null, lanRequest: null, lan };
  }

  /** The person's forwards. */
  forwards(spaceId: string, personId: string): PortForwardOut[] {
    return this.read(spaceId, personId).forwards.map((f) => this.out(f, personId));
  }

  settings(spaceId: string, personId: string): PortSettings {
    return this.read(spaceId, personId).settings;
  }

  setSettings(spaceId: string, personId: string, input: Partial<PortSettings>): PortSettings {
    const out = this.update(spaceId, personId, (mine) => {
      if (input.autoForward !== undefined) mine.settings.autoForward = input.autoForward;
      if (input.agentAllowed !== undefined) mine.settings.agentAllowed = input.agentAllowed;
      if (input.lanByDefault !== undefined) mine.settings.lanByDefault = input.lanByDefault;
      return { ...mine.settings };
    });
    this.changed(spaceId, personId);
    return out;
  }

  /**
   * Adds or changes a forward. A person's device names itself and the forward is active at once; an agent's
   * request (`fromJob`) waits for the person unless they already allowed agents in this space, and has no device
   * until one of the person's devices takes it. Only the person shares a forward on the local network: an agent's
   * `allowLan: true` is recorded as a request (`lanRequest`) the person approves or declines, and the forward stays
   * on the computer until then; its `allowLan: false` withdraws that request but never takes back what the person
   * shared. Forwarding again keeps what the person chose. `lan` says when sharing changed, for the activity.
   */
  forward(
    spaceId: string,
    personId: string,
    input: {
      port: number;
      host?: "server" | "device" | undefined;
      localPort?: number | undefined;
      keep?: boolean | undefined;
      allowLan?: boolean | undefined;
      bindAddress?: string | null | undefined;
      device?: string | undefined;
      boundPort?: number | undefined;
      listenAddress?: string | undefined;
      lanError?: string | null | undefined;
    },
    fromJob?: string,
  ): {
    forward: PortForwardOut;
    needsConfirmation: boolean;
    created: boolean;
    lan?: "shared" | "unshared" | "moved" | "requested";
    answer: LanAnswer;
  } {
    const allowed = this.lanSharing();
    if (input.host === "server" && input.device)
      throw new ApiError("invalid_input", "A server forward cannot also name a device.");
    if (!fromJob && input.allowLan === true && !allowed) throw new ApiError("forbidden", LAN_OFF);
    // An agent never decides how the person's computer is exposed: it may only ask.
    const asks = Boolean(fromJob) && input.allowLan === true && allowed;
    const allowLan = fromJob ? undefined : input.allowLan;
    const bindAddress = fromJob ? undefined : input.bindAddress;
    const request = (): NonNullable<PortForward["lanRequest"]> => ({
      bindAddress: input.bindAddress ?? null,
      jobId: fromJob && fromJob !== "job" ? fromJob : null,
      at: this.now().toISOString(),
    });
    const out = this.update(
      spaceId,
      personId,
      (
        mine,
      ): {
        forward: PortForward;
        created: boolean;
        lan?: "shared" | "unshared" | "moved" | "requested";
      } => {
        const device = fromJob ? null : (input.device ?? null);
        // A device taking a forward nobody runs yet (an agent's, once allowed) takes it over rather than adding one.
        // An agent asking for a port the person already forwards (or already asked for) gets that forward back.
        const host = input.host ?? (device ? "device" : "server");
        const existing = fromJob
          ? (mine.forwards.find((f) => f.port === input.port && f.status === "active") ??
            mine.forwards.find((f) => f.port === input.port))
          : (mine.forwards.find(
              (f) => f.port === input.port && f.device === device && (f.host ?? "device") === host,
            ) ??
            (device ? mine.forwards.find((f) => f.port === input.port && f.device === null) : undefined));
        if (existing) {
          const before = { allowLan: existing.allowLan, bindAddress: existing.bindAddress };
          if (fromJob) {
            if (asks) {
              // Already shared where it asked (or anywhere, when it named no address): nothing to ask.
              const asked = input.bindAddress ?? null;
              const have = existing.allowLan && (asked === null || existing.bindAddress === asked);
              if (have) existing.lanRequest = null;
              else {
                existing.lanRequest = request();
                return { forward: { ...existing }, created: false, lan: "requested" };
              }
            } else if (input.allowLan === false) existing.lanRequest = null;
            return { forward: { ...existing }, created: false };
          }
          if (existing.status === "pending")
            throw new ApiError(
              "conflict",
              `An agent asked to forward port ${input.port}. Allow or decline it first (ports.confirm).`,
            );
          if ((existing.host ?? "device") !== host && allowLan === undefined) existing.allowLan = false;
          existing.device = device;
          existing.host = host;
          if (input.localPort !== undefined) existing.localPort = input.localPort;
          if (input.keep !== undefined) existing.keep = input.keep;
          if (input.boundPort !== undefined) existing.boundPort = input.boundPort;
          if (input.listenAddress !== undefined) existing.listenAddress = input.listenAddress;
          // The person's own choice answers an agent's request either way.
          if (allowLan !== undefined) existing.lanRequest = null;
          if (allowLan !== undefined) existing.allowLan = allowLan;
          if (!existing.allowLan) existing.bindAddress = null;
          else if (bindAddress !== undefined) existing.bindAddress = bindAddress;
          if (input.lanError !== undefined) existing.lanError = input.lanError;
          else if (allowLan !== undefined || before.bindAddress !== existing.bindAddress)
            existing.lanError = null;
          const lan =
            before.allowLan !== existing.allowLan
              ? existing.allowLan
                ? "shared"
                : "unshared"
              : existing.allowLan && before.bindAddress !== existing.bindAddress
                ? "moved"
                : undefined;
          return { forward: { ...existing }, created: false, ...(lan ? { lan } : {}) };
        }
        if (mine.forwards.length >= MAX_PER_PERSON)
          throw new ApiError(
            "quota_exceeded",
            `You forward ${MAX_PER_PERSON} ports from this space already. Stop one first.`,
          );
        const forward: PortForward = {
          spaceId,
          host,
          port: input.port,
          localPort: input.localPort ?? null,
          boundPort: input.boundPort ?? null,
          keep: input.keep ?? false,
          allowLan: allowLan ?? false,
          bindAddress: allowLan ? (bindAddress ?? null) : null,
          lanRequest: asks ? request() : null,
          listenAddress: fromJob ? null : (input.listenAddress ?? null),
          lanError: fromJob ? null : (input.lanError ?? null),
          device,
          status: fromJob && !mine.settings.agentAllowed ? "pending" : "active",
          requestedBy: fromJob ? { type: "job", jobId: fromJob } : { type: "person" },
          createdAt: this.now().toISOString(),
        };
        mine.forwards.push(forward);
        return { forward: { ...forward }, created: true, ...(asks ? { lan: "requested" as const } : {}) };
      },
    );
    this.changed(spaceId, personId);
    const forward = this.out(out.forward, personId);
    const requested = input.allowLan === undefined ? null : input.allowLan;
    // A job asking while the organization doesn't allow sharing is told so, not given a forward that seems shared.
    // Nor one asking to stop sharing what the person shared: that stays their choice.
    const blocked =
      fromJob && input.allowLan === true && !allowed
        ? { state: "unavailable" as const, reason: LAN_OFF }
        : fromJob && input.allowLan === false && forward.allowLan
          ? {
              ...forward.lan,
              reason: `The person shared port ${forward.port} on the local network themselves; only they can stop sharing it, on the Ports page.`,
            }
          : forward.lan;
    const needsPerson = blocked.state === "requested";
    const showAction =
      Boolean(fromJob) &&
      (needsPerson ||
        blocked.state === "failed" ||
        forward.status === "pending" ||
        (input.allowLan === false && forward.allowLan));
    return {
      ...out,
      forward,
      needsConfirmation: forward.status === "pending",
      answer: {
        ...blocked,
        requested,
        allowLan: forward.allowLan,
        bindAddress: forward.bindAddress,
        listenAddress: forward.listenAddress,
        device: forward.device,
        needsPerson,
        action: showAction ? { id: "ports.open", params: { port: String(forward.port) } } : null,
      },
    };
  }

  /** The person's answer to an agent's request. Allowing lets agents forward without asking in this space from now on. */
  confirm(
    spaceId: string,
    personId: string,
    input: {
      port: number;
      host?: "server" | "device" | undefined;
      allow: boolean;
      device?: string | undefined;
      share?: boolean | undefined;
    },
  ): PortForwardOut | null {
    if (input.share) return this.answerShare(spaceId, personId, input.port, input.allow, input.host);
    const out = this.update(spaceId, personId, (mine) => {
      // The host the person answers for wins; else any request for the port, which then runs where they say
      // (a browser approving a device request runs it on the server, since no desktop app may ever take it).
      const asking = mine.forwards.filter((f) => f.port === input.port && f.status === "pending");
      const pending = asking.find((f) => input.host === undefined || hostOf(f) === input.host) ?? asking[0];
      if (!pending) throw new ApiError("not_found", `No agent is asking to forward port ${input.port}.`);
      if (!input.allow) {
        mine.forwards = mine.forwards.filter((f) => f !== pending);
        return null;
      }
      mine.settings.agentAllowed = true;
      pending.status = "active";
      pending.device = input.device ?? null;
      if (input.device) pending.host = "device";
      else if (input.host) pending.host = input.host;
      return { ...pending };
    });
    this.changed(spaceId, personId);
    return out ? this.out(out, personId) : null;
  }

  /**
   * The person's answer to an agent's request to share a forward on the local network. Approving shares it where
   * the agent asked (every interface unless it named one address); the device running it moves its listener when it
   * next reconciles. Declining keeps it on the computer. Either way the request is answered.
   */
  private answerShare(
    spaceId: string,
    personId: string,
    port: number,
    allow: boolean,
    host?: "server" | "device",
  ): PortForwardOut {
    if (allow && !this.lanSharing()) throw new ApiError("forbidden", LAN_OFF);
    const out = this.update(spaceId, personId, (mine) => {
      const asked = mine.forwards.find(
        (f) => f.port === port && f.lanRequest && (host === undefined || hostOf(f) === host),
      );
      if (!asked?.lanRequest)
        throw new ApiError("not_found", `No agent is asking to share port ${port} on your local network.`);
      if (allow) {
        asked.allowLan = true;
        asked.bindAddress = asked.lanRequest.bindAddress;
        asked.lanError = null;
      }
      asked.lanRequest = null;
      return { ...asked };
    });
    this.changed(spaceId, personId);
    return this.out(out, personId);
  }

  /** Stops the person's forwards of a port, on one device or all of them. Returns how many stopped. */
  stop(spaceId: string, personId: string, port: number, device?: string, host?: "server" | "device"): number {
    const n = this.update(spaceId, personId, (mine) => {
      const before = mine.forwards.length;
      mine.forwards = mine.forwards.filter(
        (f) =>
          !(
            f.port === port &&
            (device === undefined || f.device === device) &&
            (host === undefined || hostOf(f) === host)
          ),
      );
      return before - mine.forwards.length;
    });
    if (n > 0) this.changed(spaceId, personId);
    return n;
  }

  /** Every forward of the person on this node, for a device to restore: its own and the ones no device has yet. */
  mine(personId: string, device?: string): (PortForwardOut & { spaceName: string })[] {
    const out: (PortForwardOut & { spaceName: string })[] = [];
    for (const space of this.d.spacesOf(personId)) {
      for (const f of this.forwards(space.id, personId)) {
        if (device !== undefined && (f.host === "server" || (f.device !== device && f.device !== null)))
          continue;
        out.push({ ...f, spaceName: space.name });
      }
    }
    return out;
  }

  anyActive(spaceId: string, port: number): boolean {
    return Object.keys(readAll(this.d.db(spaceId))).some((personId) =>
      this.mayTunnel(spaceId, personId, port),
    );
  }

  /** A tunnel to a port is only for a person with an active forward of it (forwards are private). */
  mayTunnel(spaceId: string, personId: string, port: number): boolean {
    return this.forwards(spaceId, personId).some((f) => f.port === port && f.status === "active");
  }
}

function person(principal: Principal): string {
  if (!principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return principal.personId;
}

function auditForward(
  ctx: CallContext,
  action: "port.forwarded" | "port.forward_stopped" | "port.lan_shared" | "port.lan_unshared",
  spaceId: string,
  f: {
    port: number;
    localPort?: number | null;
    allowLan?: boolean;
    bindAddress?: string | null;
    requestedBy?: string;
  },
): void {
  ctx.audit({
    action,
    outcome: "success",
    target: { type: "port", id: String(f.port), space: spaceId },
    context: { space: spaceId },
    details: {
      port: f.port,
      ...(f.localPort ? { localPort: f.localPort } : {}),
      ...(f.allowLan ? { allowLan: true } : {}),
      ...(f.bindAddress ? { bindAddress: f.bindAddress } : {}),
      ...(f.requestedBy ? { requestedBy: f.requestedBy } : {}),
    },
  });
}

export function registerPortTools(
  registry: ToolRegistry,
  deps: {
    forwarding: PortForwarding;
    /** The person stopped forwarding the port: their open tunnels to it end. */
    stopped?(spaceId: string, port: number, personId: string): void;
  },
): void {
  const fw = deps.forwarding;

  registry.implement(portTools.portsList, async (_input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const personId = person(ctx.principal);
    await fw.server?.sync();
    return {
      ...(fw.server ? { serverHost: fw.server.host() } : {}),
      onHost: fw.onHost(spaceId),
      listening: await fw.list(spaceId),
      forwards: fw.forwards(spaceId, personId),
      settings: fw.settings(spaceId, personId),
      lanSharing: fw.lanSharing(),
    };
  });

  registry.implement(portTools.portsForward, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const personId = person(ctx.principal);
    const fromJob = ctx.principal.caller === "job" ? (ctx.principal.jobId ?? "job") : undefined;
    const out = fw.forward(spaceId, personId, input, fromJob);
    // Logged when it starts: a new forward a device runs, or an agent's that needed no answer. A device reporting
    // its bound port changes nothing worth a record.
    if (out.created && out.forward.status === "active")
      auditForward(ctx, "port.forwarded", spaceId, {
        port: out.forward.port,
        localPort: out.forward.localPort,
        allowLan: out.forward.allowLan,
        bindAddress: out.forward.bindAddress,
        ...(fromJob ? { requestedBy: "agent" } : {}),
      });
    // Sharing on the local network, stopping it, or moving it to another address of the computer. An agent's
    // request to share is the person's to answer: nothing changed yet.
    else if (out.lan && out.lan !== "requested")
      auditForward(ctx, out.lan === "unshared" ? "port.lan_unshared" : "port.lan_shared", spaceId, {
        port: out.forward.port,
        allowLan: out.forward.allowLan,
        bindAddress: out.forward.bindAddress,
      });
    await fw.server?.sync();
    const forward =
      fw
        .forwards(spaceId, personId)
        .find(
          (f) =>
            f.port === out.forward.port && f.device === out.forward.device && f.host === out.forward.host,
        ) ?? out.forward;
    return {
      forward,
      needsConfirmation: out.needsConfirmation,
      previewPath: portTools.portPreviewPath(spaceId, input.port),
      lan: {
        ...out.answer,
        ...(forward.host === "server" &&
        out.answer.state !== "unavailable" &&
        !(fromJob && input.allowLan === false && forward.allowLan)
          ? forward.lan
          : {}),
        listenAddress: forward.listenAddress,
      },
    };
  });

  registry.implement(portTools.portsConfirm, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const forward = fw.confirm(spaceId, person(ctx.principal), input);
    if (input.share) {
      if (forward?.allowLan && input.allow)
        auditForward(ctx, "port.lan_shared", spaceId, {
          port: forward.port,
          allowLan: true,
          bindAddress: forward.bindAddress,
          requestedBy: "agent",
        });
    } else if (forward)
      auditForward(ctx, "port.forwarded", spaceId, {
        port: forward.port,
        localPort: forward.localPort,
        requestedBy: "agent",
      });
    await fw.server?.sync();
    return {
      forward: forward
        ? (fw
            .forwards(spaceId, person(ctx.principal))
            .find((f) => f.port === forward.port && f.device === forward.device && f.host === forward.host) ??
          forward)
        : null,
    };
  });

  registry.implement(portTools.portsStop, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const personId = person(ctx.principal);
    const stopped = fw.stop(spaceId, personId, input.port, input.device, input.host);
    if (stopped > 0) auditForward(ctx, "port.forward_stopped", spaceId, { port: input.port });
    if (!fw.mayTunnel(spaceId, personId, input.port)) await deps.stopped?.(spaceId, input.port, personId);
    await fw.server?.sync();
    return { stopped };
  });

  registry.implement(portTools.portsSettings, (input, ctx) =>
    fw.setSettings(ctx.spaceId as string, person(ctx.principal), input),
  );

  registry.implement(portTools.portsMine, (input, ctx) => ({
    forwards: fw.mine(person(ctx.principal), input.device),
  }));
}
