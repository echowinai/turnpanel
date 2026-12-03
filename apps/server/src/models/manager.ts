import { ApiError } from "@turnpanel/api";
import type { Hub } from "../stream/hub.js";
import {
  DEFAULT_LOAD_CONTEXT,
  estimateFit,
  type Fit,
  footprintBytes,
  type LoadedModel,
  type PlannerNode,
  planLoad,
} from "./planner.js";
import type { ModelStore } from "./store.js";
import type {
  EngineModelSpec,
  LoadProgress,
  LocalEngine,
  MemoryBudget,
  ModelRow,
  ModelsEvent,
  RunState,
} from "./types.js";

export interface ModelManagerOptions {
  engine: LocalEngine;
  store: ModelStore;
  hub: Hub;
  nodeId: string;
  nodeName: string;
  memory: MemoryBudget;
  /** Context a model is loaded with, at most its own. */
  loadContext?: number;
  /** How often a loading model is checked. */
  pollMs?: number;
  /** How long a load may take before the engine is asked to unload it and the request fails. */
  loadTimeoutMs?: number;
  /** How long a request waits for running requests to finish and make room. */
  roomTimeoutMs?: number;
  clock?: () => number;
  log?: (line: string) => void;
}

interface Held {
  footprint: number;
  lastUsed: number;
  busy: number;
}

interface Ticket {
  row: ModelRow;
  spaceId: string;
  listeners: Set<(p: LoadProgress) => void>;
  done: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/** Releases a request's hold on a loaded model. Safe to call twice. */
export type Release = () => void;

/**
 * The model manager of one node (models.md §3): keeps the engine's models in step with the models table,
 * loads on demand through a fair queue, and unloads the least recently used model when memory is short.
 */
export class ModelManager {
  private readonly held = new Map<string, Held>();
  private readonly queue: Ticket[] = [];
  private readonly tickets = new Map<string, Ticket>();
  private readonly rowStates = new Map<string, { state: RunState; position?: number; error?: string }>();
  private lastServedSpace: string | undefined;
  private working = false;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;
  private waiters: (() => void)[] = [];
  private unsubscribeExit: (() => void) | undefined;
  private maintainTimer: NodeJS.Timeout | undefined;

  constructor(private readonly o: ModelManagerOptions) {}

  private now(): number {
    return (this.o.clock ?? Date.now)();
  }

  get nodeId(): string {
    return this.o.nodeId;
  }

  get engineReady(): boolean {
    return this.o.engine.ready;
  }

  async start(): Promise<void> {
    await this.o.engine.start();
    this.unsubscribeExit = this.o.engine.onExit((reason) => {
      this.o.log?.(reason);
      this.held.clear();
      for (const [id, s] of this.rowStates)
        if (s.state === "loaded" || s.state === "loading") this.setState(id, "unloaded");
      this.scheduleMaintain(0);
    });
    await this.sync();
    await this.maintain();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeExit?.();
    clearTimeout(this.maintainTimer);
    // Requests still waiting for a turn are told the server is going down; the one loading is stopped with the engine.
    for (const t of this.queue.splice(0)) {
      this.tickets.delete(t.row.id);
      t.reject(new ApiError("unavailable", "The server is shutting down. Try again once it is back."));
    }
    await this.o.engine.stop();
    await this.running;
  }

  /** Tells the engine which of this node's models exist. Call after a download finishes, an import or a removal. */
  async sync(): Promise<void> {
    const specs: EngineModelSpec[] = this.localRows()
      .filter((r) => r.state === "ready")
      .map((r) => ({
        name: r.name,
        contextLength: Math.min(
          r.contextLength > 0 ? r.contextLength : DEFAULT_LOAD_CONTEXT,
          this.loadContext(),
        ),
        embedding: r.capabilities.embedding === true,
      }));
    await this.o.engine.configure(specs);
  }

  /** Loads the models that must stay loaded (pinned ones and the embedding model), if they fit. */
  async maintain(): Promise<void> {
    if (!this.o.engine.ready) {
      this.scheduleMaintain(3000);
      return;
    }
    for (const row of this.localRows()) {
      if (row.state !== "ready" || !(row.keepLoaded || row.capabilities.embedding)) continue;
      if (this.held.has(row.id)) continue;
      try {
        const release = await this.acquire(row, { spaceId: "system" });
        release();
      } catch (err) {
        this.o.log?.(`Couldn't keep ${row.name} loaded: ${(err as Error).message}`);
      }
    }
  }

  private scheduleMaintain(delayMs: number): void {
    clearTimeout(this.maintainTimer);
    this.maintainTimer = setTimeout(() => void this.maintain(), delayMs);
    this.maintainTimer.unref?.();
  }

  private loadContext(): number {
    return this.o.loadContext ?? DEFAULT_LOAD_CONTEXT;
  }

  private localRows(): ModelRow[] {
    return this.o.store
      .listModels()
      .filter((r) => r.nodeId === this.o.nodeId && r.capabilities.embedding === true);
  }

  private node(): PlannerNode {
    return {
      name: this.o.nodeName,
      physicalBytes: this.o.memory.physicalBytes(),
      vmReservedBytes: this.o.memory.vmReservedBytes(),
    };
  }

  footprint(row: ModelRow): number {
    return footprintBytes({
      bytes: row.bytes,
      contextLength: row.contextLength,
      kvBytesPerToken: row.details.kvBytesPerToken,
      loadContext: this.loadContext(),
    });
  }

  /** Bytes held by models that never unload (pinned and the embedding model), except `exceptId`. */
  pinnedBytes(exceptId?: string): number {
    return this.localRows()
      .filter((r) => r.id !== exceptId && r.state === "ready" && (r.keepLoaded || r.capabilities.embedding))
      .reduce((sum, r) => sum + this.footprint(r), 0);
  }

  /** The picker's fit estimate for a model on this node. */
  fit(row: ModelRow): Fit {
    return this.fitFor(row, row.id);
  }

  /** The same estimate for a model that isn't installed yet (a catalogue file of `bytes`). */
  fitFor(
    m: { name: string; bytes: number; contextLength: number; details?: { kvBytesPerToken?: number } },
    exceptId?: string,
  ): Fit {
    return estimateFit(this.node(), this.pinnedBytes(exceptId), {
      name: m.name,
      bytes: m.bytes,
      contextLength: m.contextLength,
      kvBytesPerToken: m.details?.kvBytesPerToken,
      loadContext: this.loadContext(),
    });
  }

  /** What would break if this model were pinned: nothing is refused here, the caller decides what to say. */
  pinCheck(row: ModelRow): { ok: boolean; message?: string } {
    const need = this.footprint(row);
    const fit = estimateFit(this.node(), this.pinnedBytes(row.id), {
      name: row.name,
      bytes: row.bytes,
      contextLength: row.contextLength,
      kvBytesPerToken: row.details.kvBytesPerToken,
      loadContext: this.loadContext(),
    });
    return fit.verdict === "too_big"
      ? {
          ok: false,
          message: `${row.name} needs ${Math.round(need / 1024 ** 3)} GB. ${fit.message} Unpin another model or free memory first.`,
        }
      : { ok: true };
  }

  loadedModels(): (LoadedModel & { rowId: string })[] {
    const out: (LoadedModel & { rowId: string })[] = [];
    for (const [id, h] of this.held) {
      const row = this.o.store.getModel(id);
      if (!row) continue;
      out.push({
        id,
        rowId: id,
        name: row.name,
        footprint: h.footprint,
        keepLoaded: row.keepLoaded || row.capabilities.embedding === true,
        lastUsed: h.lastUsed,
        busy: h.busy,
      });
    }
    return out;
  }

  /** Live state of one model: loaded, loading, queued (with position), failed or unloaded. */
  state(rowId: string): { state: RunState; position?: number; error?: string } {
    return this.rowStates.get(rowId) ?? { state: "unloaded" };
  }

  private setState(rowId: string, state: RunState, extra: { position?: number; error?: string } = {}): void {
    const row = this.o.store.getModel(rowId);
    this.rowStates.set(rowId, { state, ...extra });
    const event: ModelsEvent = {
      type: "model.state",
      nodeId: this.o.nodeId,
      modelId: rowId,
      name: row?.name ?? rowId,
      state,
      ...extra,
    };
    this.o.hub.publish("models", event);
  }

  /**
   * Makes the model ready and holds it against unloading until `release` is called. Fails with the reason
   * when it can't fit. Requests from different spaces are served in turn (`spaceId`).
   */
  async acquire(
    row: ModelRow,
    opts: { spaceId: string; onProgress?: (p: LoadProgress) => void },
  ): Promise<Release> {
    if (!row.capabilities.embedding)
      throw new ApiError("forbidden", "Bundled inference is reserved for memory embeddings.");
    if (row.nodeId !== this.o.nodeId) {
      throw new ApiError(
        "internal",
        `${row.name} is on another node; the cluster layer forwards the request there.`,
      );
    }
    if (row.state !== "ready") {
      throw new ApiError(
        "unavailable",
        `${row.name} isn't ready (${row.state === "downloading" ? "it is still downloading" : "its download failed"}).`,
      );
    }
    if (!this.o.engine.ready) {
      throw new ApiError(
        "unavailable",
        `The model engine on ${this.o.nodeName} isn't running, so ${row.name} can't load. It restarts by itself after a crash; try again shortly.`,
      );
    }
    const held = this.held.get(row.id);
    if (held) {
      held.busy += 1;
      held.lastUsed = this.now();
      opts.onProgress?.({ state: "loaded" });
      return this.releaser(row.id);
    }

    let ticket = this.tickets.get(row.id);
    if (!ticket) {
      ticket = this.enqueue(row, opts.spaceId);
    }
    const listener = opts.onProgress;
    if (listener) {
      ticket.listeners.add(listener);
      const s = this.state(row.id);
      if (s.state === "queued") listener({ state: "queued", position: s.position });
      else if (s.state === "loading") listener({ state: "loading" });
    }
    try {
      await ticket.done;
    } finally {
      if (listener) ticket.listeners.delete(listener);
    }
    const now = this.held.get(row.id);
    if (!now) {
      throw new ApiError("unavailable", `${row.name} was unloaded before it could be used. Try again.`);
    }
    now.busy += 1;
    now.lastUsed = this.now();
    return this.releaser(row.id);
  }

  private releaser(rowId: string): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const h = this.held.get(rowId);
      if (h) {
        h.busy = Math.max(0, h.busy - 1);
        h.lastUsed = this.now();
      }
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w();
    };
  }

  private enqueue(row: ModelRow, spaceId: string): Ticket {
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A rejection with no listener left must not crash the process; callers await `done` themselves.
    done.catch(() => {});
    const ticket: Ticket = { row, spaceId, listeners: new Set(), done, resolve, reject };
    this.queue.push(ticket);
    this.tickets.set(row.id, ticket);
    this.announcePositions();
    if (!this.working) this.running = this.work();
    return ticket;
  }

  /** Tickets in the order they will be served: spaces take turns, oldest first within a space. */
  private serviceOrder(): Ticket[] {
    const bySpace = new Map<string, Ticket[]>();
    for (const t of this.queue) bySpace.set(t.spaceId, [...(bySpace.get(t.spaceId) ?? []), t]);
    const spaces = [...bySpace.keys()];
    const start = this.lastServedSpace ? spaces.indexOf(this.lastServedSpace) + 1 : 0;
    const rotated = [...spaces.slice(start), ...spaces.slice(0, start)];
    const order: Ticket[] = [];
    for (let round = 0; order.length < this.queue.length; round++) {
      for (const space of rotated) {
        const t = bySpace.get(space)?.[round];
        if (t) order.push(t);
      }
    }
    return order;
  }

  private announcePositions(): void {
    this.serviceOrder().forEach((t, i) => {
      const progress: LoadProgress = { state: "queued", position: i + 1 + (this.working ? 1 : 0) };
      this.setState(t.row.id, "queued", { position: progress.position });
      for (const l of t.listeners) l(progress);
    });
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const ticket = this.serviceOrder()[0];
        if (!ticket) break;
        this.queue.splice(this.queue.indexOf(ticket), 1);
        this.lastServedSpace = ticket.spaceId;
        this.announcePositions();
        try {
          await this.load(ticket);
          ticket.resolve();
        } catch (err) {
          this.setState(ticket.row.id, "failed", { error: ApiError.from(err).message });
          ticket.reject(err);
        } finally {
          this.tickets.delete(ticket.row.id);
        }
      }
    } finally {
      this.working = false;
    }
  }

  private async load(ticket: Ticket): Promise<void> {
    const { row } = ticket;
    const wanted = { id: row.id, name: row.name, footprint: this.footprint(row) };
    // Waits are real time; the injected clock only orders last use.
    const deadline = Date.now() + (this.o.roomTimeoutMs ?? 60_000);
    for (;;) {
      const plan = planLoad(this.node(), this.loadedModels(), wanted);
      if (plan.ok) {
        for (const id of plan.evict) await this.evict(id);
        break;
      }
      if (plan.why === "in_use" && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(10, deadline - Date.now()));
          this.waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        continue;
      }
      throw new ApiError("unavailable", plan.message, {
        neededBytes: plan.neededBytes,
        freeBytes: plan.freeBytes,
      });
    }

    this.setState(row.id, "loading");
    for (const l of ticket.listeners) l({ state: "loading" });
    await this.o.engine.load(row.name);
    const poll = this.o.pollMs ?? 200;
    const give = Date.now() + (this.o.loadTimeoutMs ?? 10 * 60_000);
    for (;;) {
      if (this.stopped)
        throw new ApiError("unavailable", "The server is shutting down. Try again once it is back.");
      const status = (await this.o.engine.status()).find((s) => s.name === row.name);
      if (status?.state === "loaded") break;
      if (status?.state === "failed") {
        throw new ApiError(
          "unavailable",
          `${row.name} couldn't be loaded on ${this.o.nodeName}: ${status.error ?? "the engine reported a failure"}. The file may be damaged; download it again.`,
        );
      }
      if (Date.now() > give) {
        await this.o.engine.unload(row.name).catch(() => {});
        throw new ApiError(
          "unavailable",
          `${row.name} took too long to load on ${this.o.nodeName}. Try again, or choose a smaller model.`,
        );
      }
      await new Promise((r) => setTimeout(r, poll));
    }
    this.held.set(row.id, { footprint: wanted.footprint, lastUsed: this.now(), busy: 0 });
    this.setState(row.id, "loaded");
    for (const l of ticket.listeners) l({ state: "loaded" });
  }

  private async evict(rowId: string): Promise<void> {
    const row = this.o.store.getModel(rowId);
    this.held.delete(rowId);
    if (row)
      await this.o.engine
        .unload(row.name)
        .catch((e) => this.o.log?.(`Unloading ${row.name} failed: ${(e as Error).message}`));
    this.setState(rowId, "unloaded");
  }

  /** Unloads a model now (removal, or an admin's request). Running requests on it end with an error. */
  async unload(rowId: string): Promise<void> {
    if (this.held.has(rowId)) await this.evict(rowId);
  }

  /** Forgets a model entirely: unload it, then tell the engine it is gone. */
  async forget(rowId: string): Promise<void> {
    await this.unload(rowId);
    this.rowStates.delete(rowId);
  }

  touch(rowId: string): void {
    const h = this.held.get(rowId);
    if (h) h.lastUsed = this.now();
  }

  /** Memory the loaded models hold. */
  loadedBytes(): number {
    let sum = 0;
    for (const h of this.held.values()) sum += h.footprint;
    return sum;
  }

  planner(): PlannerNode {
    return this.node();
  }
}
