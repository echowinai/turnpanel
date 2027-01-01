import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { settingsTools } from "@turnpanel/api";
import { BASE_IMAGE_PUBLIC_KEYS, endpoint, type ServerConfig } from "@turnpanel/config";
import type { AccountConnection } from "../account/account-connection.js";
import type { AddonManager } from "../addon/manager.js";
import { BaseImages } from "../machine/base-images.js";
import { registerMachineTools } from "../machine/tools.js";
import { VitalsSampler } from "../machine/vitals.js";
import type { Models } from "../models/index.js";
import type { Mail } from "../notifications/mail.js";
import type { Smtp } from "../notifications/smtp.js";
import { TunnelManager } from "../reaching/tunnel.js";
import type { AuditRecorder, ToolRegistry } from "../registry/registry.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { blocksAutomaticImageDownloads, readCombinedUpdate } from "../updates/combined-update.js";
import type { WorkspaceSettingsService } from "../workspace-settings/service.js";
import type { TelemetryFacts } from "../workspace-settings/telemetry-preview.js";
import { registerSettingsTools } from "../workspace-settings/tools.js";
import { hostVmCapabilities } from "./runtime.js";

/** Where the proxy listener is when the settings don't say: a Unix socket (short enough for the OS limit), or a loopback port on Windows. */
export function defaultProxySocket(
  dataDir: string,
  configured: string | undefined,
  platform = process.platform,
): string {
  if (configured) return configured;
  if (platform === "win32") return "127.0.0.1:7338";
  const inData = join(dataDir, "node", "proxy.sock");
  // Unix socket paths are limited to about 100 bytes.
  if (Buffer.byteLength(inData) < 90) return inData;
  return join(tmpdir(), `tp-${createHash("sha256").update(dataDir).digest("hex").slice(0, 12)}.sock`);
}
export interface SettingsParts {
  vitals: VitalsSampler;
  settings: WorkspaceSettingsService;
  tunnel: TunnelManager;
  images: BaseImages;
  /** The mail sender now in force (SMTP or TurnPanel's mail bridge), for email senders. */
  smtp(): Smtp | undefined;
  hostedAllowedForSpace(spaceId: string): boolean;
  /** Counts only (telemetry-preview.ts): what the telemetry readout and the starter events are built from. */
  telemetryFacts(): TelemetryFacts;
}

/** Workspace settings, HTTPS switching, the tunnel, this machine and the base image (config-and-air-gap.md, reaching.md, base-image.md). */
export function composeSettings(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  dataDir: string;
  cluster: Database;
  hub: Hub;
  secrets: WorkspaceSecrets;
  audit: AuditRecorder;
  account: AccountConnection;
  /** The add-on runs the tunnel (addon.md §7); it is stopped in air-gapped mode. */
  addon: AddonManager;
  /** Where email goes (notifications/mail.ts): SMTP or TurnPanel's mail bridge. */
  mail: Mail;
  /** Built early, because other parts read settings at construction; its hooks are filled in here. */
  settings: WorkspaceSettingsService;
  settingsHooks: {
    airGapChanged: (enabled: boolean) => void | Promise<void>;
  };
  runtime: SpaceRuntime | undefined;
  models: Models;
  store: SpaceStore;
  version: string;
  /** The harnesses installed in this node's spaces (telemetry/harness-kinds.ts). */
  harnessKinds(): string[];
  /** What the telemetry service puts around its events. */
  telemetryEnvelope(): settingsTools.TelemetryEnvelope;
  proxyListener: string | undefined;
  /** This node, which the tunnel names to the tunnel service. */
  node: {
    id: string;
    name: string;
  };
  isFrontDoor(): boolean;
  /** Tests point these at fakes. */
  overrides?: {
    fetch?: typeof fetch;
    imageKeys?: typeof BASE_IMAGE_PUBLIC_KEYS;
  };
  closeOutsideConnections?(): void;
}): SettingsParts {
  const tunnel = new TunnelManager({
    config: o.config,
    cluster: o.cluster,
    secrets: o.secrets,
    audit: o.audit,
    addon: o.addon.client,
    account: o.account,
    isFrontDoor: o.isFrontDoor,
    allowsCustomDomains: () => !o.settings.isPersonalInstallation(),
    proxyListener: () => o.proxyListener,
    device: () => {
      const workspace =
        o.cluster.get<{
          name: string;
        }>("select name from workspace limit 1")?.name ?? "TurnPanel";
      return {
        id: `tp2-${o.node.id}`,
        name: `${workspace} (TurnPanel v2, ${o.node.name})`.slice(0, 64),
      };
    },
    organizationName: () =>
      o.cluster.get<{
        name: string;
      }>("select name from workspace limit 1")?.name ?? "",
  });
  const settings = o.settings;
  o.settingsHooks.airGapChanged = async (enabled) => {
    // Everything that reaches outside stops now; the egress policy reads the flag on every connection.
    await tunnel.reconcile();
    await o.addon.reconcile();
    if (enabled) o.closeOutsideConnections?.();
    else await tunnel.reconcile();
  };
  const images = new BaseImages({
    config: o.config,
    dataDir: o.dataDir,
    trusted: o.overrides?.imageKeys ?? BASE_IMAGE_PUBLIC_KEYS,
    publish: (event) => o.hub.publish("workspace:image", event),
    audit: o.audit,
    // Containers boot the same base image as VMs (space-runtime.md §9.2).
    // A restarted server must wait for its installer's successful result before fetching the image.
    canAutoDownload: async () => {
      try {
        const run = await readCombinedUpdate(o.dataDir);
        return !blocksAutomaticImageDownloads(run);
      } catch {
        return false;
      }
    },
    canRunVms: () => o.runtime?.capabilities().vms === true || o.runtime?.capabilities().containers === true,
    ...(o.overrides?.fetch
      ? {
          fetch: o.overrides.fetch,
        }
      : {}),
  });
  images.watch();
  const smtp = (): Smtp | undefined => o.mail.sender();
  const hostedAccess = {
    get: (): "all" | string[] => {
      const row = o.cluster.get<{
        settings: string;
      }>("select settings from workspace limit 1");
      const allowed = (
        row
          ? (JSON.parse(row.settings) as {
              hostedModels?: {
                allowedSpaces?: "all" | string[];
              };
            })
          : {}
      ).hostedModels?.allowedSpaces;
      return allowed ?? "all";
    },
    set(allowed: "all" | string[]): void {
      const row = o.cluster.get<{
        settings: string;
      }>("select settings from workspace limit 1");
      const json = row ? (JSON.parse(row.settings) as Record<string, unknown>) : {};
      json.hostedModels = {
        ...((json.hostedModels as object | undefined) ?? {}),
        allowedSpaces: allowed,
      };
      o.cluster.run("update workspace set settings = ?", [JSON.stringify(json)]);
    },
  };
  const telemetryFacts = (): TelemetryFacts => ({
    version: o.version,
    platform: process.platform,
    arch: process.arch,
    vmCapable: o.runtime?.capabilities().vms === true,
    spaces: o.store.all({
      includeArchived: false,
    }).length,
    people:
      o.cluster.get<{
        n: number;
      }>("select count(*) as n from people where removed_at is null")?.n ?? 0,
    nodes:
      o.cluster.get<{
        n: number;
      }>("select count(*) as n from nodes")?.n ?? 1,
    harnessKinds: o.harnessKinds(),
  });
  registerSettingsTools(o.registry, {
    settings,
    smtp: () => o.mail.smtpSettings(),
    mail: o.mail,
    telemetryFacts,
    telemetryEnvelope: o.telemetryEnvelope,
    tunnel,
    hostedAccess,
  });
  const vitals = new VitalsSampler({
    dataDir: o.dataDir,
    gpuName: async () => (await o.models.hardware.info()).gpu[0]?.name ?? null,
  });
  registerMachineTools(o.registry, {
    ...(o.config.values.containerNode ? { containerNode: o.config.values.containerNode } : {}),
    probe: {
      variant: () => o.config.values.variant ?? "server",
      website: () => {
        const site = endpoint("website", o.config);
        return "url" in site ? site.url : undefined;
      },
      dataDir: o.dataDir,
      capabilities: () => o.runtime?.capabilities() ?? hostVmCapabilities(o.config),
      gpu: async () => (await o.models.hardware.info()).gpu,
    },
    images,
    vitals,
    downloadUnavailable: () =>
      o.config.values.airGap
        ? "Air-gapped mode makes no outside calls. Copy the base image file to <data>/images/ instead."
        : o.config.values.baseImage
          ? "This server is set to use a base image file (base_image), so nothing needs downloading."
          : null,
    // A system extension's machine is chosen and kept by whoever runs the computer (distribution.md section 1).
    managed: () => o.config.install === "sysext" || o.config.sources.baseImage !== "default",
    hostAccess: () => o.config.values.hostAccess !== false,
  });
  return {
    settings,
    tunnel,
    images,
    smtp,
    telemetryFacts,
    vitals,
    hostedAllowedForSpace: (spaceId) => {
      const allowed = hostedAccess.get();
      return allowed === "all" || allowed.includes(spaceId);
    },
  };
}
