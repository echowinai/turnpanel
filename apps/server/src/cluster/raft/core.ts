import {
  type ApplyResult,
  type Clock,
  type LogEntry,
  type Persisted,
  type RaftConfig,
  RaftError,
  type RaftMessage,
  type RaftNodeId,
  type RaftRole,
  type RaftStatus,
  type RaftStorage,
  type RaftTransport,
  realClock,
  type StateMachine,
  type TimerHandle,
} from "./types.js";

export interface RaftOptions {
  id: RaftNodeId;
  storage: RaftStorage;
  stateMachine: StateMachine;
  transport: RaftTransport;
  clock?: Clock;
  /** Returns [0, 1). Injected so tests are repeatable. */
  random?: () => number;
  heartbeatMs?: number;
  electionMinMs?: number;
  electionMaxMs?: number;
  /** Entries kept in the log after the state machine has applied them. Lagging nodes get a snapshot instead. */
  keepEntries?: number;
  /** Compact when this many applied entries are in the log. */
  compactAfter?: number;
  maxBatch?: number;
  /** The node that should be primary when it is healthy (the front door, reaching.md section 3). */
  preferred?: () => RaftNodeId | undefined;
  /** How long a leader must have led before it hands over to the preferred node. */
  preferredHandoverMs?: number;
  onRole?: (status: RaftStatus) => void;
  onApplied?: (entry: LogEntry, result: ApplyResult) => void;
  /** The membership in effect changed (including when it is first read); replication switches on when a second node appears. */
  onConfig?: (config: RaftConfig | undefined) => void;
}

interface Pending {
  resolve: (r: { index: number; result: ApplyResult }) => void;
  reject: (e: Error) => void;
}

interface Peer {
  /** Removed by a configuration that is not committed yet; it still gets entries so it learns it was removed. */
  departing?: boolean;
  next: number;
  match: number;
  lastReply: number;
  needSnapshot: boolean;
}

/**
 * Raft, in the focused form the cluster directory needs (cluster.md section 3): leader election with
 * pre-vote and check-quorum, log replication, a commit index, snapshots of the state machine,
 * single-server membership changes for voters, witnesses and learners, leadership transfer for the
 * preferred primary, and a solo mode that costs a single node nothing.
 *
 * The state machine is the directory database, so a snapshot is a copy of it rather than something
 * stored beside the log; it is taken from the live state when a follower needs one.
 */
export class RaftNode {
  readonly id: RaftNodeId;
  private readonly storage: RaftStorage;
  private readonly sm: StateMachine;
  private readonly transport: RaftTransport;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly opts: Required<
    Pick<
      RaftOptions,
      | "heartbeatMs"
      | "electionMinMs"
      | "electionMaxMs"
      | "keepEntries"
      | "compactAfter"
      | "maxBatch"
      | "preferredHandoverMs"
    >
  >;
  private readonly preferred: () => RaftNodeId | undefined;
  private readonly onRoleChange: (s: RaftStatus) => void;
  private readonly onAppliedEntry: (e: LogEntry, r: ApplyResult) => void;
  private readonly onConfigChange: (c: RaftConfig | undefined) => void;

  private persisted: Persisted;
  private role: RaftRole = "follower";
  private leader: RaftNodeId | null = null;
  private commitIndex = 0;
  private applied = 0;
  private config: RaftConfig | undefined;
  private configIndex = 0;
  private started = false;

  private electionTimer: TimerHandle | undefined;
  private heartbeatTimer: TimerHandle | undefined;
  private lastLeaderContact = Number.NEGATIVE_INFINITY;
  private leaderSince = 0;
  /** When the heartbeat timer was last set, to notice that this process itself ran late. */
  private heartbeatSetAt = 0;
  /** The last beat skipped its quorum check, so this one must not (a machine that is always late still steps down). */
  private quorumCheckSkipped = false;
  private votes = new Set<RaftNodeId>();
  private preVotes = new Set<RaftNodeId>();
  private peers = new Map<RaftNodeId, Peer>();
  private pending = new Map<number, Pending>();
  private transferring = false;

  constructor(options: RaftOptions) {
    this.id = options.id;
    this.storage = options.storage;
    this.sm = options.stateMachine;
    this.transport = options.transport;
    this.clock = options.clock ?? realClock;
    this.random = options.random ?? Math.random;
    this.opts = {
      heartbeatMs: options.heartbeatMs ?? 150,
      electionMinMs: options.electionMinMs ?? 1000,
      electionMaxMs: options.electionMaxMs ?? 2000,
      keepEntries: options.keepEntries ?? 200,
      compactAfter: options.compactAfter ?? 1000,
      maxBatch: options.maxBatch ?? 64,
      preferredHandoverMs: options.preferredHandoverMs ?? 5000,
    };
    this.preferred = options.preferred ?? (() => undefined);
    this.onRoleChange = options.onRole ?? (() => undefined);
    this.onAppliedEntry = options.onApplied ?? (() => undefined);
    this.onConfigChange = options.onConfig ?? (() => undefined);
    this.persisted = this.storage.load();
    this.applied = this.sm.lastApplied();
    this.commitIndex = this.applied;
    this.reloadConfig();
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.isSolo()) {
      this.becomeSoloLeader();
    } else if (this.config && !this.isMember()) {
      this.role = "removed";
    } else {
      this.armElection();
    }
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    this.failPending(new RaftError("stopped", "This node is shutting down."));
  }

  status(): RaftStatus {
    return {
      id: this.id,
      role: this.role,
      term: this.persisted.term,
      leader: this.leader,
      commitIndex: this.commitIndex,
      lastApplied: this.applied,
      lastIndex: this.storage.lastIndex(),
      snapshotIndex: this.persisted.snapshotIndex,
      config: this.config,
      solo: this.isSolo(),
    };
  }

  isLeader(): boolean {
    return this.role === "leader";
  }

  leaderId(): RaftNodeId | null {
    return this.role === "leader" ? this.id : this.leader;
  }

  /**
   * Gives a node that has no configuration its starting point. A first node makes itself the only
   * voter; any other node is configured by the snapshot its primary sends.
   */
  bootstrapSolo(): void {
    if (this.config) return;
    this.setBase(this.applied, Math.max(this.persisted.term, 1), {
      voters: [this.id],
      witnesses: [],
      learners: [],
    });
    this.persisted.term = Math.max(this.persisted.term, 1);
    this.storage.saveTermVote(this.persisted.term, null);
    this.reloadConfig();
    if (this.started) this.becomeSoloLeader();
  }

  // ---------------------------------------------------------------------------------------------
  // Writes

  /**
   * Proposes an entry on the primary and resolves when it is committed and applied here. A solo node
   * applies it directly, with nothing written to the log.
   */
  propose(kind: "write" | "config", data: string): Promise<{ index: number; result: ApplyResult }> {
    if (this.role !== "leader") {
      return Promise.reject(
        new RaftError(
          this.leader ? "not_leader" : "no_primary",
          this.leader
            ? "This node is not the primary."
            : "No primary has been elected yet. Directory writes wait until one is.",
          this.leader,
        ),
      );
    }
    if (this.isSolo() && kind === "write") {
      const index = this.applied + 1;
      const result = this.applySolo(index, data);
      return Promise.resolve({ index, result });
    }
    if (this.transferring) {
      return Promise.reject(
        new RaftError("no_primary", "The primary is handing over; try again in a moment."),
      );
    }
    if (kind === "config" && this.configIndex > this.commitIndex) {
      return Promise.reject(
        new RaftError(
          "config_pending",
          "Another membership change is still being applied. Try again in a moment.",
        ),
      );
    }
    this.leaveSoloLog();
    const entry = this.appendLocal(kind, data);
    if (!this.heartbeatTimer) this.scheduleHeartbeat();
    return new Promise((resolve, reject) => {
      this.pending.set(entry.index, { resolve, reject });
      this.replicateAll();
      this.advanceCommit();
    });
  }

  /**
   * The one-node fast path: applies the write in the caller's turn and returns its result, or
   * returns undefined when this node is not alone and the write needs the full path.
   */
  proposeSolo(data: string): ApplyResult | undefined {
    if (this.role !== "leader" || !this.isSolo()) return undefined;
    return this.applySolo(this.applied + 1, data);
  }

  /**
   * The directory as it is now, for a node that is being admitted and can't be reached yet. The
   * caller must have waited for its own change to be applied here, so the snapshot includes it.
   */
  exportJoinSnapshot(): { data: string; index: number; lastTerm: number; term: number; config: RaftConfig } {
    if (!this.config) throw new RaftError("invalid_config", "This node has no cluster configuration yet.");
    return {
      data: this.sm.snapshot().toString("base64"),
      index: this.applied,
      lastTerm: this.termAt(this.applied),
      term: this.persisted.term,
      config: this.configAt(this.applied),
    };
  }

  /** Takes the cluster's state from `exportJoinSnapshot`, on a node that has none of its own. */
  installJoinSnapshot(s: {
    data: string;
    index: number;
    lastTerm: number;
    term: number;
    config: RaftConfig;
  }): void {
    this.sm.restore(Buffer.from(s.data, "base64"), s.index);
    this.storage.truncateFrom(0);
    this.setBase(s.index, s.lastTerm, s.config);
    this.persisted.term = Math.max(this.persisted.term, s.term);
    this.persisted.votedFor = null;
    this.storage.saveTermVote(this.persisted.term, null);
    this.applied = s.index;
    this.commitIndex = s.index;
    this.reloadConfig();
    if (this.started) {
      this.role = "follower";
      this.armElection();
    }
    this.notifyRole();
  }

  /** Changes the membership by one node. Resolves once the change is committed. */
  async changeConfig(change: (c: RaftConfig) => RaftConfig): Promise<{ config: RaftConfig; index: number }> {
    if (!this.config) throw new RaftError("invalid_config", "This node has no cluster configuration yet.");
    const next = normalise(change(structuredClone(this.config)));
    validateConfig(next);
    const diff = symmetricDiff(allMembers(this.config), allMembers(next));
    const roleChanges = changedRoles(this.config, next);
    if (diff.length + roleChanges > 1) {
      throw new RaftError("invalid_config", "Change one node at a time.");
    }
    if (this.role !== "leader") {
      throw new RaftError("not_leader", "Only the primary can change the membership.", this.leader);
    }
    if (!allMembers(next).includes(this.id) || !next.voters.includes(this.id)) {
      throw new RaftError(
        "invalid_config",
        "The primary can't remove or demote itself. Hand over to another node first.",
        this.leader,
      );
    }
    const { index } = await this.propose("config", JSON.stringify(next));
    return { config: next, index };
  }

  /** True when a peer has the whole log and answered recently, so it can safely be given a vote. */
  caughtUp(id: RaftNodeId): boolean {
    const peer = this.peers.get(id);
    return (
      this.role === "leader" &&
      peer !== undefined &&
      peer.match >= this.commitIndex &&
      this.clock.now() - peer.lastReply < this.opts.heartbeatMs * 4
    );
  }

  /** Hands the primary role to `target` (a voter that is not a witness) once it is caught up. */
  async transferLeadership(target: RaftNodeId): Promise<void> {
    if (this.role !== "leader")
      throw new RaftError("not_leader", "Only the primary can hand over.", this.leader);
    const cfg = this.config;
    if (!cfg?.voters.includes(target) || cfg.witnesses.includes(target) || target === this.id) {
      throw new RaftError("invalid_config", "Only another voter that is not a witness can become primary.");
    }
    this.transferring = true;
    try {
      const deadline = this.clock.now() + this.opts.electionMaxMs * 2;
      while (this.clock.now() < deadline) {
        if (this.role !== "leader") return;
        const peer = this.peers.get(target);
        if (peer && peer.match >= this.storage.lastIndex()) {
          this.transport.send(target, { type: "timeout_now", term: this.persisted.term });
          await this.waitFor(() => this.role !== "leader", this.opts.electionMaxMs);
          if (this.role !== "leader") return;
          throw new RaftError("no_primary", `${target} did not take over. Try again.`);
        }
        this.replicate(target);
        await new Promise<void>((r) => this.clock.setTimeout(r, this.opts.heartbeatMs));
      }
      throw new RaftError("no_primary", `${target} is not caught up with the directory yet.`);
    } finally {
      this.transferring = false;
    }
  }

  /**
   * An administrator's decision after losing the other voters of a two-node cluster with no witness:
   * this node becomes the only voter and the others are parked as learners. Only call it when the
   * other voters are really gone, because two nodes doing it would each act as primary.
   */
  recoverAsSole(): void {
    if (!this.config) throw new RaftError("invalid_config", "This node has no cluster configuration.");
    const others = allMembers(this.config).filter((m) => m !== this.id);
    const next: RaftConfig = { voters: [this.id], witnesses: [], learners: others };
    this.persisted.term += 1;
    this.persisted.votedFor = this.id;
    this.storage.saveTermVote(this.persisted.term, this.id);
    // Truncate anything uncommitted and write the new configuration as a committed entry.
    this.storage.truncateFrom(this.commitIndex + 1);
    this.failPending(new RaftError("lost_leadership", "The cluster was recovered on another node."));
    this.role = "candidate";
    const entry = this.appendLocal("config", JSON.stringify(next));
    this.applyConfigNow(next, entry.index);
    this.becomeLeader();
  }

  // ---------------------------------------------------------------------------------------------
  // Messages in

  receive(from: RaftNodeId, message: RaftMessage): void {
    if (!this.started || this.role === "removed") return;
    switch (message.type) {
      case "vote":
        this.onVote(from, message);
        return;
      case "vote_reply":
        this.onVoteReply(from, message);
        return;
      case "append":
        this.onAppend(from, message);
        return;
      case "append_reply":
        this.onAppendReply(from, message);
        return;
      case "snapshot":
        this.onSnapshot(from, message);
        return;
      case "snapshot_reply":
        this.onSnapshotReply(from, message);
        return;
      case "timeout_now":
        if (message.term === this.persisted.term && this.canLead() && this.role === "follower") {
          this.startElection(true);
        }
    }
  }

  /** Forgets what a peer last said, so a reconnected link is retried at once. */
  peerReconnected(peer: RaftNodeId): void {
    if (this.role === "leader") this.replicate(peer);
  }

  // ---------------------------------------------------------------------------------------------
  // Elections

  private canLead(): boolean {
    const c = this.config;
    return Boolean(c?.voters.includes(this.id) && !c.witnesses.includes(this.id));
  }

  private isMember(): boolean {
    return this.config !== undefined && allMembers(this.config).includes(this.id);
  }

  private isSolo(): boolean {
    const c = this.config;
    return Boolean(c && c.voters.length === 1 && c.voters[0] === this.id && c.learners.length === 0);
  }

  private electionTimeout(): number {
    const { electionMinMs, electionMaxMs } = this.opts;
    return electionMinMs + this.random() * (electionMaxMs - electionMinMs);
  }

  private armElection(): void {
    if (this.electionTimer) this.clock.clearTimeout(this.electionTimer);
    this.electionTimer = this.clock.setTimeout(() => this.onElectionTimeout(), this.electionTimeout());
  }

  private onElectionTimeout(): void {
    if (!this.started || this.role === "leader" || this.role === "removed") return;
    // Nothing heard from the primary for a whole election timeout: we no longer know who it is, and
    // writes should say so instead of being sent to a node that may be gone.
    this.leader = null;
    if (!this.canLead()) {
      // Learners, witnesses and nodes with no configuration only wait.
      this.armElection();
      return;
    }
    this.startElection(this.role === "candidate");
  }

  private startElection(skipPreVote: boolean): void {
    this.armElection();
    const cfg = this.config;
    if (!cfg) return;
    if (!skipPreVote) {
      this.preVotes = new Set([this.id]);
      this.broadcastVote(true, this.persisted.term + 1);
      this.maybeWinPreVote();
      return;
    }
    this.beginCandidacy();
  }

  private beginCandidacy(): void {
    this.persisted.term += 1;
    this.persisted.votedFor = this.id;
    this.storage.saveTermVote(this.persisted.term, this.id);
    this.role = "candidate";
    this.leader = null;
    this.votes = new Set([this.id]);
    this.notifyRole();
    this.broadcastVote(false, this.persisted.term);
    this.maybeWinElection();
  }

  private broadcastVote(pre: boolean, term: number): void {
    const cfg = this.config;
    if (!cfg) return;
    const lastIndex = this.storage.lastIndex();
    const message: RaftMessage = {
      type: "vote",
      term,
      candidate: this.id,
      lastIndex,
      lastTerm: this.termAt(lastIndex),
      pre,
    };
    for (const v of cfg.voters) if (v !== this.id) this.transport.send(v, message);
  }

  private onVote(from: RaftNodeId, m: Extract<RaftMessage, { type: "vote" }>): void {
    const cfg = this.config;
    // Only members' votes count; an unknown node can't disturb the cluster.
    if (!cfg || !allMembers(cfg).includes(from)) return;
    const lastIndex = this.storage.lastIndex();
    const lastTerm = this.termAt(lastIndex);
    const upToDate = m.lastTerm > lastTerm || (m.lastTerm === lastTerm && m.lastIndex >= lastIndex);

    if (m.pre) {
      // Refuse while a leader is in contact, so a node that was cut off can't unseat a healthy
      // primary the moment it returns.
      const leaderAlive =
        this.role === "leader" || this.clock.now() - this.lastLeaderContact < this.opts.electionMinMs;
      const granted = m.term > this.persisted.term && upToDate && !leaderAlive;
      this.transport.send(from, { type: "vote_reply", term: this.persisted.term, granted, pre: true });
      return;
    }

    if (m.term < this.persisted.term) {
      this.transport.send(from, {
        type: "vote_reply",
        term: this.persisted.term,
        granted: false,
        pre: false,
      });
      return;
    }
    if (m.term > this.persisted.term) this.stepDown(m.term, null);
    const free = this.persisted.votedFor === null || this.persisted.votedFor === m.candidate;
    const granted = free && upToDate && cfg.voters.includes(m.candidate);
    if (granted) {
      this.persisted.votedFor = m.candidate;
      this.storage.saveTermVote(this.persisted.term, m.candidate);
      this.armElection();
    }
    this.transport.send(from, { type: "vote_reply", term: this.persisted.term, granted, pre: false });
  }

  private onVoteReply(from: RaftNodeId, m: Extract<RaftMessage, { type: "vote_reply" }>): void {
    if (m.pre) {
      if (m.term > this.persisted.term) {
        this.stepDown(m.term, null);
        return;
      }
      if (this.role === "leader" || !m.granted) return;
      this.preVotes.add(from);
      this.maybeWinPreVote();
      return;
    }
    if (m.term > this.persisted.term) {
      this.stepDown(m.term, null);
      return;
    }
    if (this.role !== "candidate" || m.term !== this.persisted.term || !m.granted) return;
    this.votes.add(from);
    this.maybeWinElection();
  }

  private maybeWinPreVote(): void {
    const cfg = this.config;
    if (!cfg || this.role === "leader") return;
    if (this.countVoters(this.preVotes) >= majority(cfg)) {
      this.preVotes = new Set();
      this.beginCandidacy();
    }
  }

  private maybeWinElection(): void {
    const cfg = this.config;
    if (!cfg || this.role !== "candidate") return;
    if (this.countVoters(this.votes) >= majority(cfg)) this.becomeLeader();
  }

  private countVoters(set: Set<RaftNodeId>): number {
    const cfg = this.config;
    if (!cfg) return 0;
    let n = 0;
    for (const id of set) if (cfg.voters.includes(id)) n += 1;
    return n;
  }

  private becomeSoloLeader(): void {
    if (this.persisted.term < 1) {
      this.persisted.term = 1;
      this.storage.saveTermVote(1, this.id);
    }
    this.role = "leader";
    this.leader = this.id;
    this.leaderSince = this.clock.now();
    this.peers.clear();
    this.clearTimers();
    this.notifyRole();
  }

  private becomeLeader(): void {
    this.role = "leader";
    this.leader = this.id;
    this.leaderSince = this.clock.now();
    this.transferring = false;
    if (this.electionTimer) this.clock.clearTimeout(this.electionTimer);
    this.electionTimer = undefined;
    this.resetPeers();
    this.notifyRole();
    if (this.isSolo()) return;
    // A new leader commits an entry of its own term first; that also commits everything before it.
    this.appendLocal("noop", "");
    this.scheduleHeartbeat();
    this.replicateAll();
    this.advanceCommit();
  }

  private resetPeers(): void {
    const last = this.storage.lastIndex();
    this.peers.clear();
    const cfg = this.config;
    if (!cfg) return;
    for (const id of allMembers(cfg)) {
      if (id === this.id) continue;
      this.peers.set(id, { next: last + 1, match: 0, lastReply: this.clock.now(), needSnapshot: false });
    }
  }

  private stepDown(term: number, leader: RaftNodeId | null): void {
    const wasLeader = this.role === "leader";
    if (term > this.persisted.term) {
      this.persisted.term = term;
      this.persisted.votedFor = null;
      this.storage.saveTermVote(term, null);
    }
    this.role = this.isMember() || !this.config ? "follower" : "removed";
    this.leader = leader;
    if (this.heartbeatTimer) this.clock.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.transferring = false;
    if (wasLeader) {
      this.failPending(
        new RaftError(
          "lost_leadership",
          "The primary changed while this write was waiting. Check whether it was applied before retrying.",
          leader,
        ),
      );
    }
    if (this.role === "follower") this.armElection();
    this.notifyRole();
  }

  // ---------------------------------------------------------------------------------------------
  // Replication

  private scheduleHeartbeat(): void {
    if (this.heartbeatTimer) this.clock.clearTimeout(this.heartbeatTimer);
    this.heartbeatSetAt = this.clock.now();
    this.heartbeatTimer = this.clock.setTimeout(() => this.onHeartbeat(), this.opts.heartbeatMs);
  }

  private onHeartbeat(): void {
    if (this.role !== "leader" || !this.started) return;
    // Check quorum: a primary that can't reach a majority stops acting as one, so the two halves of
    // a split network are never both primary.
    const cfg = this.config;
    const now = this.clock.now();
    // When this process ran late itself (a pause for garbage collection, a slow disk, a busy
    // machine), replies that arrived meanwhile have not been read yet, so a peer looks silent for
    // as long as we were. Judge the peers on the next beat, once those replies are in. Only one beat in a row
    // is skipped: a primary on a machine that runs late every time must still notice it is cut off.
    const stalled = !this.quorumCheckSkipped && now - this.heartbeatSetAt > this.opts.electionMinMs / 2;
    this.quorumCheckSkipped = stalled;
    if (cfg && !this.isSolo() && !stalled) {
      let alive = cfg.voters.includes(this.id) ? 1 : 0;
      for (const v of cfg.voters) {
        if (v === this.id) continue;
        const p = this.peers.get(v);
        if (p && now - p.lastReply < this.opts.electionMaxMs) alive += 1;
      }
      if (alive < majority(cfg)) {
        this.stepDown(this.persisted.term, null);
        return;
      }
    }
    this.replicateAll();
    this.maybeHandOver();
    this.scheduleHeartbeat();
  }

  private maybeHandOver(): void {
    const want = this.preferred();
    const cfg = this.config;
    if (!want || want === this.id || !cfg || this.transferring) return;
    if (!cfg.voters.includes(want) || cfg.witnesses.includes(want)) return;
    if (this.clock.now() - this.leaderSince < this.opts.preferredHandoverMs) return;
    const peer = this.peers.get(want);
    if (!peer || peer.match < this.storage.lastIndex()) return;
    if (this.clock.now() - peer.lastReply > this.opts.heartbeatMs * 3) return;
    this.transport.send(want, { type: "timeout_now", term: this.persisted.term });
  }

  private replicateAll(): void {
    for (const id of this.peers.keys()) this.replicate(id);
  }

  private replicate(id: RaftNodeId): void {
    const peer = this.peers.get(id);
    if (!peer || this.role !== "leader") return;
    if (peer.needSnapshot || peer.next <= this.persisted.snapshotIndex) {
      this.sendSnapshot(id);
      return;
    }
    const prevIndex = peer.next - 1;
    this.transport.send(id, {
      type: "append",
      term: this.persisted.term,
      leader: this.id,
      prevIndex,
      prevTerm: this.termAt(prevIndex),
      entries: this.storage.entries(peer.next, this.opts.maxBatch),
      commit: this.commitIndex,
    });
  }

  private sendSnapshot(id: RaftNodeId): void {
    const cfg = this.config;
    if (!cfg) return;
    // The state machine is synchronous, so applied == committed here and the copy is consistent
    // with `applied`.
    const index = this.applied;
    this.transport.send(id, {
      type: "snapshot",
      term: this.persisted.term,
      leader: this.id,
      index,
      lastTerm: this.termAt(index),
      config: this.configAt(index),
      data: this.sm.snapshot().toString("base64"),
    });
  }

  private onAppend(from: RaftNodeId, m: Extract<RaftMessage, { type: "append" }>): void {
    const reply = (r: Omit<Extract<RaftMessage, { type: "append_reply" }>, "type" | "term">) =>
      this.transport.send(from, { type: "append_reply", term: this.persisted.term, ...r });
    if (m.term < this.persisted.term) {
      reply({ success: false, matchIndex: this.storage.lastIndex() });
      return;
    }
    if (m.term > this.persisted.term || this.role !== "follower") this.stepDown(m.term, m.leader);
    this.leader = m.leader;
    this.lastLeaderContact = this.clock.now();
    this.armElection();

    if (!this.config) {
      reply({ success: false, matchIndex: 0, needSnapshot: true });
      return;
    }
    const snap = this.persisted.snapshotIndex;
    if (m.prevIndex < snap) {
      // Entries we have already compacted; the leader should resume from our snapshot.
      reply({ success: false, matchIndex: this.storage.lastIndex(), conflictIndex: snap + 1 });
      return;
    }
    const last = this.storage.lastIndex();
    if (m.prevIndex > last) {
      reply({ success: false, matchIndex: last, conflictIndex: last + 1 });
      return;
    }
    if (this.termAt(m.prevIndex) !== m.prevTerm) {
      let c = m.prevIndex;
      const bad = this.termAt(c);
      while (c - 1 > snap && this.termAt(c - 1) === bad) c -= 1;
      reply({ success: false, matchIndex: last, conflictIndex: Math.max(c, snap + 1) });
      return;
    }

    let touchedConfig = false;
    const fresh: LogEntry[] = [];
    for (const e of m.entries) {
      if (e.index <= this.storage.lastIndex() && fresh.length === 0) {
        const mine = this.storage.entry(e.index);
        if (mine && mine.term === e.term) continue;
        if (e.index <= this.commitIndex) continue; // never rewrite committed history
        this.storage.truncateFrom(e.index);
        touchedConfig = true;
      }
      fresh.push(e);
    }
    if (fresh.length > 0) {
      this.storage.append(fresh);
      touchedConfig ||= fresh.some((e) => e.kind === "config");
    }
    if (touchedConfig) this.reloadConfig();

    const matched = m.prevIndex + m.entries.length;
    if (m.commit > this.commitIndex) {
      this.commitIndex = Math.min(m.commit, matched);
      this.applyCommitted();
    }
    reply({ success: true, matchIndex: matched });
  }

  private onAppendReply(from: RaftNodeId, m: Extract<RaftMessage, { type: "append_reply" }>): void {
    if (m.term > this.persisted.term) {
      this.stepDown(m.term, null);
      return;
    }
    const peer = this.peers.get(from);
    if (this.role !== "leader" || !peer || m.term < this.persisted.term) return;
    peer.lastReply = this.clock.now();
    if (m.success) {
      peer.needSnapshot = false;
      if (m.matchIndex > peer.match) peer.match = m.matchIndex;
      peer.next = Math.max(peer.next, peer.match + 1);
      this.advanceCommit();
      if (peer.next <= this.storage.lastIndex()) this.replicate(from);
      return;
    }
    if (m.needSnapshot) peer.needSnapshot = true;
    else peer.next = Math.max(1, Math.min(m.conflictIndex ?? peer.next - 1, peer.next - 1));
    this.replicate(from);
  }

  private onSnapshot(from: RaftNodeId, m: Extract<RaftMessage, { type: "snapshot" }>): void {
    if (m.term < this.persisted.term) {
      this.transport.send(from, {
        type: "snapshot_reply",
        term: this.persisted.term,
        success: false,
        index: this.applied,
      });
      return;
    }
    if (m.term > this.persisted.term || this.role !== "follower") this.stepDown(m.term, m.leader);
    this.leader = m.leader;
    this.lastLeaderContact = this.clock.now();
    this.armElection();
    if (m.index > this.applied || !this.config) {
      this.sm.restore(Buffer.from(m.data, "base64"), m.index);
      this.storage.truncateFrom(m.index + 1);
      this.setBase(m.index, m.lastTerm, m.config);
      this.applied = m.index;
      this.commitIndex = m.index;
      this.reloadConfig();
      this.notifyRole();
    }
    this.transport.send(from, {
      type: "snapshot_reply",
      term: this.persisted.term,
      success: true,
      index: this.applied,
    });
  }

  private onSnapshotReply(from: RaftNodeId, m: Extract<RaftMessage, { type: "snapshot_reply" }>): void {
    if (m.term > this.persisted.term) {
      this.stepDown(m.term, null);
      return;
    }
    const peer = this.peers.get(from);
    if (this.role !== "leader" || !peer) return;
    peer.lastReply = this.clock.now();
    if (!m.success) return;
    peer.needSnapshot = false;
    peer.match = Math.max(peer.match, m.index);
    peer.next = peer.match + 1;
    this.advanceCommit();
    this.replicate(from);
  }

  // ---------------------------------------------------------------------------------------------
  // Commit and apply

  private advanceCommit(): void {
    const cfg = this.config;
    if (this.role !== "leader" || !cfg) return;
    const last = this.storage.lastIndex();
    for (let n = last; n > this.commitIndex; n -= 1) {
      if (this.termAt(n) !== this.persisted.term) break;
      let count = cfg.voters.includes(this.id) ? 1 : 0;
      for (const v of cfg.voters) {
        if (v !== this.id && (this.peers.get(v)?.match ?? 0) >= n) count += 1;
      }
      if (count >= majority(cfg)) {
        this.commitIndex = n;
        break;
      }
    }
    this.applyCommitted();
    this.pruneDeparting();
  }

  private applyCommitted(): void {
    while (this.applied < this.commitIndex) {
      const entry = this.storage.entry(this.applied + 1);
      if (!entry) break;
      const result = this.sm.apply(entry);
      this.applied = entry.index;
      const waiting = this.pending.get(entry.index);
      if (waiting) {
        this.pending.delete(entry.index);
        waiting.resolve({ index: entry.index, result });
      }
      this.onAppliedEntry(entry, result);
      if (entry.kind === "config" && !this.isMember() && entry.index >= this.configIndex) {
        this.becomeRemoved();
        return;
      }
    }
    this.maybeCompact();
    if (this.role === "leader" && this.config && !this.isMember()) this.becomeRemoved();
  }

  private becomeRemoved(): void {
    this.role = "removed";
    this.clearTimers();
    this.failPending(new RaftError("lost_leadership", "This node was removed from the cluster."));
    this.notifyRole();
  }

  private maybeCompact(): void {
    const { compactAfter, keepEntries } = this.opts;
    if (this.applied - this.persisted.snapshotIndex < compactAfter) return;
    const upTo = this.applied - keepEntries;
    if (upTo <= this.persisted.snapshotIndex) return;
    this.setBase(upTo, this.termAt(upTo), this.configAt(upTo));
  }

  private applySolo(index: number, data: string): ApplyResult {
    const result = this.sm.apply({ index, term: this.persisted.term, kind: "write", data });
    this.applied = index;
    this.commitIndex = index;
    return result;
  }

  // ---------------------------------------------------------------------------------------------
  // The log

  private appendLocal(kind: LogEntry["kind"], data: string): LogEntry {
    const entry: LogEntry = {
      index: this.storage.lastIndex() + 1,
      term: this.persisted.term,
      kind,
      data,
    };
    this.storage.append([entry]);
    if (kind === "config") {
      this.reloadConfig();
      this.resetPeersKeepingProgress();
    }
    return entry;
  }

  /** Called before the first logged entry: a solo node's applied entries were never logged. */
  private leaveSoloLog(): void {
    if (this.storage.lastIndex() < this.applied) {
      this.setBase(this.applied, this.persisted.term, this.config);
    }
  }

  private setBase(index: number, term: number, config: RaftConfig | undefined): void {
    this.storage.setBase(index, term, config);
    this.persisted = { ...this.persisted, snapshotIndex: index, snapshotTerm: term, baseConfig: config };
  }

  private termAt(index: number): number {
    if (index === 0) return 0;
    if (index === this.persisted.snapshotIndex) return this.persisted.snapshotTerm;
    return this.storage.entry(index)?.term ?? 0;
  }

  private configAt(index: number): RaftConfig {
    // The newest configuration entry at or before `index`; the base when there is none.
    const found = this.storage.lastConfig(index);
    if (found) return found.config;
    return this.persisted.baseConfig ?? this.config ?? { voters: [this.id], witnesses: [], learners: [] };
  }

  private reloadConfig(): void {
    const found = this.storage.lastConfig();
    const next = found?.config ?? this.persisted.baseConfig;
    this.config = next;
    this.configIndex = found?.index ?? 0;
    this.onConfigChange(next);
    if (this.started && this.role === "leader") this.resetPeersKeepingProgress();
  }

  private applyConfigNow(config: RaftConfig, index: number): void {
    this.config = config;
    this.onConfigChange(config);
    this.configIndex = index;
    this.commitIndex = index;
    this.applied = index;
    this.sm.apply({ index, term: this.persisted.term, kind: "config", data: JSON.stringify(config) });
  }

  private resetPeersKeepingProgress(): void {
    const cfg = this.config;
    if (!cfg) return;
    const old = this.peers;
    this.peers = new Map();
    const last = this.storage.lastIndex();
    for (const id of allMembers(cfg)) {
      if (id === this.id) continue;
      const known = old.get(id);
      if (known) delete known.departing;
      this.peers.set(
        id,
        known ?? { next: last + 1, match: 0, lastReply: this.clock.now(), needSnapshot: true },
      );
    }
    for (const [id, peer] of old) {
      if (!this.peers.has(id)) this.peers.set(id, { ...peer, departing: true });
    }
  }

  /** Lets departed nodes hear the commit of their own removal, then forgets them. */
  private pruneDeparting(): void {
    for (const [id, peer] of this.peers) {
      if (!peer.departing) continue;
      const stale = this.clock.now() - peer.lastReply > this.opts.electionMaxMs * 10;
      if (stale || (this.commitIndex >= this.configIndex && peer.match >= this.configIndex)) {
        if (!stale) this.replicate(id);
        this.peers.delete(id);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Small things

  private notifyRole(): void {
    this.onRoleChange(this.status());
  }

  private clearTimers(): void {
    if (this.electionTimer) this.clock.clearTimeout(this.electionTimer);
    if (this.heartbeatTimer) this.clock.clearTimeout(this.heartbeatTimer);
    this.electionTimer = undefined;
    this.heartbeatTimer = undefined;
  }

  private failPending(error: Error): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) p.reject(error);
  }

  private async waitFor(cond: () => boolean, ms: number): Promise<void> {
    const deadline = this.clock.now() + ms;
    while (!cond() && this.clock.now() < deadline) {
      await new Promise<void>((r) => this.clock.setTimeout(r, 20));
    }
  }
}

export function allMembers(c: RaftConfig): RaftNodeId[] {
  return [...new Set([...c.voters, ...c.learners])];
}

export function majority(c: RaftConfig): number {
  return Math.floor(c.voters.length / 2) + 1;
}

function normalise(c: RaftConfig): RaftConfig {
  const voters = [...new Set(c.voters)].sort();
  return {
    voters,
    witnesses: [...new Set(c.witnesses)].filter((w) => voters.includes(w)).sort(),
    learners: [...new Set(c.learners)].filter((l) => !voters.includes(l)).sort(),
  };
}

function validateConfig(c: RaftConfig): void {
  if (c.voters.length === 0) throw new RaftError("invalid_config", "A cluster needs at least one voter.");
  if (c.voters.every((v) => c.witnesses.includes(v))) {
    throw new RaftError(
      "invalid_config",
      "A cluster needs at least one voter that is not a witness, to be primary.",
    );
  }
}

function symmetricDiff(a: string[], b: string[]): string[] {
  return [...a.filter((x) => !b.includes(x)), ...b.filter((x) => !a.includes(x))];
}

function changedRoles(a: RaftConfig, b: RaftConfig): number {
  const role = (c: RaftConfig, id: string) =>
    c.witnesses.includes(id) ? "w" : c.voters.includes(id) ? "v" : c.learners.includes(id) ? "l" : "";
  let n = 0;
  for (const id of allMembers(a)) {
    if (allMembers(b).includes(id) && role(a, id) !== role(b, id)) n += 1;
  }
  return n;
}
