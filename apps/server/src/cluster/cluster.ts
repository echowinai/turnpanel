import { type KeyObject, sign } from "node:crypto";
import { networkInterfaces, arch as osArch, platform as osPlatform } from "node:os";
import { ApiError, type AuditRecordInput, type Principal } from "@turnpanel/api";
import { canonicalize } from "../audit/canonical-json.js";
import type { AuditLog } from "../audit/index.js";
import type { NodeIdentity } from "../nodes/node-identity.js";
import type { CallRequest } from "../registry/registry.js";
import { keyOf, type NodeKey } from "../secrets/cipher.js";
import { wrapForNode } from "../secrets/workspace-key.js";
import type { Database } from "../storage/database.js";
import {
  type Directory,
  Directory as DirectoryClass,
  type DirectoryOp,
  DirectoryStateMachine,
  dir,
  encodeChanges,
} from "./directory.js";
import { type DiscoveredNode, type Discovery, mdnsDiscovery } from "./discovery.js";
import { NodeLinks, type PeerRecord } from "./links.js";
import { type MoveHooks, type MoveOptions, type MoveView, noMoveHooks, SpaceMover } from "./moves.js";
import { keyFingerprint, loadOrCreateNodeCertificate } from "./node-cert.js";
import {
  decodeInvite,
  type JoinApproval,
  type JoinInfo,
  type JoinRole,
  Pairing,
  type PendingJoin,
  type PendingJoinView,
  requestToJoin,
} from "./pairing.js";
import { NodePresence } from "./presence.js";
import { RaftNode, type RaftOptions } from "./raft/core.js";
import { SqliteRaftStorage } from "./raft/sqlite-storage.js";
import { type RaftConfig, RaftError, type RaftMessage, type RaftStatus } from "./raft/types.js";
import { isSolo, Replication } from "./replication.js";
import { ClusterStreams, type ConnectionFactory, ToolRouter } from "./routing.js";

/**
 * The cluster, as the server sees it (docs/specs/cluster.md): the replicated directory, node links,
 * pairing, routing, space moves and presence, composed over the cluster database and the node's
 * identity. A single node is a cluster of one: nothing here sends a message or logs a write until a
 * second node is admitted.
 */

export interface ClusterServiceOptions {
  dataDir: string;
  /** The cluster database. The service wraps it; it never opens a second connection. */
  db: Database;
  identity: NodeIdentity;
  /** This node's secret key (outside the data folder), used to wrap the workspace data key for this node. */
  nodeSecretKey: NodeKey;
  /**
   * Replication of every directory write (replication.ts). The server makes it right after opening the
   * database so writes made at start-up are covered; one is made here when not given.
   */
  replication?: Replication;
  /** The workspace data key; a node that has just joined gets it from the node that admitted it. */
  getDataKey: () => Buffer;
  /** Called when a joining node receives the workspace data key. */
  onDataKey?: (key: Buffer) => void;
  audit: { record(input: AuditRecordInput): unknown };
  /** This server's version (`major.minor.patch`); nodes one minor version apart work together. */
  version: string;
  capabilities?: { vm: boolean; container?: boolean; gpu: boolean; public: boolean };
  /**
   * Where the node link listener is. `widenOnInvite` is for a desktop that listens on loopback while it is
   * alone: the first invite makes it listen on every interface, since another node has to reach it.
   */
  listen?: { host?: string; port?: number; widenOnInvite?: boolean };
  /** Addresses other nodes can reach this one at (given the port it listens on); found from the network interfaces when absent. */
  containerNode?: string;
  advertise?: string[] | ((port: number) => string[]);
  hooks?: MoveHooks;
  /** `false` turns discovery off. */
  discovery?: Discovery | false;
  raft?: Partial<RaftOptions>;
  links?: { backoffMs?: number; maxBackoffMs?: number; pingMs?: number; deadAfterMs?: number };
  presenceOfflineAfterMs?: number;
  /** How long a directory write waits for a primary before saying there is none (10 seconds by default). */
  writeWaitMs?: number;
  inviteTtlMs?: number;
  reconcileMs?: number;
  log?: (line: string) => void;
  clock?: () => Date;
}

export interface NodeView {
  id: string;
  name: string;
  platform: string;
  arch: string;
  capabilities: { vm: boolean; container: boolean; gpu: boolean; public: boolean };
  role: "voter" | "witness" | "learner";
  addresses: string[];
  joinedAt: string;
  removedAt: string | null;
  self: boolean;
  primary: boolean;
  online: boolean;
  /** When the node became unreachable, if it is offline. */
  offlineSince: string | null;
}

interface NodeRow {
  id: string;
  name: string;
  public_key: string;
  cert_fingerprint: string;
  platform: string;
  arch: string;
  capabilities: string;
  voter: number;
  witness: number;
  addresses: string;
  joined_at: string;
  joined_by: string | null;
  removed_at: string | null;
}

const toPeer = (r: NodeRow): PeerRecord => ({
  id: r.id,
  name: r.name,
  publicKey: r.public_key,
  addresses: JSON.parse(r.addresses) as string[],
  removedAt: r.removed_at,
});

/** How long a removed node's link stays open for answers still on their way to it. */
const REMOVED_LINK_GRACE_MS = 400;

/** Tries to send a write to the primary this many times, 300 ms apart, so a link that is being replaced doesn't fail it. */
const FORWARD_ATTEMPTS = 12;

export class ClusterService {
  readonly directory: Directory;
  readonly presence: NodePresence;
  readonly replication: Replication;
  private raftNode!: RaftNode;
  private links!: NodeLinks;
  private pairing!: Pairing;
  private router!: ToolRouter;
  private clusterStreams!: ClusterStreams;
  private spaceMover!: SpaceMover;
  private discovery: Discovery | undefined;
  private localCall: ((req: CallRequest) => Promise<unknown>) | undefined;
  private connectionFactory: ConnectionFactory | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private reconciling = false;
  private syncQueued = false;
  private started = false;
  private boundPort = 0;
  private readonly discovered = new Map<string, DiscoveredNode>();
  private readonly joinedCallbacks = new Set<() => void>();
  private readonly clock: () => Date;

  constructor(private readonly opts: ClusterServiceOptions) {
    this.clock = opts.clock ?? (() => new Date());
    this.replication =
      opts.replication ??
      new Replication(opts.db, { selfId: opts.identity.id, ...(opts.log ? { log: opts.log } : {}) });
    this.directory = new DirectoryClass({
      db: opts.db,
      ...(opts.writeWaitMs !== undefined ? { waitMs: opts.writeWaitMs } : {}),
    });
    this.presence = new NodePresence({
      ...(opts.presenceOfflineAfterMs !== undefined ? { offlineAfterMs: opts.presenceOfflineAfterMs } : {}),
      onOffline: (nodeId, since) => {
        this.recordNode("node.offline", nodeId, { since });
        this.opts.log?.(`${this.nodeName(nodeId)} is offline.`);
      },
      onOnline: (nodeId) => this.recordNode("node.online", nodeId),
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Pieces the server wires in

  /** The registry's `call`, which forwarded calls run on this node. */
  attachRegistry(call: (req: CallRequest) => Promise<unknown>): void {
    this.localCall = call;
  }

  /** Builds the connection a forwarded stream runs on (the stream server's `StreamConnection`). */
  attachStreams(factory: ConnectionFactory): void {
    this.connectionFactory = factory;
  }

  /** Use in place of `registry.call` wherever a call enters the server. */
  get tools(): ToolRouter {
    return this.router;
  }

  get streams(): ClusterStreams {
    return this.clusterStreams;
  }

  get moves(): SpaceMover {
    return this.spaceMover;
  }

  get raft(): RaftNode {
    return this.raftNode;
  }

  get nodeLinks(): NodeLinks {
    return this.links;
  }

  get self(): NodeIdentity {
    return this.opts.identity;
  }

  /** The port the node link listener is on. */
  get port(): number {
    return this.boundPort;
  }

  onJoined(fn: () => void): void {
    this.joinedCallbacks.add(fn);
  }

  // ---------------------------------------------------------------------------------------------
  // Start and stop

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.presence.start();
    const { identity, db } = this.opts;
    const cert = await loadOrCreateNodeCertificate(this.opts.dataDir, identity);

    this.links = new NodeLinks({
      selfId: identity.id,
      cert,
      version: this.opts.version,
      findByKey: (key) => {
        const r = db.get<NodeRow>("select * from nodes where public_key = ?", [key]);
        return r ? toPeer(r) : undefined;
      },
      findById: (id) => {
        const r = db.get<NodeRow>("select * from nodes where id = ?", [id]);
        return r ? toPeer(r) : undefined;
      },
      ...(this.opts.log ? { log: this.opts.log } : {}),
      ...this.opts.links,
    });
    this.links.onRefused((why, key) => {
      if (key) this.opts.log?.(`Refused a node link: ${why}`);
    });

    this.raftNode = new RaftNode({
      id: identity.id,
      storage: new SqliteRaftStorage(db),
      stateMachine: new DirectoryStateMachine(db, this.replication, identity.id),
      transport: { send: (to, message) => void this.links.send(to, "raft", message) },
      preferred: () => this.preferredPrimary(),
      onRole: (status) => this.onRole(status),
      onConfig: (config) => this.replication.setActive(!isSolo(config, identity.id)),
      onApplied: (entry) => {
        this.directory.noteApplied(entry.index);
        this.scheduleSync();
      },
      ...this.opts.raft,
    });
    this.directory.attach(this.raftNode, (ops) => this.forwardWrite(ops));
    this.replication.attach((changes, origin) => this.submitChanges(changes, origin));

    this.pairing = new Pairing({
      selfId: identity.id,
      selfKey: identity.publicKeyText,
      links: this.links,
      addresses: () => this.addresses(),
      admit: (join, by) => this.admit(join, by),
      ...(this.opts.inviteTtlMs !== undefined ? { inviteTtlMs: this.opts.inviteTtlMs } : {}),
    });
    this.router = new ToolRouter({
      ...(this.opts.containerNode ? { containerNode: this.opts.containerNode } : {}),
      selfId: identity.id,
      links: this.links,
      presence: this.presence,
      home: (spaceId) => this.homeOf(spaceId),
      local: (req) => {
        if (!this.localCall)
          throw new ApiError("unavailable", "The tool registry isn't attached to the cluster yet.");
        return this.localCall(req);
      },
    });
    this.clusterStreams = new ClusterStreams(this.links, (socket, principal) => {
      if (!this.connectionFactory)
        throw new ApiError("unavailable", "Streams aren't attached to the cluster yet.");
      return this.connectionFactory(socket, principal);
    });
    this.spaceMover = new SpaceMover({
      selfId: identity.id,
      dataDir: this.opts.dataDir,
      directory: this.directory,
      links: this.links,
      presence: this.presence,
      nodeSecretKey: this.opts.nodeSecretKey,
      hooks: this.opts.hooks ?? noMoveHooks,
      audit: this.opts.audit,
      clock: this.clock,
      ...(this.opts.log ? { log: this.opts.log } : {}),
    });

    this.registerHandlers();
    this.links.onUp((peer) => {
      this.presence.up(peer.id);
      this.raftNode.peerReconnected(peer.id);
      this.opts.log?.(`Linked to ${peer.name}.`);
    });
    this.links.onDown((peer) => this.presence.down(peer.id));

    this.boundPort = await this.links.listen(
      this.opts.listen?.port ?? 7338,
      this.opts.listen?.host ?? "0.0.0.0",
    );

    if (!this.raftNode.status().config) this.raftNode.bootstrapSolo();
    this.raftNode.start();
    this.syncPeers();
    this.spaceMover.resume();
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.opts.reconcileMs ?? 1000);
    this.reconcileTimer.unref();
    void this.ensureOwnAddresses();

    if (this.opts.discovery !== false) {
      this.discovery = this.opts.discovery ?? mdnsDiscovery();
      this.discovery.announce({
        nodeId: identity.id,
        name: identity.name,
        fingerprint: keyFingerprint(identity.publicKeyText),
        port: this.boundPort,
      });
      this.discovery.browse((n) => {
        if (n.nodeId !== identity.id) this.discovered.set(n.nodeId, n);
      });
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.replication.stop();
    this.raftNode.stop();
    await this.discovery?.stop().catch(() => undefined);
    await this.links.close();
    this.presence.stop();
  }

  // ---------------------------------------------------------------------------------------------
  // Reading the directory

  private nodeRows(): NodeRow[] {
    return this.opts.db.all<NodeRow>("select * from nodes order by joined_at, id");
  }

  private nodeName(id: string): string {
    return this.opts.db.get<{ name: string }>("select name from nodes where id = ?", [id])?.name ?? id;
  }

  private homeOf(spaceId: string): { nodeId: string; nodeName: string } | undefined {
    const r = this.opts.db.get<{ home_node_id: string; name: string }>(
      "select s.home_node_id, n.name from spaces s join nodes n on n.id = s.home_node_id where s.id = ?",
      [spaceId],
    );
    return r ? { nodeId: r.home_node_id, nodeName: r.name } : undefined;
  }

  nodes(): NodeView[] {
    const primary = this.raftNode.leaderId();
    return this.nodeRows().map((r) => {
      const self = r.id === this.opts.identity.id;
      const offline = this.presence.isOffline(r.id);
      return {
        id: r.id,
        name: r.name,
        platform: r.platform,
        arch: r.arch,
        capabilities: {
          container: false,
          ...(JSON.parse(r.capabilities) as Partial<NodeView["capabilities"]>),
        } as NodeView["capabilities"],
        role: r.witness ? "witness" : r.voter ? "voter" : "learner",
        addresses: JSON.parse(r.addresses) as string[],
        joinedAt: r.joined_at,
        removedAt: r.removed_at,
        self,
        primary: primary === r.id,
        online: self || (!offline && !r.removed_at && this.links.isUp(r.id)),
        offlineSince: offline ? (this.presence.since(r.id) ?? null) : null,
      };
    });
  }

  /**
   * Whether this node should serve outside traffic (reaching.md section 3): the node marked `public` in its
   * capabilities, or every node while none is marked. When the marked node is offline, the other nodes take over.
   */
  isFrontDoor(): boolean {
    if (!this.started) return true;
    const live = this.nodeRows().filter((r) => !r.removed_at);
    const marked = live.filter((r) => (JSON.parse(r.capabilities) as { public?: boolean }).public);
    if (marked.length === 0) return true;
    if (marked.some((r) => r.id === this.opts.identity.id)) return true;
    return marked.every((r) => this.presence.isOffline(r.id) || !this.links.isUp(r.id));
  }

  /** Nodes on the local network that announced themselves and are not in the cluster. Candidates only. */
  discoveredNodes(): DiscoveredNode[] {
    const known = new Set(this.nodeRows().map((r) => r.id));
    return [...this.discovered.values()].filter((d) => !known.has(d.nodeId));
  }

  status(): RaftStatus {
    return this.raftNode.status();
  }

  /** Spaces whose home node is offline, for the rail's offline marker (screens.md section 1). */
  offlineSpaces(): { spaceId: string; nodeId: string; nodeName: string; since: string }[] {
    const out: { spaceId: string; nodeId: string; nodeName: string; since: string }[] = [];
    for (const off of this.presence.offline()) {
      for (const s of this.opts.db.all<{ id: string }>(
        "select id from spaces where home_node_id = ? and archived_at is null",
        [off.nodeId],
      )) {
        out.push({
          spaceId: s.id,
          nodeId: off.nodeId,
          nodeName: this.nodeName(off.nodeId),
          since: off.since,
        });
      }
    }
    return out;
  }

  /** The node preferred as primary: the public front door, if it is a voter that can lead (reaching.md section 3). */
  private preferredPrimary(): string | undefined {
    for (const r of this.nodeRows()) {
      if (r.removed_at || !r.voter || r.witness) continue;
      if ((JSON.parse(r.capabilities) as { public?: boolean }).public) return r.id;
    }
    return undefined;
  }

  private addresses(): string[] {
    const given = this.opts.advertise;
    if (given) return typeof given === "function" ? given(this.boundPort) : given;
    const out: string[] = [];
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.family === "IPv4" && !a.internal) out.push(`${a.address}:${this.boundPort}`);
      }
    }
    return out.length > 0 ? out : [`127.0.0.1:${this.boundPort}`];
  }

  private async ensureOwnAddresses(): Promise<void> {
    const mine = this.opts.db.get<NodeRow>("select * from nodes where id = ?", [this.opts.identity.id]);
    if (!mine) return;
    const want = JSON.stringify(this.addresses());
    if (mine.addresses === want) return;
    for (let attempt = 0; attempt < 30 && this.started; attempt += 1) {
      try {
        await this.directory.write([dir.update("nodes", { addresses: want }, { id: mine.id })]);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Messages and requests between nodes

  private registerHandlers(): void {
    this.links.onMessage("raft", (params, from) => this.raftNode.receive(from.id, params as RaftMessage));

    this.links.handle("directory.write", async (params) => {
      if (!this.raftNode.isLeader()) {
        throw new ApiError(
          "unavailable",
          "This node isn't the primary any more. Retry; the write will go to the new primary.",
        );
      }
      return this.directory.proposeHere((params as { ops: DirectoryOp[] }).ops);
    });

    this.links.handle("directory.changes", async (params) => {
      if (!this.raftNode.isLeader()) {
        throw new ApiError(
          "unavailable",
          "This node isn't the primary any more. Retry; the change will go to the new primary.",
        );
      }
      return this.directory.proposeChanges(params as string);
    });

    this.links.handle("cluster.addLearner", async (params) => {
      if (!this.raftNode.isLeader())
        throw new ApiError("unavailable", "This node isn't the primary any more.");
      const { nodeId } = params as { nodeId: string };
      return this.addLearnerHere(nodeId);
    });

    this.links.handle("pairing.pending", () => this.pairing.pending());
    this.links.handle("pairing.approve", async (params) => {
      const p = params as { id: string; by: string; code?: string };
      if (!this.pairing.has(p.id)) throw new ApiError("not_found", "Not waiting here.");
      const join = await this.pairing.approve(p.id, p.by, p.code);
      return viewOf(join);
    });
  }

  /**
   * Sends changes collected on this node to the primary and resolves once the log has them. On the
   * primary itself they are ordered in the log directly.
   */
  private async submitChanges(changes: Buffer, origin: { node: string; seq: number }): Promise<void> {
    const data = encodeChanges(changes, origin);
    let last: unknown;
    for (let attempt = 0; attempt < FORWARD_ATTEMPTS; attempt += 1) {
      const leader = this.raftNode.leaderId();
      if (!leader) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      try {
        if (leader === this.opts.identity.id) await this.directory.proposeChanges(data);
        else await this.links.request(leader, "directory.changes", data, 30_000);
        return;
      } catch (e) {
        last = e;
        if (e instanceof ApiError && e.code !== "unavailable") throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    throw last instanceof Error
      ? last
      : new ApiError("unavailable", "The cluster has no primary right now, so this change has to wait.");
  }

  private async forwardWrite(ops: DirectoryOp[]): Promise<{ index: number }> {
    let last: unknown;
    for (let attempt = 0; attempt < FORWARD_ATTEMPTS; attempt += 1) {
      const leader = this.raftNode.leaderId();
      if (!leader || leader === this.opts.identity.id) {
        if (leader) return this.directory.proposeHere(ops);
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      try {
        return (await this.links.request(leader, "directory.write", { ops })) as { index: number };
      } catch (e) {
        last = e;
        if (e instanceof ApiError && e.code !== "unavailable") throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    throw last instanceof Error
      ? last
      : new ApiError("unavailable", "The cluster has no primary right now, so this change has to wait.");
  }

  // ---------------------------------------------------------------------------------------------
  // Reactions

  private onRole(status: RaftStatus): void {
    if (status.role === "leader" && !status.solo) {
      this.recordSystem("primary.elected", { node: this.opts.identity.id, term: status.term });
      void this.reconcile();
    }
  }

  private recordNode(
    action: "node.offline" | "node.online",
    nodeId: string,
    details?: Record<string, unknown>,
  ): void {
    try {
      this.opts.audit.record({
        actor: { type: "system", id: "system" },
        action,
        outcome: "success",
        target: { type: "node", id: nodeId, name: this.nodeName(nodeId) },
        ...(details ? { details } : {}),
      });
    } catch (e) {
      this.opts.log?.(`Couldn't record ${action}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private recordSystem(action: "primary.elected", details: Record<string, unknown>): void {
    try {
      this.opts.audit.record({
        actor: { type: "system", id: "system" },
        action,
        outcome: "success",
        details,
      });
    } catch (e) {
      this.opts.log?.(`Couldn't record ${action}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** After the directory changes, make links match the nodes table. Batched so a burst costs one pass. */
  private scheduleSync(): void {
    if (this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      this.syncQueued = false;
      if (this.started) this.syncPeers();
    });
  }

  private syncPeers(): void {
    for (const r of this.nodeRows()) {
      if (r.id === this.opts.identity.id) continue;
      if (r.removed_at) {
        if (!this.removedHandled.has(r.id)) {
          this.removedHandled.add(r.id);
          // A node that removes itself sends the write over its link and waits for the answer, so the
          // link closes a moment after the removal is applied, not in the same instant.
          this.closing.add(r.id);
          const timer = setTimeout(() => {
            this.closing.delete(r.id);
            this.links.forget(r.id);
            this.presence.forget(r.id);
          }, REMOVED_LINK_GRACE_MS);
          timer.unref();
        }
      } else {
        this.links.maintain(r.id);
        // The 30 second clock starts once per node, when we first learn of it and aren't linked yet.
        if (!this.expected.has(r.id)) {
          this.expected.add(r.id);
          if (!this.links.isUp(r.id)) this.presence.expect(r.id);
        }
      }
    }
    this.links.revalidate(this.closing);
  }
  private readonly removedHandled = new Set<string>();
  private readonly closing = new Set<string>();
  private readonly expected = new Set<string>();

  // ---------------------------------------------------------------------------------------------
  // Membership

  private async addLearnerHere(nodeId: string): Promise<{ index: number }> {
    const cfg = this.raftNode.status().config as RaftConfig;
    const present = [...cfg.voters, ...cfg.learners].includes(nodeId);
    if (present) return { index: this.raftNode.status().lastApplied };
    const { index } = await this.raftNode.changeConfig((c) => ({ ...c, learners: [...c.learners, nodeId] }));
    return { index };
  }

  private async addLearner(nodeId: string): Promise<number> {
    const leader = this.raftNode.leaderId();
    if (leader === this.opts.identity.id) return (await this.addLearnerHere(nodeId)).index;
    if (!leader)
      throw new ApiError(
        "unavailable",
        "The cluster has no primary right now, so a node can't be added until one is elected.",
      );
    return ((await this.links.request(leader, "cluster.addLearner", { nodeId })) as { index: number }).index;
  }

  /**
   * Makes the Raft membership match the nodes table, one change at a time, on the primary: new
   * nodes join as learners and get a vote once they have caught up, removed nodes leave, and
   * a node whose role changed is moved. Safe to run often and after a change of primary.
   */
  private async reconcile(): Promise<void> {
    if (this.reconciling || !this.started || !this.raftNode.isLeader()) return;
    const cfg = this.raftNode.status().config;
    if (!cfg) return;
    this.reconciling = true;
    try {
      const self = this.opts.identity.id;
      const rows = this.nodeRows();
      const members = new Set([...cfg.voters, ...cfg.learners]);
      for (const r of rows) {
        if (r.removed_at && members.has(r.id) && r.id !== self) {
          await this.raftNode.changeConfig((c) => ({
            voters: c.voters.filter((v) => v !== r.id),
            witnesses: c.witnesses.filter((v) => v !== r.id),
            learners: c.learners.filter((v) => v !== r.id),
          }));
          return;
        }
      }
      const me = rows.find((r) => r.id === self);
      if (me?.removed_at) {
        const next = cfg.voters.find((v) => v !== self && !cfg.witnesses.includes(v));
        if (next) await this.raftNode.transferLeadership(next);
        return;
      }
      for (const r of rows) {
        if (r.removed_at || r.id === self) continue;
        const wantVoter = r.voter === 1 || r.witness === 1;
        const isVoter = cfg.voters.includes(r.id);
        const isWitness = cfg.witnesses.includes(r.id);
        if (!members.has(r.id)) {
          await this.raftNode.changeConfig((c) => ({ ...c, learners: [...c.learners, r.id] }));
          return;
        }
        if (wantVoter && !isVoter) {
          if (!this.raftNode.caughtUp(r.id)) continue;
          await this.raftNode.changeConfig((c) => ({
            voters: [...c.voters, r.id],
            witnesses: r.witness ? [...c.witnesses, r.id] : c.witnesses,
            learners: c.learners.filter((l) => l !== r.id),
          }));
          return;
        }
        if (wantVoter && isVoter && Boolean(r.witness) !== isWitness) {
          await this.raftNode.changeConfig((c) => ({
            ...c,
            witnesses: r.witness ? [...c.witnesses, r.id] : c.witnesses.filter((w) => w !== r.id),
          }));
          return;
        }
        if (!wantVoter && isVoter) {
          await this.raftNode.changeConfig((c) => ({
            voters: c.voters.filter((v) => v !== r.id),
            witnesses: c.witnesses.filter((w) => w !== r.id),
            learners: [...c.learners, r.id],
          }));
          return;
        }
      }
    } catch (e) {
      if (!(e instanceof RaftError))
        this.opts.log?.(`Cluster membership change failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.reconciling = false;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Joining

  /** Issues a single-use invite for a new node, good for 15 minutes. */
  async issueInvite(role: JoinRole, createdBy: string): Promise<{ invite: string; expiresAt: string }> {
    await this.widenListener();
    return this.pairing.createInvite(role, createdBy);
  }

  private async widenListener(): Promise<void> {
    const host = this.opts.listen?.host ?? "0.0.0.0";
    if (!this.opts.listen?.widenOnInvite || !isLoopback(host)) return;
    if (this.links.upNodes().length > 0) return;
    this.boundPort = await this.links.rebind("0.0.0.0");
    this.opts.log?.("Listening for other nodes on every network interface now that an invite exists.");
  }

  /** Nodes asking to join, here and on the other nodes. Each carries the code to compare. */
  async pendingJoins(): Promise<PendingJoinView[]> {
    const all = [...this.pairing.pending()];
    for (const id of this.links.upNodes()) {
      try {
        all.push(...((await this.links.request(id, "pairing.pending", {}, 3000)) as PendingJoinView[]));
      } catch {
        // A node that doesn't answer has nothing to show.
      }
    }
    return all;
  }

  /**
   * Approves a waiting node, on this node or on the one that holds its request. When `code` is given
   * it must match the one shown on the new node.
   */
  async approve(nodeOrRequest: string, approvedBy: string, code?: string): Promise<PendingJoinView> {
    if (this.pairing.has(nodeOrRequest))
      return viewOf(await this.pairing.approve(nodeOrRequest, approvedBy, code));
    for (const id of this.links.upNodes()) {
      try {
        return (await this.links.request(
          id,
          "pairing.approve",
          { id: nodeOrRequest, by: approvedBy, ...(code ? { code } : {}) },
          60_000,
        )) as PendingJoinView;
      } catch (e) {
        if (!(e instanceof ApiError && e.code === "not_found")) throw e;
      }
    }
    throw new ApiError(
      "not_found",
      "No node is waiting with that id. It may have expired; make a new invite and run the join again on the new node.",
    );
  }

  denyJoin(nodeOrRequest: string): void {
    this.pairing.deny(nodeOrRequest);
  }

  /** Writes the new node into the directory, adds it to the membership, and returns what it needs. */
  private async admit(join: PendingJoin, approvedBy: string): Promise<JoinApproval> {
    const { identity, db } = this.opts;
    const info = join.info;
    const clash = db.get<{ id: string; removed_at: string | null }>(
      "select id, removed_at from nodes where id = ? or public_key = ?",
      [info.id, info.publicKey],
    );
    if (clash?.removed_at) {
      throw new ApiError(
        "forbidden",
        `${info.name} was removed from this organization and its key is refused forever. Reinstall TurnPanel on it to get a new key, then join again.`,
      );
    }
    if (clash) throw new ApiError("invalid_input", `${info.name} is already part of this organization.`);

    const at = this.clock().toISOString();
    // The approving node signs the new node's entry: who, which key, which role, and when.
    const signature = sign(
      null,
      Buffer.from(
        canonicalize({ node: info.id, key: info.publicKey, role: join.role, approvedBy: identity.id, at }),
      ),
      identity.privateKey as KeyObject,
    ).toString("base64");

    const ops: DirectoryOp[] = [
      dir.insert("nodes", {
        id: info.id,
        name: info.name,
        public_key: info.publicKey,
        cert_fingerprint: keyFingerprint(info.publicKey),
        platform: info.platform,
        arch: info.arch,
        capabilities: JSON.stringify(info.capabilities),
        voter: join.role === "voter",
        witness: join.role === "witness",
        addresses: JSON.stringify(info.addresses),
        joined_at: at,
        joined_by: approvedBy,
        joined_signature: signature,
      }),
    ];
    // A witness holds the directory and runs no spaces, so it has no Super Space.
    if (info.superSpaceId && join.role !== "witness") {
      ops.push(
        dir.insert("spaces", {
          id: info.superSpaceId,
          name: `Computer on ${info.name}`,
          kind: "super",
          home_node_id: info.id,
          resources: JSON.stringify({ vcpus: 1, memoryMiB: 1024, diskGiB: 1 }),
          network_policy: JSON.stringify({ mode: "open", extraPorts: [] }),
          created_at: at,
        }),
      );
    }
    await this.directory.write(ops);
    const index = await this.addLearner(info.id);
    await this.directory.waitApplied(index);

    this.opts.audit.record({
      actor: { type: "person", id: approvedBy, via: "session" },
      action: "node.joined",
      outcome: "success",
      target: { type: "node", id: info.id, name: info.name },
      details: { role: join.role, approvedVia: identity.id },
    });
    return {
      snapshot: this.raftNode.exportJoinSnapshot(),
      dataKey: this.opts.getDataKey().toString("base64"),
      role: join.role,
      approvedBy,
    };
  }

  /**
   * The joining node's side: presents the invite and returns the code to show. `complete` waits for an
   * admin to approve and then takes the cluster's directory. This node's own accounts and spaces are
   * replaced by the workspace's, so it refuses when it already holds regular spaces.
   */
  async requestToJoin(
    inviteText: string,
  ): Promise<{ code: string; complete: (o?: { pollMs?: number; timeoutMs?: number }) => Promise<void> }> {
    const invite = decodeInvite(inviteText);
    const { db, identity } = this.opts;
    const others = db.get<{ n: number }>(
      "select count(*) as n from nodes where removed_at is null and id <> ?",
      [identity.id],
    );
    if ((others?.n ?? 0) > 0) {
      throw new ApiError(
        "invalid_input",
        "This node is already in a cluster. Run `turnpanel cluster leave` first if you want it to join another.",
      );
    }
    const regular = db.get<{ n: number }>(
      "select count(*) as n from spaces where kind in ('regular', 'local') and archived_at is null",
    );
    if ((regular?.n ?? 0) > 0) {
      throw new ApiError(
        "invalid_input",
        "This node already has spaces of its own. Joining an organization replaces this node's accounts and spaces with the organization's, so back them up with `turnpanel backup create` and archive or move them first.",
      );
    }
    const mine = db.get<NodeRow>("select * from nodes where id = ?", [identity.id]);
    const superSpace = db.get<{ id: string }>(
      "select id from spaces where kind = 'super' and home_node_id = ?",
      [identity.id],
    );
    const caps = mine
      ? (JSON.parse(mine.capabilities) as JoinInfo["capabilities"])
      : (this.opts.capabilities ?? { vm: false, gpu: false, public: false });
    const info: JoinInfo = {
      id: identity.id,
      name: identity.name,
      publicKey: identity.publicKeyText,
      platform: osPlatform(),
      arch: osArch(),
      capabilities: caps,
      addresses: this.addresses(),
      ...(superSpace ? { superSpaceId: superSpace.id } : {}),
    };
    const attempt = await requestToJoin(this.links, invite, info, identity.publicKeyText);
    return {
      code: attempt.code,
      complete: async (o) => {
        const approval = await attempt.approval(o);
        await this.takeApproval(approval);
      },
    };
  }

  private async takeApproval(approval: JoinApproval): Promise<void> {
    const key = Buffer.from(approval.dataKey, "base64");
    this.raftNode.installJoinSnapshot(approval.snapshot as Parameters<RaftNode["installJoinSnapshot"]>[0]);
    this.opts.onDataKey?.(key);
    this.syncPeers();
    for (const fn of this.joinedCallbacks) fn();
    // Our own copy of the workspace data key, wrapped for this node, goes into the directory once a
    // primary can take the write.
    void (async () => {
      const wrapped = wrapForNode(key, keyOf(this.opts.nodeSecretKey), this.opts.identity.id);
      for (let attempt = 0; attempt < 60 && this.started; attempt += 1) {
        try {
          await this.directory.write([
            dir.upsert("node_keys", {
              node_id: this.opts.identity.id,
              wrapped_data_key: Buffer.concat([wrapped.nonce, wrapped.wrapped]),
            }),
          ]);
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      this.opts.log?.(
        "Couldn't store this node's copy of the organization key in the directory yet; it will be retried on the next start.",
      );
    })();
  }

  // ---------------------------------------------------------------------------------------------
  // Removal and moves

  /** Removes a node (or this one, to leave). Its key is refused forever and its key wrapping deleted. */
  async removeNode(nodeId: string, by: Principal): Promise<NodeView> {
    const row = this.opts.db.get<NodeRow>("select * from nodes where id = ?", [nodeId]);
    if (!row) throw new ApiError("not_found", "That node isn't part of this organization.");
    if (row.removed_at) throw new ApiError("invalid_input", `${row.name} was already removed.`);
    const active = this.nodeRows().filter((r) => !r.removed_at);
    if (active.length <= 1) {
      throw new ApiError(
        "invalid_input",
        "This is the only node in the organization, so it can't be removed. Delete the organization's data folder to start over.",
      );
    }
    const homed = this.opts.db.get<{ n: number }>(
      "select count(*) as n from spaces where home_node_id = ? and kind in ('regular', 'local') and archived_at is null",
      [nodeId],
    );
    const at = this.clock().toISOString();
    const removal = [
      dir.update("nodes", { removed_at: at, voter: false, witness: false }, { id: nodeId }),
      dir.remove("node_keys", { node_id: nodeId }),
    ];
    try {
      await this.directory.write(removal);
    } catch (e) {
      if (!DirectoryClass.lostLeadership(e)) throw e;
      // The primary changed while the removal was being saved, so it may or may not have been. Setting
      // the same values again and deleting a row that is gone are both harmless, so say it once more
      // to whichever node is primary now (cluster.md section 2, removal).
      await this.directory.write(removal);
    }
    this.links.forget(nodeId);
    this.presence.forget(nodeId);
    this.removedHandled.add(nodeId);
    this.opts.audit.record({
      actor: by.personId
        ? { type: "person", id: by.personId, via: "session" }
        : { type: "system", id: "system" },
      action: "node.removed",
      outcome: "success",
      target: { type: "node", id: nodeId, name: row.name },
      details: { spacesLeftOffline: homed?.n ?? 0 },
    });
    void this.reconcile();
    const view = this.nodes().find((n) => n.id === nodeId);
    return view as NodeView;
  }

  async moveSpace(spaceId: string, toNodeId: string, options: MoveOptions, by: Principal): Promise<MoveView> {
    return this.spaceMover.start(spaceId, toNodeId, options, by.personId ?? "system");
  }

  // ---------------------------------------------------------------------------------------------
  // Audit seals

  /**
   * Replicates this node's signed seals through the directory (audit.md section 5), including any
   * written while the cluster was unreachable.
   */
  anchorSeals(audit: Pick<AuditLog, "onSeal" | "seals">): () => void {
    const publish = (seal: ReturnType<AuditLog["seals"]>[number]): Promise<void> =>
      this.directory.write([
        dir.upsert("audit_seals", {
          node_id: this.opts.identity.id,
          segment: seal.segment,
          first_seq: seal.firstSeq,
          last_seq: seal.lastSeq,
          last_hash: seal.lastHash,
          event_count: seal.count,
          from_time: seal.from,
          to_time: seal.to,
          clock_offset_ms: seal.clockOffsetMs,
          signature: seal.signature,
        }),
      ]);
    const off = audit.onSeal((seal) => {
      void publish(seal).catch((e) =>
        this.opts.log?.(
          `Couldn't anchor seal ${seal.segment}: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    });
    void (async () => {
      const have = new Set(
        this.opts.db
          .all<{ segment: string }>("select segment from audit_seals where node_id = ?", [
            this.opts.identity.id,
          ])
          .map((r) => r.segment),
      );
      for (const seal of audit.seals()) {
        if (have.has(seal.segment)) continue;
        await publish(seal).catch(() => undefined);
      }
    })();
    return off;
  }
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function viewOf(join: PendingJoin): PendingJoinView {
  return {
    id: join.id,
    nodeId: join.info.id,
    name: join.info.name,
    platform: join.info.platform,
    arch: join.info.arch,
    role: join.role,
    code: join.code,
    requestedAt: join.requestedAt,
    expiresAt: join.expiresAt,
  };
}
