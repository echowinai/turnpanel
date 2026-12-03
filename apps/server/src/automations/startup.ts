import { ApiError } from "@turnpanel/api";
import type { SpaceRuntime } from "../runtime/types.js";

/** One sandbox's readiness during a boot. The scheduler owns the settling time and ten minute cap. */
export class AutomationStartup {
  private startedAt: number;
  private ready = false;
  private probing = false;
  private generation = 0;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly runtime: SpaceRuntime,
    private readonly spaceId: string,
    private readonly ensureUser: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {
    // Also settle on server adoption: the guest may still be reconnecting.
    this.startedAt = now();
    this.unsubscribe = runtime.on("status", (event) => {
      if (event.spaceId !== spaceId) return;
      if (event.status === "starting" || event.status === "restarting") {
        this.startedAt = now();
        this.generation++;
      }
      if (event.status !== "running") this.ready = false;
    });
  }

  read = (): { startedAt: number; ready: boolean } => {
    if (this.runtime.status(this.spaceId) !== "running") this.ready = false;
    else {
      const agent = this.runtime.agent(this.spaceId);
      if (!agent.connected) this.ready = false;
      if (!this.ready && !this.probing && agent.connected) {
        const generation = this.generation;
        this.probing = true;
        // hello proves the channel is healthy; ensuring the service user proves the guest can accept work.
        void agent
          .hello()
          .then(() => this.ensureUser())
          .then(() => {
            if (
              generation === this.generation &&
              agent.connected &&
              this.runtime.status(this.spaceId) === "running"
            )
              this.ready = true;
          })
          .catch(() => {})
          .finally(() => {
            this.probing = false;
          });
      }
    }
    return { startedAt: this.startedAt, ready: this.ready };
  };

  stop(): void {
    this.generation++;
    this.unsubscribe();
  }
}

/** Classifies infrastructure errors before execution; a script's output never reaches this function. */
export function isStartupFailure(error: unknown): boolean {
  if (error instanceof ApiError && ["space_offline", "vm_restarting"].includes(error.code)) return true;
  const reason = error instanceof Error ? error.message : String(error);
  return /ECONNREFUSED|guest agent.*(?:connect|offline|ready)|space.*(?:offline|restarting|not connected)|users\.ensure|account in this space's VM couldn't be set up|harness.*not ready/i.test(
    reason,
  );
}
