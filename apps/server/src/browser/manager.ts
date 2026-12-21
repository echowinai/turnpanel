import type { BrowserStreamPort } from "../stream/server.js";
import type { BrowserBackend } from "./backend.js";
import type { LiveViewer } from "./live.js";
import {
  type BrowserAuditAction,
  type BrowserFiles,
  BrowserService,
  type BrowserServiceDeps,
  type JobTab,
} from "./service.js";

export interface BrowserManagerDeps {
  /** The browser for a space: a VM's, or the Super Space's. One per space. */
  backendFor(spaceId: string): BrowserBackend;
  filesFor(spaceId: string): BrowserFiles;
  sessionStoreFor?(spaceId: string): NonNullable<BrowserServiceDeps["sessionStore"]>;
  audit(
    spaceId: string,
    action: BrowserAuditAction,
    who: { personId?: string; jobId?: string },
    details?: Record<string, unknown>,
  ): void;
  /** Writes a notice into the job and notifies the people it is waiting for (jobs.md section 4). */
  handoffNotice?(spaceId: string, jobId: string, reason: string): void;
  storeOutput?: (
    spaceId: string,
    jobId: string | undefined,
    mime: string,
    bytes: Uint8Array,
  ) => Promise<{ blobId: string } | undefined>;
  settings?(spaceId: string): { cdpEnabled(): boolean; maxTabs(): number };
  mayTakeControl?(spaceId: string, personId: string, handoffJobId: string | undefined): boolean;
  timing?: BrowserServiceDeps["timing"];
}

/**
 * Every space's browser session, created on first use, and the live view's connection to the
 * stream server. This is the one thing server.ts builds for the browser.
 */
export class BrowserManager implements BrowserStreamPort {
  private readonly services = new Map<string, BrowserService>();

  constructor(private readonly deps: BrowserManagerDeps) {}

  pendingHandoff(spaceId: string) {
    return this.services.get(spaceId)?.pendingHandoff() ?? null;
  }

  service(spaceId: string): BrowserService {
    let s = this.services.get(spaceId);
    if (!s) {
      const d = this.deps;
      s = new BrowserService({
        spaceId,
        backend: d.backendFor(spaceId),
        files: d.filesFor(spaceId),
        ...(d.sessionStoreFor ? { sessionStore: d.sessionStoreFor(spaceId) } : {}),
        audit: (action, who, details) => d.audit(spaceId, action, who, details),
        ...(d.handoffNotice
          ? { handoffNotice: (jobId, reason) => d.handoffNotice?.(spaceId, jobId, reason) }
          : {}),
        ...(d.storeOutput
          ? {
              storeOutput: (jobId, mime, bytes) =>
                (d.storeOutput as NonNullable<typeof d.storeOutput>)(spaceId, jobId, mime, bytes),
            }
          : {}),
        ...(d.settings ? { settings: d.settings(spaceId) } : {}),
        ...(d.mayTakeControl
          ? { mayTakeControl: (personId, jobId) => d.mayTakeControl?.(spaceId, personId, jobId) ?? true }
          : {}),
        ...(d.timing ? { timing: d.timing } : {}),
      });
      this.services.set(spaceId, s);
    }
    return s;
  }

  attach(spaceId: string, viewer: LiveViewer, opts: { canControl: boolean }): () => void {
    return this.service(spaceId).addViewer(viewer, opts);
  }

  input(spaceId: string, viewer: LiveViewer, input: unknown) {
    return this.service(spaceId).handleInput(viewer, input);
  }

  /** A job's open tabs in a space whose browser is running; none (and no browser started) otherwise. */
  jobTabs(spaceId: string, jobId: string): JobTab[] {
    return this.services.get(spaceId)?.jobTabs(jobId) ?? [];
  }

  /** Closes a job's tabs (browser.md section 4, "When the job is done"); never starts a browser to do it. */
  closeJobTabs(
    spaceId: string,
    jobId: string,
    reason: "person" | "job-archived",
    only?: readonly string[],
  ): Promise<string[]> {
    return this.services.get(spaceId)?.closeJobTabs(jobId, reason, only) ?? Promise.resolve([]);
  }

  async spaceReady(spaceId: string): Promise<void> {
    await this.service(spaceId).warm();
  }

  /** The space's VM stopped or restarted: its browser went with it. */
  async spaceStopped(spaceId: string): Promise<void> {
    await this.services.get(spaceId)?.stop("shutdown");
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.services.values()].map((s) => s.disconnect()));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.services.values()].map((s) => s.stop("shutdown")));
  }
}
