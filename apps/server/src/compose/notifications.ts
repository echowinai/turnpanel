import type { InboxTask, SpaceRole } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { Broker } from "../broker/broker.js";
import { attachNotificationHooks, type JobFacts } from "../notifications/hooks.js";
import { InboxTaskStore } from "../notifications/inbox-tasks.js";
import { registerInboxTaskTools } from "../notifications/inbox-tasks-tools.js";
import { createWebPushSender, loadOrCreateVapid, type PushSender } from "../notifications/push.js";
import { NotificationService } from "../notifications/service.js";
import { createSmtp, type Smtp } from "../notifications/smtp.js";
import { NotificationStore } from "../notifications/store.js";
import { registerNotificationTools } from "../notifications/tools.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";

export interface NotificationParts {
  service: NotificationService;
  /** The people who may answer any approval in a space: its admins and the workspace's admins. */
  spaceAdmins(spaceId: string): string[];
  /** Drops what a person was told about spaces they can no longer reach. */
  removeForLostSpaces(personId: string, spaceIds: readonly string[]): void;
  start(): void;
  stop(): void;
}

/** Notifications, push and email (notifications.md): the service, its tools, and the hooks that turn job events into notices. */
export function composeNotifications(o: {
  registry: ToolRegistry;
  broker: Broker;
  cluster: Database;
  hub: Hub;
  config: ServerConfig;
  workspaceSecrets: WorkspaceSecrets;
  publicUrl(): string;
  job(spaceId: string, jobId: string): JobFacts | undefined;
  /** The sender the mail transport has in force (notifications/mail.ts), or undefined while email is off. */
  mail?: () => Smtp | undefined;
  /** Wakes Director when a person answers or resolves a Director-created Inbox Kanban task. */
  onDirectorTaskResolved?: (personId: string, task: InboxTask) => void;
}): NotificationParts {
  const cfg = o.config.values;
  const store = new NotificationStore(o.cluster);
  const inboxTasks = new InboxTaskStore(o.cluster);
  const vapid = loadOrCreateVapid(o.workspaceSecrets);

  const ownerEmail = () =>
    o.cluster.get<{ email: string }>(
      `select u.email as email from people p join "user" u on u.id = p.user_id where p.role = 'owner' and p.removed_at is null limit 1`,
    )?.email;
  // The contact the push services may use to reach the operator is the owner's email; it is read when sending
  // because the owner may not exist yet when the server starts.
  const push: PushSender = {
    send: (target, payload) =>
      createWebPushSender(vapid, `mailto:${ownerEmail() ?? "admin@localhost"}`).send(target, payload),
  };

  // Email follows the workspace settings as they are now: an admin can set SMTP up or remove it without a restart.
  // The mail transport (SMTP or TurnPanel's mail bridge) decides; without one, here is SMTP from the settings.
  let smtpCache: { key: string; smtp: Smtp } | undefined;
  const currentSmtp = (): Smtp | undefined => {
    if (o.mail) return o.mail();
    if (!cfg.smtpHost || !cfg.smtpFrom) return undefined;
    const settings = {
      host: cfg.smtpHost,
      port: cfg.smtpPort ?? 587,
      security: cfg.smtpSecurity ?? ("starttls" as const),
      username: cfg.smtpUsername,
      password: cfg.smtpPassword,
      from: cfg.smtpFrom,
    };
    const key = JSON.stringify(settings);
    if (smtpCache?.key !== key) smtpCache = { key, smtp: createSmtp(settings) };
    return smtpCache.smtp;
  };

  const canAccessSpace = (personId: string, spaceId: string) =>
    o.broker.effectiveSpaceRole(personId, spaceId) !== undefined;

  // Everyone in a space with one of these roles; workspace admins count as the admins of every space.
  const peopleWithRoles = (spaceId: string, roles: readonly SpaceRole[]): string[] =>
    o.cluster
      .all<{ user_id: string }>("select user_id from people where removed_at is null")
      .map((r) => r.user_id)
      .filter((id) => {
        const role = o.broker.effectiveSpaceRole(id, spaceId);
        return role !== undefined && roles.includes(role);
      });

  const service = new NotificationService({
    store,
    hub: o.hub,
    peopleWithRoles,
    people: {
      active: (personId) =>
        o.cluster.get("select 1 as x from people where user_id = ? and removed_at is null", [personId]) !==
        undefined,
      email: (personId) =>
        o.cluster.get<{ email: string }>(`select email from "user" where id = ?`, [personId])?.email,
    },
    canAccessSpace,
    push,
    get smtp() {
      return currentSmtp();
    },
    pushAllowed: () => cfg.airGap !== true,
    baseUrl: o.publicUrl,
  });

  registerNotificationTools(o.registry, {
    service,
    store,
    vapidPublicKey: () => vapid.publicKey,
    isSpaceMember: canAccessSpace,
    canAccessSpace,
    spacesOf: (personId) =>
      o.cluster
        .all<{ id: string }>("select id from spaces")
        .map((r) => r.id)
        .filter((id) => canAccessSpace(personId, id)),
  });

  registerInboxTaskTools(o.registry, {
    store: inboxTasks,
    canAccessSpace,
    changed: (personId) =>
      o.hub.publish("workspace:notifications", { type: "inbox.tasks.changed", personId }),
    onDirectorTaskResolved: (personId, task) => o.onDirectorTaskResolved?.(personId, task),
  });

  const spaceAdmins = (spaceId: string): string[] =>
    o.cluster
      .all<{ user_id: string }>(
        `select user_id from people where removed_at is null and (role in ('owner', 'admin')
           or user_id in (select user_id from space_members where space_id = ? and role = 'admin'))`,
        [spaceId],
      )
      .map((r) => r.user_id);

  const detach = attachNotificationHooks({ hub: o.hub, service, job: o.job, spaceAdmins });

  return {
    service,
    spaceAdmins,
    removeForLostSpaces(personId, spaceIds) {
      for (const spaceId of spaceIds)
        if (!canAccessSpace(personId, spaceId)) service.removeForSpace(personId, spaceId);
    },
    start: () => service.start(),
    stop() {
      detach();
      service.stop();
    },
  };
}
