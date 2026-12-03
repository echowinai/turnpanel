import { join } from "node:path";
import { ApiError, type AuditRecordInput } from "@turnpanel/api";
import { endpoint, findChromium, type ServerConfig } from "@turnpanel/config";
import type { Broker } from "../broker/broker.js";
import { HostChromium } from "../browser/host-chromium.js";
import {
  BrowserManager,
  GuestBrowserBackend,
  GuestBrowserFiles,
  HostBrowserFiles,
  HostChromiumBackend,
  registerBrowserTools,
} from "../browser/index.js";
import type { JobBlobs } from "../jobs/blobs.js";
import type { JobService } from "../jobs/job-service.js";
import { SPACE_OWNER } from "../jobs/space-owner.js";
import type { NotificationService } from "../notifications/service.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { GuestUsers } from "../runtime/guest-users.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { Database } from "../storage/database.js";
import type { Layout } from "./layout.js";

/** The gvproxy gateway: where a VM reaches the host's egress proxy (vm-networking.md section 2). */
const HOST_FROM_VM = "192.168.127.254";

/**
 * Who may take control of the browser (browser.md section 3): the space's admins, and the owner of the job that
 * is waiting for a person. Not everyone who may act in the space.
 */
export function mayTakeControlPolicy(o: {
  role: "admin" | "member" | "viewer" | undefined;
  personId: string;
  handoffJobOwner: string | undefined;
}): boolean {
  if (o.role === "admin") return true;
  if (o.role === undefined || o.role === "viewer") return false;
  return o.handoffJobOwner !== undefined && o.handoffJobOwner === o.personId;
}

/**
 * The Chromium of spaces on the host (browser.md section 1), shared by their browsers and app tests: the
 * configured one, TurnPanel's own Chrome for Testing under `<data>/browsers`, or one found on the computer.
 */
export function createHostChromium(o: {
  config: ServerConfig;
  dataDir: string;
  log(message: string): void;
}): HostChromium {
  const platform = o.config.platform ?? process.platform;
  return new HostChromium({
    configured: () => o.config.values.superSpaceBrowser,
    download: () => endpoint("chromeForTesting", o.config),
    dir: join(o.dataDir, "browsers"),
    find: () => findChromium(platform),
    platform,
    log: o.log,
  });
}

/**
 * The browser of a space on the host: its own profile in the space's folder (never a person's everyday browser
 * profile), its downloads under the space's `work/`, and the latest launch's output beside the profile.
 */
export function hostSpaceBackend(o: {
  hostChromium: HostChromium;
  dir: string;
  log(message: string): void;
}): HostChromiumBackend {
  return new HostChromiumBackend({
    executable: (progress) => o.hostChromium.executable(progress),
    userDataDir: join(o.dir, "browser"),
    downloadRoot: join(o.dir, "work", "downloads"),
    logFile: join(o.dir, "browser.log"),
    log: o.log,
  });
}

/** The agent browser (browser.md): one session per space, in the VM or, for Computer and local spaces, a Chromium on the host. */
export function composeBrowser(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  layout: Layout;
  broker: Broker;
  hostChromium: HostChromium;
  log(message: string): void;
  runtime: SpaceRuntime | undefined;
  /** No VM (Computer, a local space): the browser is a Chromium on the host. */
  onHost(spaceId: string): boolean;
  /** The egress proxy's port for a space, once it exists. */
  egressPort(spaceId: string): number | undefined;
  linuxUser(personId: string): string;
  spaceRunnerUser: string;
  /** Makes a person's Linux user in the VM before a call runs as it (shared with jobs and terminals). */
  guestUsers: GuestUsers;
  space(spaceId: string): { db: Database; jobs: JobService };
  blobs: JobBlobs;
  notifications: NotificationService;
  spaceAdmins(spaceId: string): string[];
  audit: { record(input: AuditRecordInput): unknown };
}): BrowserManager {
  const setting = (spaceId: string, key: string): unknown => {
    const row = o
      .space(spaceId)
      .db.get<{ value: string }>("select value from space_settings where key = ?", [key]);
    return row ? JSON.parse(row.value) : undefined;
  };

  const manager = new BrowserManager({
    backendFor: (spaceId) => {
      if (o.onHost(spaceId))
        return hostSpaceBackend({ hostChromium: o.hostChromium, dir: o.layout.dir(spaceId), log: o.log });
      const runtime = o.runtime;
      if (!runtime)
        throw new ApiError("space_offline", "This node can't run space VMs, so it has no space browser.");
      return new GuestBrowserBackend(() => runtime.agent(spaceId), {
        proxy: () => {
          const port = o.egressPort(spaceId);
          return port ? `${HOST_FROM_VM}:${port}` : undefined;
        },
      });
    },
    sessionStoreFor: (spaceId) => ({
      load: () => setting(spaceId, "browser.session"),
      save: (state) => {
        const db = o.space(spaceId).db;
        if (state === null) db.run("delete from space_settings where key = ?", ["browser.session"]);
        else
          db.run(
            "insert into space_settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
            ["browser.session", JSON.stringify(state)],
          );
      },
    }),
    filesFor: (spaceId) => {
      if (o.onHost(spaceId))
        return new HostBrowserFiles([join(o.layout.dir(spaceId), "work"), o.layout.folder(spaceId)]);
      const runtime = o.runtime as SpaceRuntime;
      return new GuestBrowserFiles(
        () => runtime.agent(spaceId),
        (personId) => (personId ? o.linuxUser(personId) : o.spaceRunnerUser),
        o.guestUsers.forSpace(spaceId),
      );
    },
    audit: (spaceId, action, who, details) =>
      o.audit.record({
        actor: who.personId
          ? { type: "person", id: who.personId }
          : who.jobId
            ? { type: "job", id: who.jobId }
            : { type: "system", id: "system" },
        action,
        outcome: "success",
        target: { type: "space", id: spaceId },
        context: { space: spaceId, ...(who.jobId ? { job: who.jobId } : {}) },
        ...(details ? { details } : {}),
      }),
    handoffNotice: (spaceId, jobId, reason) => {
      let job: ReturnType<JobService["get"]> | undefined;
      try {
        job = o.space(spaceId).jobs.get(jobId);
      } catch {
        return;
      }
      o.space(spaceId).jobs.notice(jobId, {
        level: "info",
        code: "browser_handoff",
        text: `The browser needs a person: ${reason}. Open the space's Browser view, take control, then give it back.`,
      });
      o.notifications.send({
        to: job.ownerId === SPACE_OWNER ? o.spaceAdmins(spaceId) : [job.ownerId],
        kind: "job.browser_handoff",
        spaceId,
        title: "A job needs you in the browser",
        body: reason,
        link: { route: `/spaces/${spaceId}/jobs/${jobId}` },
        source: { kind: "job", id: jobId },
      });
    },
    storeOutput: async (spaceId, jobId, _mime, bytes) => {
      // A program run has no job to attach the picture to; its caller gets the image inline instead.
      if (!jobId) return undefined;
      const stored = await o.blobs.store(spaceId, jobId, bytes);
      return { blobId: stored.blobId };
    },
    settings: (spaceId) => ({
      cdpEnabled: () => setting(spaceId, "browser.cdp") === true,
      maxTabs: () => (setting(spaceId, "browser.max_tabs") as number | undefined) ?? 20,
    }),
    // The job's owner and the space's admins, not everyone who may act (browser.md section 3).
    mayTakeControl: (spaceId, personId, jobId) => {
      let handoffJobOwner: string | undefined;
      if (jobId) {
        try {
          handoffJobOwner = o.space(spaceId).jobs.get(jobId).ownerId;
        } catch {
          handoffJobOwner = undefined;
        }
      }
      return mayTakeControlPolicy({
        role: o.broker.effectiveSpaceRole(personId, spaceId),
        personId,
        handoffJobOwner,
      });
    },
  });

  registerBrowserTools(o.registry, { service: (id) => manager.service(id) });
  return manager;
}
