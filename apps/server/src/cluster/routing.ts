import {
  ApiError,
  directorTools,
  findTool,
  isId,
  isPersonalCaller,
  type Principal,
  spaceTools,
} from "@turnpanel/api";
import type { CallRequest } from "../registry/registry.js";
import type { NodeLinks } from "./links.js";
import type { NodePresence } from "./presence.js";

/**
 * Routing (cluster.md section 5). Any node is a front door for the people on it: a call for a space
 * that lives on another node is sent over the link with the authenticated person attached, and the
 * home node's registry decides, runs and audits it. Streams are forwarded the same way.
 */

export interface HomeLookup {
  /** The node a space lives on, or undefined if there is no such space. */
  home(spaceId: string): { nodeId: string; nodeName: string } | undefined;
}

export interface ToolRouterOptions extends HomeLookup {
  containerNode?: string;
  selfId: string;
  links: NodeLinks;
  presence: NodePresence;
  /** This node's registry. */
  local: (req: CallRequest) => Promise<unknown>;
  /** How long a forwarded call may run. Long calls stream; the call itself returns when started. */
  timeoutMs?: number;
}

/** What crosses the link for a forwarded call. The home node trusts the sending node's word about who called. */
interface ForwardedCall {
  principal: Principal;
  tool: string;
  space?: string;
  input: unknown;
  requestId?: string;
  confirmedBy?: string;
}

function impliedSpace(p: Principal): string | undefined {
  if (p.caller === "director") return p.directorSpaceId;
  return Array.isArray(p.spaces) &&
    p.spaces.length === 1 &&
    (p.caller === "job" || p.caller === "run" || p.caller === "app")
    ? p.spaces[0]
    : undefined;
}

export class ToolRouter {
  constructor(private readonly opts: ToolRouterOptions) {
    opts.links.handle("tool.call", async (params) => {
      const call = params as ForwardedCall;
      if (!call?.principal || typeof call.tool !== "string") {
        throw new ApiError("invalid_input", "A forwarded call needs a principal and a tool name.");
      }
      // A node can speak for people, keys, jobs, runs and apps, never for another node or the system.
      if (call.principal.caller === "node" || call.principal.caller === "system") {
        throw new ApiError("forbidden", "Registry tools are called by people, keys, jobs, runs and apps.");
      }
      return opts.local(call);
    });
  }

  /** Where a call would run: this node's id, or the home node's. */
  target(req: Pick<CallRequest, "principal" | "tool" | "space" | "input">): string {
    const tool = findTool(req.tool);
    // Keep Director's proxy on the originating node so the inner tool gets its own routing and review.
    if (req.principal.caller === "director" && req.tool === "tools.call") return this.opts.selfId;
    const person = isPersonalCaller(req.principal);
    if (person && tool?.name === directorTools.directorWork.name) {
      const input = directorTools.directorWork.input.safeParse(req.input);
      if (input.success && input.data.nodeId) return input.data.nodeId;
    }
    if (person && tool?.name === spaceTools.spacesCreate.name) {
      const input = spaceTools.spacesCreate.input.safeParse(req.input);
      if (input.success && input.data.runtime !== "host") {
        if (this.opts.containerNode && input.data.runtime === "vm")
          throw new ApiError("conflict", "This profile only creates container spaces.");
        return input.data.nodeId ?? this.opts.containerNode ?? this.opts.selfId;
      }
    }
    if (person && tool?.name === spaceTools.spacesCapacity.name) {
      const input = spaceTools.spacesCapacity.input.safeParse(req.input);
      if (input.success)
        return (
          input.data.nodeId ??
          (input.data.spaceId ? this.opts.home(input.data.spaceId)?.nodeId : this.opts.containerNode) ??
          this.opts.selfId
        );
    }
    if (tool?.name === spaceTools.spacesRetryCleanup.name && person) {
      const input = spaceTools.spacesRetryCleanup.input.safeParse(req.input);
      return input.success ? input.data.nodeId : this.opts.selfId;
    }
    // Tools the registry doesn't list statically are an integration's dynamic tools, which always
    // belong to a space; workspace tools run wherever they were called.
    if (tool && tool.scope !== "space") return this.opts.selfId;
    const space = req.space ?? impliedSpace(req.principal);
    if (!space) return this.opts.selfId;
    const home = this.opts.home(space);
    if (home) return home.nodeId;
    if (tool?.name === spaceTools.spacesDelete.name && person) {
      const input = spaceTools.spacesDelete.input.safeParse(req.input);
      const nodeId = input.success ? input.data.confirmationToken?.split(".")[0] : undefined;
      if (nodeId && isId("node", nodeId)) return nodeId;
    }
    return this.opts.selfId;
  }

  /** Use this wherever the server would call `registry.call`. */
  async call(req: CallRequest): Promise<unknown> {
    const nodeId = this.target(req);
    // Explicitly targeting this Mac must not select its legacy VM runtime by default.
    if (
      this.opts.containerNode &&
      req.tool === spaceTools.spacesCreate.name &&
      isPersonalCaller(req.principal)
    ) {
      const parsed = spaceTools.spacesCreate.input.safeParse(req.input);
      if (parsed.success && parsed.data.runtime !== "host")
        req = { ...req, input: { ...parsed.data, runtime: "container" } };
    }
    if (nodeId === this.opts.selfId) return this.opts.local(req);
    // Director confirm/never rules must open the confirmation request in the Director's own local space.
    if (req.principal.caller === "director" && !req.confirmedBy) {
      const tool = findTool(req.tool);
      const rawRule = tool?.director;
      const decision =
        typeof rawRule === "function"
          ? (() => {
              const parsed = tool?.input.safeParse(req.input);
              return parsed?.success ? rawRule(parsed.data) : undefined;
            })()
          : rawRule;
      if (decision === "confirm" || decision === "never") return this.opts.local(req);
    }
    const space = req.space ?? impliedSpace(req.principal);
    const home = space ? this.opts.home(space) : undefined;
    if (this.opts.presence.isOffline(nodeId) || !this.opts.links.isUp(nodeId)) {
      const since = this.opts.presence.since(nodeId);
      throw new ApiError(
        "unavailable",
        `${home?.nodeName ?? "The node"} that this space lives on is offline${since ? ` since ${since}` : ""}. The space comes back when that node does, or an admin can restore it elsewhere from a backup.`,
      );
    }
    const forwarded: ForwardedCall = {
      principal: req.principal,
      tool: req.tool,
      input: req.input,
      ...(space ? { space } : {}),
      ...(req.requestId ? { requestId: req.requestId } : {}),
      ...(req.confirmedBy ? { confirmedBy: req.confirmedBy } : {}),
    };
    return this.opts.links.request(
      nodeId,
      "tool.call",
      forwarded,
      this.opts.timeoutMs ??
        (["harnesses.prepare", "harnesses.install", "requests.decideHelp", "jobs.start"].includes(req.tool)
          ? 660_000
          : req.tool === "desktop.prepare" || req.tool.startsWith("space.env.")
            ? 260_000
            : 120_000),
    );
  }
}

// -------------------------------------------------------------------------------------------------
// Streams

/** A client connection on the home node, as the stream server builds it (apps/server/src/stream/server.ts). */
export interface ForwardedConnection {
  handle(raw: string): void;
  close(): void;
}
export interface StreamSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type ConnectionFactory = (socket: StreamSocketLike, principal: Principal) => ForwardedConnection;

export interface RemoteStream {
  /** Sends a client frame (`input`, or `unsub` for this subscription) to the home node. */
  send(rawFrame: string): void;
  close(): void;
}

interface Origin {
  nodeId: string;
  onFrame: (data: string) => void;
  onEnd: () => void;
}

/**
 * Subscriptions forwarded to the home node (job-events.md section 4): events are stored where the
 * space lives and nothing is copied. The home node runs the very same authorisation and replay as
 * for its own clients, through a connection whose socket is the link.
 */
export class ClusterStreams {
  private nextSid = 1;
  private readonly origins = new Map<string, Origin>();
  /** Connections this node runs for other nodes, by `<node>:<sid>`. */
  private readonly serving = new Map<string, ForwardedConnection>();

  constructor(
    private readonly links: NodeLinks,
    private readonly makeConnection: ConnectionFactory,
  ) {
    links.handle("stream.open", (params, from) => this.serveOpen(params as OpenParams, from.id));
    links.onMessage("stream.input", (p, from) => {
      const { sid, data } = p as { sid: string; data: string };
      this.serving.get(`${from.id}:${sid}`)?.handle(data);
    });
    links.onMessage("stream.close", (p, from) => {
      const { sid } = p as { sid: string };
      const key = `${from.id}:${sid}`;
      this.serving.get(key)?.close();
      this.serving.delete(key);
    });
    links.onMessage("stream.frame", (p, from) => {
      const { sid, data } = p as { sid: string; data: string };
      const o = this.origins.get(sid);
      if (o && o.nodeId === from.id) o.onFrame(data);
    });
    links.onDown((peer) => {
      for (const [key, conn] of this.serving) {
        if (key.startsWith(`${peer.id}:`)) {
          conn.close();
          this.serving.delete(key);
        }
      }
      for (const [sid, o] of this.origins) {
        if (o.nodeId === peer.id) {
          this.origins.delete(sid);
          o.onEnd();
        }
      }
    });
  }

  /**
   * Opens a subscription on `nodeId` (the space's home), or asks each linked node in turn when the home
   * isn't known, which is how a job id alone is located. `onFrame` receives the server frames the client
   * should get, as JSON text; `onEnd` runs if the link drops.
   */
  async open(args: {
    principal: Principal;
    /** The client's `sub` frame as JSON text. */
    frame: string;
    nodeId?: string;
    onFrame: (data: string) => void;
    onEnd: () => void;
  }): Promise<RemoteStream> {
    const candidates = args.nodeId ? [args.nodeId] : this.links.upNodes();
    let lastError: unknown = new ApiError("not_found", "That doesn't exist, or you can't see it.");
    for (const nodeId of candidates) {
      const sid = `s${this.nextSid++}`;
      this.origins.set(sid, { nodeId, onFrame: args.onFrame, onEnd: args.onEnd });
      try {
        await this.links.request(nodeId, "stream.open", {
          sid,
          principal: args.principal,
          frame: args.frame,
        } satisfies OpenParams);
      } catch (e) {
        this.origins.delete(sid);
        lastError = e;
        // Only "not here" moves on to the next node; a refusal is the answer.
        if (e instanceof ApiError && e.code === "not_found") continue;
        throw e;
      }
      return {
        send: (raw) => void this.links.send(nodeId, "stream.input", { sid, data: raw }),
        close: () => {
          this.origins.delete(sid);
          this.links.send(nodeId, "stream.close", { sid });
        },
      };
    }
    throw lastError;
  }

  private async serveOpen(p: OpenParams, from: string): Promise<null> {
    if (p.principal.caller === "node" || p.principal.caller === "system") {
      throw new ApiError("forbidden", "Streams are for people, keys, jobs, runs and apps.");
    }
    const key = `${from}:${p.sid}`;
    // Frames produced while the subscription is set up (a refusal, or the replay) are held until we
    // know whether it worked, so a refusal travels as the answer instead of as a stream frame.
    const held: string[] = [];
    let settled = false;
    const send = (data: string): void => {
      if (settled) this.links.send(from, "stream.frame", { sid: p.sid, data });
      else held.push(data);
    };
    const conn = this.makeConnection({ send, close: () => undefined }, p.principal);
    conn.handle(p.frame);
    const refusal = held
      .map((d) => JSON.parse(d) as { op?: string; code?: string; message?: string })
      .find((f) => f.op === "error");
    if (refusal) {
      conn.close();
      throw new ApiError(
        (refusal.code as ApiError["code"]) ?? "internal",
        refusal.message ?? "The subscription was refused.",
      );
    }
    this.serving.set(key, conn);
    settled = true;
    for (const d of held) this.links.send(from, "stream.frame", { sid: p.sid, data: d });
    return null;
  }
}

interface OpenParams {
  sid: string;
  principal: Principal;
  frame: string;
}
