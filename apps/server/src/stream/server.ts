import {
  type AnyTool,
  ApiError,
  clientFrame,
  importTools,
  type JobEvent,
  jobTools,
  type Principal,
  parseTopic,
  portTools,
  type RailMarker,
  railMarker,
  type ServerFrame,
  settingsTools,
  spaceTools,
  type Topic,
  terminalTools,
} from "@turnpanel/api";
import { encodeLiveFrame } from "@turnpanel/api/browser-live";
import {
  decodeVoiceFrame,
  encodeVoiceFrame,
  isVoiceAudioOut,
  type VoiceFrame,
} from "@turnpanel/api/voice-live";
import type { Broker } from "../broker/broker.js";
import type { DesktopPort } from "../services/desktop-view.js";
import type { Hub } from "./hub.js";
import { PresenceBook } from "./presence.js";

/** A connected client's socket, as the stream server needs it. */
export interface StreamSocket {
  send(data: string): void;
  /** Sends one binary WebSocket message. Desktop streams use it (api.md section 4). */
  sendBinary?(data: Uint8Array): void;
  /** Bytes accepted by the socket but not yet written to the network, for per-viewer pacing. */
  bufferedAmount?(): number;
  close(code?: number, reason?: string): void;
}

/** What `terminal:<spaceId>:<terminalId>` needs from the terminal service; only the person who opened a terminal reaches it. */
export interface TerminalTopicHooks {
  /** Throws an ApiError unless this person opened this terminal. Delivers the scrollback first, then live events. */
  attach(
    principal: Principal,
    spaceId: string,
    terminalId: string,
    send: (event: unknown) => void,
  ): () => void;
  input(principal: Principal, spaceId: string, terminalId: string, input: unknown): void;
}

/** What the `voice:<sessionId>` topic needs from the voice service (voice.md section 3); the voice module implements it. */
export interface VoiceTopicHooks {
  /** Throws an ApiError unless this person owns a live session with this id. */
  authorise(principal: Principal, sessionId: string): void;
  input(principal: Principal, sessionId: string, input: unknown): void;
  audio(principal: Principal, sessionId: string, frame: VoiceFrame): void;
  /** The client just subscribed, so it can be told where the session is. */
  subscribed(sessionId: string): void;
}

export interface StreamDeps {
  hub: Hub;
  broker: Broker;
  /** Which space a job lives in; undefined when there is no such job. */
  locateJob(jobId: string): string | undefined;
  /** Stored events after a seq, for resuming a job topic (job-events.md §4). */
  replayJob(spaceId: string, jobId: string, afterSeq: number): JobEvent[];
  /** Input for topics that take it (desktop:<spaceId>). */
  onInput?(principal: Principal, topic: Topic, input: unknown): void;
  desktop?: DesktopPort;
  desktopJob?: (space: string, person: string, send: (jobId: string | null) => void) => () => void;
  /** Without it, voice topics are refused. */
  voice?: VoiceTopicHooks;
  /** Without it, terminal topics are refused. */
  terminal?: TerminalTopicHooks;
  /** The current rail markers for a person, sent when they subscribe to `workspace:rail`. */
  railSnapshot?(personId: string): RailMarker[];
  appearanceSnapshot?(): import("@turnpanel/api").WorkspaceAppearance;
  /** Without it, every topic is served from this node. */
  remote?: RemoteTopics;
  /** The name shown for a person in presence; they read as "Someone" without it. */
  personName?(personId: string): string | undefined;
}

/** What a connection needs beyond what the composition root gives: the shared presence book. */
interface ConnectionDeps extends StreamDeps {
  presence: PresenceBook;
}

/**
 * Subscriptions whose home is another node (cluster.md section 5). The cluster's `ClusterStreams`
 * implements it: the other node runs the same authorisation and replay and its frames come back as
 * they are, so nothing about the topic is copied here.
 */
export interface RemoteTopics {
  /** Connected peers and subsequent reconnects, once per peer rather than per space. */
  railPeers?(join: (nodeId: string) => void): () => void;
  /** The node a space lives on when it is not this one; undefined when it is here or unknown. */
  otherHome(spaceId: string): string | undefined;
  open(args: {
    principal: Principal;
    frame: string;
    nodeId?: string;
    onFrame: (data: string) => void;
    onEnd: () => void;
  }): Promise<{ send(rawFrame: string): void; close(): void }>;
}

interface Subscription {
  topic: Topic;
  /** Set when the subscription runs on another node: where this client's input frames go. */
  remote?: { send(rawFrame: string): void };
  unsubscribe: () => void;
  desktop?: ReturnType<DesktopPort>;
  /** Set for a terminal topic. */
  terminal?: { spaceId: string; terminalId: string };
  /** Set for `space:<spaceId>:presence`: where its input goes. */
  presence?: { update(input: unknown): void };
}

/** The tool whose access a topic follows, and the space it is about. */
function topicAccess(topic: Topic, deps: ConnectionDeps): { tool: AnyTool | null; spaceId?: string } {
  const t = parseTopic(topic);
  switch (t.kind) {
    case "job": {
      const spaceId = t.id ? deps.locateJob(t.id) : undefined;
      if (!spaceId) throw new ApiError("not_found", "That job doesn't exist, or you can't see it.");
      return { tool: jobTools.jobsGet, spaceId };
    }
    case "space-jobs":
      return { tool: jobTools.jobsList, spaceId: t.id };
    case "space-presence":
      return { tool: spaceTools.spacesGet, spaceId: t.id };
    case "space-ports":
      // A person's forwards follow ports.list; each person gets only their own events (below).
      return { tool: portTools.portsList, spaceId: t.id };
    case "import":
      // Import progress follows import.status: workspace admins in a session only.
      return { tool: importTools.importStatus };
    case "image":
      // Base image progress follows machine.get: workspace admins.
      return { tool: settingsTools.machineGet };
    case "terminal": {
      // A terminal needs act in its space: viewers are refused. The owner check is the terminal port's.
      const spaceId = t.id?.split(":")[0];
      if (!spaceId) throw new ApiError("not_found", "That terminal doesn't exist.");
      return { tool: terminalTools.terminalOpen, spaceId };
    }
    case "desktop-job":
    case "desktop":
      return { tool: terminalTools.terminalOpen, spaceId: t.id };
    case "space-runtime":
    case "browser":
      return { tool: spaceTools.spacesGet, spaceId: t.id };
    default:
      // Personal topics (rail, notifications, accounts, models) only need a signed-in person.
      return { tool: null };
  }
}

/** One client connection: multiplexed subscriptions over one WebSocket (api.md §4). */
export class StreamConnection {
  private readonly subs = new Map<string, Subscription>();
  private closed = false;

  constructor(
    private readonly socket: StreamSocket,
    readonly principal: Principal,
    private readonly deps: ConnectionDeps,
    private readonly forwarded = false,
  ) {}

  private send(frame: ServerFrame): void {
    if (!this.closed) this.socket.send(JSON.stringify(frame));
  }

  private authorise(topic: Topic): void {
    const { tool, spaceId } = topicAccess(topic, this.deps);
    if (!this.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    const parsed = parseTopic(topic);
    if (parsed.kind === "voice") {
      if (!this.deps.voice) throw new ApiError("unavailable", "Voice isn't turned on for this server.");
      this.deps.voice.authorise(this.principal, parsed.id ?? "");
    }
    // A person's actions topic is theirs alone (actions.md section 4): nobody watches or drives another's window.
    if (parsed.kind === "actions" && parsed.id !== this.principal.personId)
      throw new ApiError("forbidden", "You can only receive your own actions.");
    // A person's Director is theirs alone (director.md section 3).
    if (parsed.kind === "director" && parsed.id !== this.principal.personId)
      throw new ApiError("forbidden", "You can only follow your own Director.");
    if (!tool) return;
    const decision = this.deps.broker.decide(this.principal, tool, spaceId, {});
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
  }

  /** One audio frame from the microphone, addressed to a voice subscription. Anything else is ignored. */
  private handleBinary(data: Uint8Array): void {
    const frame = decodeVoiceFrame(data);
    if (!frame) return;
    const sub = this.subs.get(frame.sub);
    if (!sub) return;
    const parsed = parseTopic(sub.topic);
    if (parsed.kind === "voice") this.deps.voice?.audio(this.principal, parsed.id ?? "", frame);
  }

  handle(raw: string | Uint8Array): void {
    if (typeof raw !== "string") {
      this.handleBinary(raw);
      return;
    }
    let frame: ReturnType<typeof clientFrame.parse>;
    try {
      frame = clientFrame.parse(JSON.parse(raw));
    } catch {
      this.send({ op: "error", sub: "", code: "invalid_input", message: "That isn't a valid stream frame." });
      return;
    }
    if (frame.op === "ping") {
      this.send({ op: "pong" });
      return;
    }
    if (frame.op === "unsub") {
      this.subs.get(frame.id)?.unsubscribe();
      this.subs.delete(frame.id);
      return;
    }
    if (frame.op === "input") {
      const sub = this.subs.get(frame.sub);
      if (!sub) {
        this.send({ op: "error", sub: frame.sub, code: "not_found", message: "No such subscription." });
        return;
      }
      if (sub.remote) {
        sub.remote.send(raw);
        return;
      }
      if (sub.desktop) {
        sub.desktop.input(frame.input);
        return;
      }
      if (sub.terminal) {
        try {
          this.deps.terminal?.input(
            this.principal,
            sub.terminal.spaceId,
            sub.terminal.terminalId,
            frame.input,
          );
        } catch (err) {
          // A refused keystroke is a notice, not an error: an error frame would end the subscription, and the
          // terminal would stop updating for good.
          const e = ApiError.from(err);
          this.send({
            op: "event",
            sub: frame.sub,
            event: { type: "notice", code: e.code, message: e.message },
          });
        }
        return;
      }
      if (sub.presence) {
        sub.presence.update(frame.input);
        return;
      }
      const parsedTopic = parseTopic(sub.topic);
      if (parsedTopic.kind === "voice")
        this.deps.voice?.input(this.principal, parsedTopic.id ?? "", frame.input);
      else this.deps.onInput?.(this.principal, sub.topic, frame.input);
      return;
    }
    this.subscribe(frame.id, frame.topic, frame.afterSeq);
  }

  private subscribe(id: string, topic: Topic, afterSeq: number | undefined): void {
    this.subs.get(id)?.unsubscribe();
    const away = this.remoteTarget(topic);
    if (away) {
      this.forward(id, topic, afterSeq, away);
      return;
    }
    try {
      this.authorise(topic);
    } catch (err) {
      const e = ApiError.from(err);
      this.send({ op: "error", sub: id, code: e.code, message: e.message });
      return;
    }
    const parsed = parseTopic(topic);
    if (parsed.kind === "job" && parsed.id) {
      // Listen first, buffer, then replay: no event can fall between replay and live delivery.
      const jobId = parsed.id;
      const spaceId = this.deps.locateJob(jobId) as string;
      let lastSent = afterSeq ?? 0;
      let replaying = true;
      const buffered: JobEvent[] = [];
      const deliver = (e: JobEvent) => {
        if (e.seq <= lastSent) return;
        lastSent = e.seq;
        this.send({ op: "event", sub: id, event: e });
      };
      const unsubscribe = this.deps.hub.subscribe(topic, (e) => {
        if (replaying) buffered.push(e as JobEvent);
        else deliver(e as JobEvent);
      });
      this.subs.set(id, { topic, unsubscribe });
      for (const e of this.deps.replayJob(spaceId, jobId, lastSent)) deliver(e);
      replaying = false;
      for (const e of buffered) deliver(e);
      return;
    }
    if (parsed.kind === "terminal" && parsed.id) {
      const [spaceId = "", terminalId = ""] = parsed.id.split(":");
      try {
        if (!this.deps.terminal)
          throw new ApiError("unavailable", "Terminals aren't available on this server.");
        const unsubscribe = this.deps.terminal.attach(this.principal, spaceId, terminalId, (event) =>
          this.send({ op: "event", sub: id, event }),
        );
        this.subs.set(id, { topic, unsubscribe, terminal: { spaceId, terminalId } });
      } catch (err) {
        const e = ApiError.from(err);
        this.send({ op: "error", sub: id, code: e.code, message: e.message });
      }
      return;
    }
    if (parsed.kind === "desktop-job") {
      if (
        !this.deps.desktopJob ||
        !parsed.id ||
        this.principal.caller !== "session" ||
        !this.principal.personId
      ) {
        this.send({
          op: "error",
          sub: id,
          code: "forbidden",
          message: "Sign in to see the controlling job.",
        });
        return;
      }
      const unsubscribe = this.deps.desktopJob(parsed.id, this.principal.personId, (jobId) => {
        this.send({ op: "event", sub: id, event: { jobId } });
      });
      this.subs.set(id, { topic, unsubscribe });
      return;
    }
    if (parsed.kind === "desktop") {
      try {
        if (
          !this.deps.desktop ||
          !parsed.id ||
          this.principal.caller !== "session" ||
          !this.principal.personId
        )
          throw new ApiError("forbidden", "Sign in to view your desktop.");
        let seq = 0;
        const desktop = this.deps.desktop(parsed.id, this.principal.personId, {
          authorize: () => this.authorise(topic),
          buffered: () => this.socket.bufferedAmount?.() ?? 0,
          frame: (payload, video) => {
            const bytes = encodeLiveFrame(
              id,
              video ?? {
                seq: ++seq,
                codec: "jpeg",
                keyframe: true,
                width: 1280,
                height: 800,
                captureTime: Date.now(),
                payload,
              },
            );
            if (this.socket.sendBinary) this.socket.sendBinary(bytes);
            else
              this.send({
                op: "event",
                sub: id,
                event: { desktopFrame: Buffer.from(bytes).toString("base64") },
              });
          },
          state: (event) => this.send({ op: "event", sub: id, event }),
          error: (message) => {
            this.subs.delete(id);
            this.send({ op: "error", sub: id, code: "unavailable", message });
          },
        });
        this.subs.set(id, { topic, unsubscribe: desktop.close, desktop });
      } catch (err) {
        const e = ApiError.from(err);
        this.send({ op: "error", sub: id, code: e.code, message: e.message });
      }
      return;
    }
    if (parsed.kind === "browser") {
      this.send({ op: "error", sub: id, code: "unavailable", message: "Open Desktop instead." });
      return;
    }
    // The notifications, accounts and rail topics are shared by everyone, so each person gets only their own events.
    const own =
      parsed.kind === "notifications" ||
      parsed.kind === "accounts" ||
      parsed.kind === "rail" ||
      parsed.kind === "space-ports";
    let audioSeq = 0;
    const unsubscribe = this.deps.hub.subscribe(topic, (event) => {
      if (isVoiceAudioOut(event)) {
        // Speech goes down as binary frames, addressed with this connection's own subscription id.
        if (!this.closed) {
          this.socket.sendBinary?.(
            encodeVoiceFrame({ sub: id, seq: ++audioSeq, sampleRate: event.sampleRate, pcm: event.pcm }),
          );
          event.sent?.(audioSeq);
        }
        return;
      }
      if (own && (event as { personId?: string }).personId !== this.principal.personId) return;
      this.send({ op: "event", sub: id, event });
    });
    if (parsed.kind === "space-presence" && parsed.id && this.principal.personId) {
      // Subscribed first, so the join's own announcement reaches this client too.
      const seat = this.deps.presence.join(parsed.id, {
        personId: this.principal.personId,
        name: this.deps.personName?.(this.principal.personId) ?? "Someone",
      });
      this.subs.set(id, {
        topic,
        presence: seat,
        unsubscribe: () => {
          unsubscribe();
          seat.leave();
        },
      });
      return;
    }
    const stopRail =
      parsed.kind === "rail" && !this.forwarded && this.principal.caller === "session"
        ? this.followRemoteRail(id)
        : undefined;
    this.subs.set(id, {
      topic,
      unsubscribe: () => {
        unsubscribe();
        stopRail?.();
      },
    });
    if (parsed.kind === "appearance" && this.deps.appearanceSnapshot)
      this.send({ op: "event", sub: id, event: this.deps.appearanceSnapshot() });
    // The rail has no tool to read, so a new subscriber is told where every space stands right now.
    if (parsed.kind === "rail" && this.principal.personId) {
      for (const marker of this.deps.railSnapshot?.(this.principal.personId) ?? [])
        this.send({ op: "event", sub: id, event: marker });
    }
    if (parsed.kind === "voice") this.deps.voice?.subscribed(parsed.id ?? "");
  }

  /** Where a topic runs when that is another node: a job this node doesn't hold, or a topic of a space homed elsewhere. */
  private remoteTarget(topic: Topic): { nodeId?: string } | undefined {
    const remote = this.deps.remote;
    if (!remote) return undefined;
    const parsed = parseTopic(topic);
    if (parsed.kind === "job" && parsed.id) {
      // Not found here: ask the other nodes, which is how a job id alone is located.
      return this.deps.locateJob(parsed.id) ? undefined : {};
    }
    // Desktop JPEGs cross the JSON node link as base64 and return to binary at the origin.
    if (
      parsed.kind === "desktop-job" ||
      parsed.kind === "desktop" ||
      parsed.kind === "space-jobs" ||
      parsed.kind === "space-runtime" ||
      parsed.kind === "space-presence" ||
      parsed.kind === "space-ports" ||
      parsed.kind === "terminal"
    ) {
      const spaceId = parsed.kind === "terminal" ? parsed.id?.split(":")[0] : parsed.id;
      const nodeId = spaceId ? remote.otherHome(spaceId) : undefined;
      return nodeId ? { nodeId } : undefined;
    }
    return undefined;
  }

  private followRemoteRail(id: string) {
    const remote = this.deps.remote;
    const personId = this.principal.personId;
    if (!remote?.railPeers || !personId) return;
    const peers = new Map<string, { close?: () => void }>();
    const stop = remote.railPeers((nodeId) => {
      if (peers.has(nodeId)) return;
      const entry: { close?: () => void } = {};
      peers.set(nodeId, entry);
      const current = () => peers.get(nodeId) === entry;
      const active = new Set<string>();
      const visible = (spaceId: string) =>
        remote.otherHome(spaceId) === nodeId &&
        this.deps.broker.effectiveSpaceRole(personId, spaceId) !== undefined;
      const end = () => {
        if (!current()) return;
        peers.delete(nodeId);
        // A new subscription only replays non-idle spaces. Clear stale markers first.
        for (const spaceId of active)
          if (visible(spaceId))
            this.send({
              op: "event",
              sub: id,
              event: { spaceId, attention: 0, running: false, offline: false },
            });
      };
      void remote
        .open({
          nodeId,
          principal: this.principal,
          frame: JSON.stringify({ op: "sub", id, topic: "workspace:rail" }),
          onEnd: end,
          onFrame: (raw) => {
            if (!current()) return;
            let frame: ServerFrame;
            try {
              frame = JSON.parse(raw);
            } catch {
              return;
            }
            if (frame?.op !== "event" || frame.sub !== id) return;
            const parsed = railMarker.safeParse(frame.event);
            if (!parsed.success || !visible(parsed.data.spaceId)) return;
            const marker = parsed.data;
            if (marker.running || marker.attention || marker.offline) active.add(marker.spaceId);
            else active.delete(marker.spaceId);
            this.send({ op: "event", sub: id, event: marker });
          },
        })
        .then((stream) => {
          if (current()) entry.close = () => stream.close();
          else stream.close();
        })
        .catch(end);
    });
    return () => {
      stop();
      const opened = [...peers.values()];
      peers.clear();
      for (const peer of opened) peer.close?.();
    };
  }

  private forward(id: string, topic: Topic, afterSeq: number | undefined, target: { nodeId?: string }): void {
    const remote = this.deps.remote as RemoteTopics;
    let stream: { send(rawFrame: string): void; close(): void } | undefined;
    let cancelled = false;
    const entry: Subscription = {
      topic,
      remote: { send: (raw) => stream?.send(raw) },
      unsubscribe: () => {
        cancelled = true;
        stream?.close();
      },
    };
    this.subs.set(id, entry);
    const frame = JSON.stringify({ op: "sub", id, topic, ...(afterSeq !== undefined ? { afterSeq } : {}) });
    remote
      .open({
        principal: this.principal,
        frame,
        ...(target.nodeId ? { nodeId: target.nodeId } : {}),
        onFrame: (data) => {
          if (this.closed || cancelled) return;
          if (topic.startsWith("desktop:")) {
            const frame = JSON.parse(data);
            if (frame.sub !== id) return;
            if (frame.op === "event" && typeof frame.event?.desktopFrame === "string") {
              if ((this.socket.bufferedAmount?.() ?? 0) < 512 * 1024)
                this.socket.sendBinary?.(Buffer.from(frame.event.desktopFrame, "base64"));
              return;
            }
            if (frame.op === "error") {
              entry.unsubscribe();
              this.subs.delete(id);
            }
          }
          this.socket.send(data);
        },
        onEnd: () => {
          if (cancelled || this.subs.get(id) !== entry) return;
          this.subs.delete(id);
          this.send({
            op: "error",
            sub: id,
            code: "unavailable",
            message: "The node this lives on went offline. Subscribe again when it is back.",
          });
        },
      })
      .then((opened) => {
        if (cancelled) opened.close();
        else stream = opened;
      })
      .catch((err) => {
        if (cancelled) return;
        this.subs.delete(id);
        const e = ApiError.from(err);
        this.send({ op: "error", sub: id, code: e.code, message: e.message });
      });
  }

  /** Re-check every subscription after this person's access changed; lost rights end with an error. */
  revalidate(principal: Principal = this.principal): void {
    Object.assign(this.principal, principal);
    for (const [id, sub] of this.subs) {
      // A subscription on another node is authorised there.
      if (sub.remote) continue;
      try {
        this.authorise(sub.topic);
      } catch (err) {
        const e = ApiError.from(err);
        sub.unsubscribe();
        this.subs.delete(id);
        this.send({ op: "error", sub: id, code: e.code, message: e.message });
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const sub of this.subs.values()) sub.unsubscribe();
    this.subs.clear();
  }

  /** Ends the socket from the server's side, as when the server stops or the session behind it ends. */
  hangUp(code = 1001, reason = "TurnPanel is stopping."): void {
    this.socket.close(code, reason);
  }

  get subscriptionCount(): number {
    return this.subs.size;
  }
}

/** Tracks live connections so access changes can be re-checked for one person. */
export class StreamServer {
  private readonly connections = new Set<StreamConnection>();

  private readonly deps: ConnectionDeps;

  constructor(deps: StreamDeps) {
    this.deps = { ...deps, presence: new PresenceBook(deps.hub) };
  }

  /** Who is in each space and which job they have open (api.md section 4), for the Director's answering rules. */
  get presence(): PresenceBook {
    return this.deps.presence;
  }

  connect(socket: StreamSocket, principal: Principal, options?: { forwarded: boolean }): StreamConnection {
    const conn = new StreamConnection(socket, principal, this.deps, options?.forwarded);
    this.connections.add(conn);
    return conn;
  }

  disconnect(conn: StreamConnection): void {
    conn.close();
    this.connections.delete(conn);
  }

  /** Hangs up every client, so a stopping server doesn't wait on open WebSockets. */
  closeAll(): void {
    for (const conn of [...this.connections]) conn.hangUp();
  }

  /**
   * Some of this person's sessions ended (signed out or revoked): every connection opened with a session that is no
   * longer `alive` is hung up, so a tab still open elsewhere stops getting events (identity.md section 4).
   */
  sessionsEnded(personId: string, alive: (sessionId: string) => boolean): void {
    for (const conn of [...this.connections]) {
      const { principal } = conn;
      if (principal.personId !== personId || !principal.sessionId || alive(principal.sessionId)) continue;
      conn.hangUp(4401, "Signed out.");
      this.disconnect(conn);
    }
  }

  accessChanged(personId: string): void {
    for (const conn of this.connections) if (conn.principal.personId === personId) conn.revalidate();
  }
}
