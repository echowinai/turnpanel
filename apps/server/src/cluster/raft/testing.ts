import { RaftNode, type RaftOptions } from "./core.js";
import { ListStateMachine, MemoryRaftStorage } from "./memory-storage.js";
import type { Clock, RaftConfig, RaftMessage, RaftNodeId, TimerHandle } from "./types.js";

/** A clock the test moves by hand. Timers run in time order, and a timer may set more timers. */
export class FakeClock implements Clock {
  private time = 0;
  private nextId = 1;
  private timers: { id: number; at: number; fn: () => void; io: boolean }[] = [];

  now(): number {
    return this.time;
  }

  /** `io` marks the arrival of a message, which a real process reads only after its due timers have run. */
  setTimeout(fn: () => void, ms: number, io = false): TimerHandle {
    const id = this.nextId++;
    this.timers.push({ id, at: this.time + Math.max(0, ms), fn, io });
    return { id };
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers = this.timers.filter((t) => t.id !== handle.id);
  }

  /**
   * The process itself stops for `ms` (a garbage collection pause, a slow disk, a busy machine). Every
   * timer comes due, and, as in a real event loop, they run before the messages that arrived meanwhile.
   * Moves time and runs the due timers; the messages are delivered by the next `advance`.
   */
  async stall(ms: number): Promise<void> {
    this.time += ms;
    for (const t of this.timers) if (t.io) t.at = Math.max(t.at, this.time + 1);
    await this.advance(0);
  }

  /** Runs everything due within `ms`, letting promises settle between timers. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.time = Math.max(this.time, next.at);
      next.fn();
      await Promise.resolve();
    }
    this.time = end;
    await Promise.resolve();
  }
}

export interface SimNode {
  id: RaftNodeId;
  raft: RaftNode;
  sm: ListStateMachine;
  storage: MemoryRaftStorage;
}

/** In-memory nodes joined by a network with latency and partitions. */
export class SimCluster {
  readonly clock = new FakeClock();
  readonly nodes = new Map<RaftNodeId, SimNode>();
  private readonly blocked = new Set<string>();
  private seed = 7;
  latencyMs = 2;

  /** Deterministic randomness so a failing run can be repeated. */
  private random = (): number => {
    this.seed = (this.seed * 1664525 + 1013904223) % 4294967296;
    return this.seed / 4294967296;
  };

  add(id: RaftNodeId, config: RaftConfig | undefined, options: Partial<RaftOptions> = {}): SimNode {
    const storage = new MemoryRaftStorage(config ? { config } : {});
    const sm = new ListStateMachine();
    const raft = new RaftNode({
      id,
      storage,
      stateMachine: sm,
      clock: this.clock,
      random: this.random,
      heartbeatMs: 50,
      electionMinMs: 300,
      electionMaxMs: 600,
      compactAfter: 20,
      keepEntries: 5,
      transport: {
        send: (to, message) => this.deliver(id, to, message),
      },
      ...options,
    });
    const node = { id, raft, sm, storage };
    this.nodes.set(id, node);
    return node;
  }

  start(): void {
    for (const n of this.nodes.values()) n.raft.start();
  }

  node(id: RaftNodeId): SimNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`no node ${id}`);
    return n;
  }

  /** Cuts every link between the two groups. */
  partition(a: RaftNodeId[], b: RaftNodeId[]): void {
    for (const x of a) for (const y of b) this.blocked.add(`${x}>${y}`).add(`${y}>${x}`);
  }

  heal(): void {
    this.blocked.clear();
  }

  leaders(): SimNode[] {
    return [...this.nodes.values()].filter((n) => n.raft.isLeader());
  }

  /** For nodes built outside `add` (with a real database), which bring their own RaftNode. */
  attachExternal(id: RaftNodeId, raft: RaftNode): void {
    this.nodes.set(id, { id, raft, sm: new ListStateMachine(), storage: new MemoryRaftStorage() });
  }

  sendFor(from: RaftNodeId, to: RaftNodeId, message: RaftMessage): void {
    this.deliver(from, to, message);
  }

  private deliver(from: RaftNodeId, to: RaftNodeId, message: RaftMessage): void {
    if (this.blocked.has(`${from}>${to}`)) return;
    const wire = JSON.parse(JSON.stringify(message)) as RaftMessage;
    this.clock.setTimeout(
      () => {
        if (this.blocked.has(`${from}>${to}`)) return;
        this.nodes.get(to)?.raft.receive(from, wire);
      },
      this.latencyMs,
      true,
    );
  }
}
