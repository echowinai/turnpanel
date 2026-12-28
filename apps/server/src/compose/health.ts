import type { KeyObject } from "node:crypto";
import { join } from "node:path";
import type { ServerConfig } from "@turnpanel/config";
import type { AddonManager } from "../addon/manager.js";
import type { AuditLog } from "../audit/log.js";
import type { HealthSources } from "../health/facts.js";
import type { Logger } from "../health/logger.js";
import { HealthService } from "../health/service.js";
import { registerHealthTools } from "../health/tools.js";
import type { Models } from "../models/index.js";
import type { NotificationService } from "../notifications/service.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { KeySource } from "../secrets/node-key.js";
import type { SpaceManager } from "../spaces/space-manager.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import { hostVmCapabilities } from "./runtime.js";

const VM_REASONS: Record<string, string> = {
  intel_mac: "Intel Macs can't run space VMs.",
  virtual_machine:
    "This machine is itself a virtual machine, and its host doesn't allow virtual machines inside it (nested virtualization is off).",
  no_kvm: "/dev/kvm isn't available, so VMs can't run.",
  kvm_permission: "This account can't use /dev/kvm. Add it to the kvm group.",
  windows: "Space VMs aren't supported on Windows; only the Computer space runs here.",
  hypervisor_entitlement_missing: "The VM helper lacks the hypervisor entitlement.",
  vmm_missing: "The turnpanel-vmm helper wasn't found.",
};

/** Health checks, logs and problem reports (health.md). */
export function composeHealth(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  dataDir: string;
  version: string;
  node: { id: string };
  nodePublicKey: KeyObject;
  keySource: KeySource | undefined;
  audit: AuditLog;
  runtime: SpaceRuntime | undefined;
  store: SpaceStore;
  manager: SpaceManager;
  models: Models;
  cluster: Database;
  notifications: NotificationService;
  logger: Logger;
  redactText(text: string): string;
  addon?: AddonManager;
  /** The account token when the account is connected, sent to the add-on with a problem report. */
  accountToken?: () => Promise<string | undefined>;
  /** TurnPanel's mail bridge, for `workspace.mail`. */
  mailBridge?: NonNullable<HealthSources["mailBridge"]>;
  /** The ways to sign in, for `workspace.sign_in`. */
  signIn?: NonNullable<HealthSources["signIn"]>;
  /** Backups, for `workspace.backups`. */
  backups?: NonNullable<HealthSources["backups"]>;
}): HealthService {
  const service = new HealthService({
    sources: {
      config: o.config,
      dataDir: o.dataDir,
      secretKeySource: () => o.keySource,
      audit: {
        dir: join(o.dataDir, "audit", o.node.id),
        verify: () => o.audit.verify(o.nodePublicKey),
        refresh: () => o.audit.refresh(o.nodePublicKey),
        status: () => o.audit.verificationStatus(),
      },
      vmCapability: () => {
        // Without a runtime the machine itself says why, so the helpers are blamed only when they are the reason.
        const caps = o.runtime?.capabilities() ?? hostVmCapabilities(o.config);
        const noVms = VM_REASONS[caps.reason ?? ""] ?? "VMs aren't available here.";
        return {
          available: caps.vms || caps.containers === true,
          reason: caps.vms
            ? "The hypervisor is available."
            : caps.containers
              ? `Spaces run in containers here. ${noVms}`
              : noVms,
        };
      },
      spaces: () =>
        o.store
          .all({ includeArchived: true })
          .filter((s) => s.homeNodeId === o.node.id)
          .map((s) => ({
            id: s.id,
            name: s.name,
            status: o.manager.status(s.id),
            ...(s.archivedAt ? { stoppedOnPurpose: true } : {}),
          })),
      ...(o.addon ? { addon: () => (o.addon as AddonManager).status() } : {}),
      ...(o.mailBridge ? { mailBridge: o.mailBridge } : {}),
      ...(o.signIn ? { signIn: o.signIn } : {}),
      ...(o.backups ? { backups: o.backups } : {}),
      modelEngine: async () => {
        const expected = o.models.store
          .listModels()
          .some((m) => m.nodeId === o.node.id && m.state === "ready");
        if (!expected) return { expected: false, running: false };
        const running = await o.models.engine.status().then(
          () => true,
          () => false,
        );
        return { expected: true, running };
      },
    },
    report: {
      logsDir: join(o.dataDir, "node", "logs"),
      version: o.version,
      redactText: o.redactText,
      ...(o.addon ? { addon: o.addon.client } : {}),
      ...(o.accountToken ? { accountToken: o.accountToken } : {}),
    },
    onCritical: (check) => {
      const admins = o.cluster
        .all<{ user_id: string }>(
          "select user_id from people where removed_at is null and role in ('owner', 'admin')",
        )
        .map((r) => r.user_id);
      o.notifications.send({
        to: admins,
        kind: "system.health",
        title: check.title,
        body: check.detail,
        ...(check.fix?.route ? { link: { route: check.fix.route } } : {}),
        source: { kind: "system", id: check.id },
      });
      o.logger.child("health").warn(`${check.title}: ${check.detail}`, { check: check.id });
    },
  });
  registerHealthTools(o.registry, { service });
  return service;
}
