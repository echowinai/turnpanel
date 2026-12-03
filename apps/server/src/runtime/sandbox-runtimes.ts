import { ApiError, type SpaceVmStatus } from "@turnpanel/api";
import type {
  GuestAgentClient,
  RestartReason,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeEventKind,
  SpaceRuntime,
  SpaceSpec,
  Unsubscribe,
  VmMetrics,
} from "./types.js";

type Sandbox = "vm" | "container";

/**
 * The runtime the server holds for regular spaces (space-runtime.md section 1): it sends each space to the VM
 * runtime or the container runtime by the space's `sandbox`, learned at `ensure`, and answers `capabilities()` for
 * both. Either may be missing; a node with neither has no runtime at all.
 */
export class SandboxRuntimes implements SpaceRuntime {
  private readonly which = new Map<string, Sandbox>();

  constructor(
    private readonly vm: SpaceRuntime | undefined,
    private readonly container: SpaceRuntime | undefined,
    /** What the machine says about VMs when there is no VM runtime to ask. */
    private readonly vmFacts: () => RuntimeCapabilities,
    private readonly cleanup?: Partial<Record<Sandbox, SpaceRuntime>>,
  ) {}

  capabilities(): RuntimeCapabilities {
    const vm = this.vm?.capabilities() ?? this.vmFacts();
    const c = this.container?.capabilities();
    const containerReason = c ? c.containerReason : (vm.containerReason ?? this.vmFacts().containerReason);
    return {
      ...vm,
      containers: c?.containers ?? false,
      ...(containerReason ? { containerReason } : {}),
      containerLimits: c?.containerLimits ?? false,
    };
  }

  /** The runtime for one kind of sandbox, when this node has it. */
  runtimeFor(sandbox: Sandbox): SpaceRuntime | undefined {
    if (sandbox === "container") return this.container;
    return this.vm;
  }

  ensure(space: SpaceSpec): Promise<void> {
    const sandbox = space.sandbox ?? "vm";
    const runtime = this.runtimeFor(sandbox);
    if (!runtime) {
      return Promise.reject(
        new ApiError(
          "unavailable",
          sandbox === "container"
            ? "This node can't run container spaces. They need Linux and a working container runtime."
            : "This node can't run space VMs.",
        ),
      );
    }
    this.which.set(space.spaceId, sandbox);
    return runtime.ensure(space);
  }

  private of(spaceId: string): SpaceRuntime {
    const sandbox = this.which.get(spaceId);
    const runtime = sandbox && this.runtimeFor(sandbox);
    if (!runtime) {
      throw new ApiError("space_offline", "This space is stopped. Start it from Runtime settings to use it.");
    }
    return runtime;
  }

  start(spaceId: string): Promise<void> {
    return this.of(spaceId).start(spaceId);
  }

  private forCleanup(spaceId: string, sandbox?: Sandbox): SpaceRuntime | undefined {
    const kind = this.which.get(spaceId) ?? sandbox;
    return kind ? (this.cleanup?.[kind] ?? this.runtimeFor(kind)) : undefined;
  }

  async stop(spaceId: string, opts: { graceSeconds: number; sandbox?: Sandbox }): Promise<void> {
    await this.forCleanup(spaceId, opts.sandbox)?.stop(spaceId, opts);
  }

  restart(spaceId: string, reason: RestartReason): Promise<void> {
    return this.of(spaceId).restart(spaceId, reason);
  }

  status(spaceId: string): SpaceVmStatus {
    const sandbox = this.which.get(spaceId);
    return (sandbox && this.runtimeFor(sandbox)?.status(spaceId)) || "stopped";
  }

  internalListener(spaceId: string): { host: "127.0.0.1"; port: number; guestUrl: string } {
    const runtime = this.of(spaceId);
    if (!runtime.internalListener) throw new ApiError("not_found", "This space has no internal listener.");
    return runtime.internalListener(spaceId);
  }

  apiSocket(spaceId: string): string | undefined {
    return this.which.has(spaceId) ? this.of(spaceId).apiSocket?.(spaceId) : undefined;
  }

  async detach(): Promise<void> {
    await this.vm?.detach?.();
    await this.container?.detach?.();
    this.which.clear();
  }

  agent(spaceId: string): GuestAgentClient {
    return this.of(spaceId).agent(spaceId);
  }

  metrics(spaceId: string): VmMetrics {
    return this.of(spaceId).metrics(spaceId);
  }

  async destroy(spaceId: string, opts: { keepData: boolean; sandbox?: Sandbox }): Promise<void> {
    await this.forCleanup(spaceId, opts.sandbox)?.destroy(spaceId, opts);
    this.which.delete(spaceId);
  }

  async removeData(spaceId: string, sandbox?: Sandbox, scope?: "space"): Promise<void> {
    await this.forCleanup(spaceId, sandbox)?.removeData?.(spaceId, sandbox, scope);
  }

  on<K extends RuntimeEventKind>(
    event: K,
    handler: (e: Extract<RuntimeEvent, { kind: K }>) => void,
  ): Unsubscribe {
    const offs = [this.vm, this.container].map((r) => r?.on(event, handler));
    return () => {
      for (const off of offs) off?.();
    };
  }
}
