import { notificationTools, type SpaceRole } from "@turnpanel/api";
import type { Hub } from "../stream/hub.js";
import { notificationEmail } from "./email-templates.js";
import type { PushSender } from "./push.js";
import { nextAllowedTime } from "./quiet-hours.js";
import type { Smtp } from "./smtp.js";
import type { NotificationStore } from "./store.js";

type NotificationType = notificationTools.NotificationType;
type NotificationView = notificationTools.NotificationView;
type NotificationPriority = notificationTools.NotificationPriority;
type NotificationRule = notificationTools.NotificationRule;
type QuietHours = notificationTools.QuietHours;

const { ANY, NOTIFICATION_KINDS, PRIORITY_DEFAULTS } = notificationTools;

/** How one notification reaches one person. Off means it isn't created. */
export interface Delivery {
  enabled: boolean;
  push: boolean;
  email: boolean;
}

/** Groups whose notifications don't depend on access to a space (you may be told you lost it). */
const NOT_SPACE_BOUND: ReadonlySet<NotificationType> = new Set(["access", "security", "system"]);

const NEEDS_YOU_EMAIL_DELAY_MS = 30 * 60_000;
const EMAIL_BATCH_MS = 15 * 60_000;
const RETENTION_MS = 90 * 24 * 3600_000;
const PURGE_EVERY_MS = 3600_000;

export interface NotificationPeople {
  /** False for people who were removed from the workspace. */
  active(personId: string): boolean;
  email(personId: string): string | undefined;
}

export interface NotificationServiceDeps {
  store: NotificationStore;
  hub: Hub;
  people: NotificationPeople;
  canAccessSpace(personId: string, spaceId: string): boolean;
  /** Everyone whose role in the space (workspace admins count as its admins) is one of these. */
  peopleWithRoles?(spaceId: string, roles: readonly SpaceRole[]): readonly string[];
  /** Groups a space's admins muted for everyone in it (notifications.md §2). */
  mutedTypes?(spaceId: string): readonly NotificationType[];
  /** Absent when push can't be sent. */
  push?: PushSender;
  /** Absent when SMTP isn't configured; email is then off. */
  /** A getter lets email be turned on or off in Workspace settings without a restart. */
  smtp?: Smtp | undefined;
  /** False when outside calls are off (air-gapped), so push is skipped. */
  pushAllowed?(): boolean;
  /** The workspace's web address, to make links in emails absolute. */
  baseUrl?(): string | undefined;
  clock?(): Date;
}

export interface SendInput {
  /** People to tell. With `roles` too, everyone in either. */
  to?: readonly string[];
  /** Space roles to tell (needs `spaceId`): viewers, members, admins. */
  roles?: readonly SpaceRole[];
  /** A key of NOTIFICATION_KINDS, or a custom kind's id that notify.send declared. */
  kind: notificationTools.SystemNotificationKind | `custom:${string}`;
  /** Leave out for the kind's default. */
  priority?: NotificationPriority | undefined;
  spaceId?: string | undefined;
  title: string;
  body?: string | undefined;
  link?: { route: string } | undefined;
  source: NotificationView["source"];
  request?: NotificationView["request"] | undefined;
}

/** The group and default priority of a kind; undefined for a custom kind nobody declared. */
/**
 * A notification about to be made for one person, before their own rules decide whether and how it is delivered
 * (the Director's wake feed, director.md section 6).
 */
export interface NotificationCandidate {
  personId: string;
  kind: string;
  group: NotificationType;
  priority: NotificationPriority;
  spaceId?: string;
  title: string;
  body?: string;
  link?: { route: string };
  source: NotificationView["source"];
  request?: NotificationView["request"];
}

export function kindInfo(
  store: NotificationStore,
  kind: string,
): { group: NotificationType; priority: NotificationPriority; label: string } | undefined {
  const system = (NOTIFICATION_KINDS as Record<string, notificationTools.NotificationKindInfo>)[kind];
  if (system) return system;
  const custom = store.customKind(kind);
  return custom ? { group: "agent", priority: custom.priority, label: custom.label } : undefined;
}

/**
 * How a notification of this kind and priority reaches a person: the most specific of their rules wins
 * (kind and priority, the kind, the priority, then every kind), otherwise the priority's default
 * (notifications.md §2b). Security email can't be turned off.
 */
export function resolveDelivery(
  rules: readonly NotificationRule[],
  kind: string,
  priority: NotificationPriority,
  group: NotificationType,
): Delivery {
  const find = (k: string, p: string) => rules.find((r) => r.kind === k && r.priority === p);
  const rule = find(kind, priority) ?? find(kind, ANY) ?? find(ANY, priority) ?? find(ANY, ANY);
  const out: Delivery = rule
    ? { enabled: rule.enabled, push: rule.push, email: rule.email }
    : { enabled: true, ...PRIORITY_DEFAULTS[priority] };
  if (group === "security") return { ...out, enabled: true, email: true };
  return out;
}

/** Creates notifications, shows them in the app and sends push and email (notifications.md). */
export class NotificationService {
  private readonly clock: () => Date;
  private ticking = false;
  private lastPurge = 0;
  private timer: NodeJS.Timeout | undefined;
  private autoDispatch = false;
  private readonly observers = new Set<(c: NotificationCandidate) => void>();

  constructor(private readonly deps: NotificationServiceDeps) {
    this.clock = deps.clock ?? (() => new Date());
  }

  get emailConfigured(): boolean {
    return this.deps.smtp !== undefined;
  }

  // Preferences

  deliveryFor(personId: string, kind: string, priority: NotificationPriority): Delivery {
    const group = kindInfo(this.deps.store, kind)?.group ?? "agent";
    return resolveDelivery(this.deps.store.rules(personId), kind, priority, group);
  }

  quietHours(personId: string): QuietHours | null {
    return this.deps.store.quietHours(personId);
  }

  /**
   * Sees every notification made for a person, after the access and mute checks and before the person's own rules
   * (director.md section 6). Returns a function that stops observing.
   */
  observe(fn: (candidate: NotificationCandidate) => void): () => void {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }

  // Sending

  /** Returns the notifications created, one per recipient who may receive it. */
  send(input: SendInput): NotificationView[] {
    const info = kindInfo(this.deps.store, input.kind);
    if (!info) throw new Error(`Unknown notification kind ${input.kind}. Declare it first.`);
    const type = info.group;
    const priority = input.priority ?? info.priority;
    const now = this.clock();
    const created: NotificationView[] = [];
    const recipients = new Set(input.to ?? []);
    if (input.roles?.length && input.spaceId) {
      for (const id of this.deps.peopleWithRoles?.(input.spaceId, input.roles) ?? []) recipients.add(id);
    }
    for (const personId of recipients) {
      if (!this.deps.people.active(personId)) continue;
      if (input.spaceId && !NOT_SPACE_BOUND.has(type)) {
        if (!this.deps.canAccessSpace(personId, input.spaceId)) continue;
        if (this.deps.mutedTypes?.(input.spaceId)?.includes(type)) continue;
      }
      for (const observe of this.observers) {
        try {
          observe({
            personId,
            kind: input.kind,
            group: type,
            priority,
            ...(input.spaceId ? { spaceId: input.spaceId } : {}),
            title: input.title,
            ...(input.body ? { body: input.body } : {}),
            ...(input.link ? { link: input.link } : {}),
            source: input.source,
            ...(input.request ? { request: input.request } : {}),
          });
        } catch {
          // An observer never stops a notification.
        }
      }
      const prefs = resolveDelivery(this.deps.store.rules(personId), input.kind, priority, type);
      if (!prefs.enabled) continue;
      const wantsPush = prefs.push && this.deps.push !== undefined;
      const wantsEmail = prefs.email && this.deps.smtp !== undefined;

      const notification = this.deps.store.insert({
        personId,
        type,
        kind: input.kind,
        priority,
        spaceId: input.spaceId ?? null,
        title: input.title,
        body: input.body ?? null,
        link: input.link ?? null,
        source: input.source,
        request: input.request ?? null,
        createdAt: now.toISOString(),
      });
      created.push(notification);

      const quiet = type === "security" ? now : nextAllowedTime(this.deps.store.quietHours(personId), now);
      if (wantsPush) {
        this.deps.store.scheduleDelivery({
          notificationId: notification.id,
          channel: "push",
          dueAt: quiet.toISOString(),
        });
      }
      if (wantsEmail) {
        const wait = type === "needs_you" ? new Date(now.getTime() + NEEDS_YOU_EMAIL_DELAY_MS) : now;
        const base = wait.getTime() > quiet.getTime() ? wait : quiet;
        const due = type === "security" ? now : nextAllowedTime(this.deps.store.quietHours(personId), base);
        this.deps.store.scheduleDelivery({
          notificationId: notification.id,
          channel: "email",
          dueAt: due.toISOString(),
        });
      }
      this.deps.hub.publish("workspace:notifications", {
        type: "notification.created",
        personId,
        notification,
      });
    }
    if (this.autoDispatch && created.length > 0) void this.tick().catch(() => undefined);
    return created;
  }

  // Read state

  markRead(personId: string, ids: string[] | "all", spaceId?: string): number {
    const changed = this.deps.store.markRead(personId, ids, this.clock().toISOString(), spaceId);
    if (changed.length > 0) {
      this.deps.hub.publish("workspace:notifications", { type: "notification.read", personId, ids: changed });
    }
    return changed.length;
  }

  /** The request a notification was about has been answered, so it no longer needs anyone (for everyone it went to). */
  settle(route: string): void {
    const now = this.clock().toISOString();
    const byPerson = new Map<string, string[]>();
    for (const n of this.deps.store.unreadByLink("needs_you", route)) {
      byPerson.set(n.personId, [...(byPerson.get(n.personId) ?? []), n.id]);
    }
    for (const [personId, ids] of byPerson) {
      const changed = this.deps.store.markRead(personId, ids, now);
      if (changed.length > 0) {
        this.deps.hub.publish("workspace:notifications", {
          type: "notification.read",
          personId,
          ids: changed,
        });
      }
    }
  }

  /** Call when a person loses access to a space: their notifications about it go away. */
  removeForSpace(personId: string, spaceId: string): void {
    this.deps.store.deleteForSpace(personId, spaceId);
    this.deps.hub.publish("workspace:notifications", { type: "notification.removed", personId, spaceId });
  }

  // Delivery

  /** Starts sending push and email as they come due, and deleting old notifications. */
  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.autoDispatch = true;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.autoDispatch = false;
  }

  /** Sends what is due. Safe to call at any time; overlapping calls do nothing. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.clock();
      if (now.getTime() - this.lastPurge >= PURGE_EVERY_MS) {
        this.lastPurge = now.getTime();
        this.deps.store.purgeOlderThan(new Date(now.getTime() - RETENTION_MS).toISOString());
      }
      const due = this.deps.store.dueDeliveries(now.toISOString());
      const emailGroups = new Map<string, typeof due>();
      for (const row of due) {
        if (row.channel === "push") await this.sendPush(row.notificationId, now);
        else {
          const key = `${row.personId}|${row.type}`;
          emailGroups.set(key, [...(emailGroups.get(key) ?? []), row]);
        }
      }
      for (const rows of emailGroups.values()) await this.sendEmails(rows, now);
    } finally {
      this.ticking = false;
    }
  }

  private async sendPush(notificationId: string, now: Date): Promise<void> {
    const { store } = this.deps;
    const iso = now.toISOString();
    const n = store.get(notificationId);
    const sender = this.deps.push;
    if (!n || !sender || (this.deps.pushAllowed && !this.deps.pushAllowed())) {
      store.finishDelivery(notificationId, "push", "skipped", iso);
      return;
    }
    // Read in the app already, so a buzz on the phone would only be noise.
    if (n.readAt && n.type !== "security") {
      store.finishDelivery(notificationId, "push", "skipped", iso);
      return;
    }
    const subs = store.subscriptions(n.personId);
    if (subs.length === 0) {
      store.finishDelivery(notificationId, "push", "skipped", iso);
      return;
    }
    // Title and a short body only, and the body only when TurnPanel wrote it: push services see
    // this, so job text, tool output and file names never go in (notifications.md §3).
    const payload = JSON.stringify({
      title: n.title,
      ...(n.source.kind === "system" && n.body ? { body: n.body.slice(0, 120) } : {}),
      url: n.link?.route ?? "/",
      tag: n.id,
      priority: n.priority,
    });
    let delivered = false;
    for (const sub of subs) {
      const result = await sender.send({ endpoint: sub.endpoint, keys: sub.keys }, payload);
      if (result === "ok") {
        delivered = true;
        store.touchSubscription(sub.id, iso);
      } else if (result === "gone") {
        store.removeSubscription(sub.id);
      }
    }
    store.finishDelivery(notificationId, "push", delivered ? "sent" : "failed", iso);
  }

  private async sendEmails(
    rows: { notificationId: string; personId: string; type: NotificationType }[],
    now: Date,
  ): Promise<void> {
    const { store, smtp } = { store: this.deps.store, smtp: this.deps.smtp };
    const iso = now.toISOString();
    const first = rows[0];
    if (!first) return;
    const to = this.deps.people.email(first.personId);
    const notifications = rows
      .map((r) => store.get(r.notificationId))
      .filter((n): n is NotificationView => n !== undefined && (!n.readAt || n.type === "security"));
    for (const r of rows) {
      if (!notifications.some((n) => n.id === r.notificationId))
        store.finishDelivery(r.notificationId, "email", "skipped", iso);
    }
    if (notifications.length === 0) return;
    if (!smtp || !to) {
      for (const n of notifications) store.finishDelivery(n.id, "email", "skipped", iso);
      return;
    }
    // At most one email per type per 15 minutes: hold the batch until the last one is old enough.
    const last = store.lastEmailSent(first.personId, first.type);
    if (last && first.type !== "security") {
      const next = new Date(last).getTime() + EMAIL_BATCH_MS;
      if (next > now.getTime()) {
        for (const n of notifications) store.postponeDelivery(n.id, "email", new Date(next).toISOString());
        return;
      }
    }
    const base = this.deps.baseUrl?.();
    const items = notifications.map((n) => ({
      title: n.title,
      body: n.body,
      ...(n.link && base ? { url: new URL(n.link.route, base).toString() } : {}),
    }));
    try {
      await smtp.send({ to, ...notificationEmail(items) });
      for (const n of notifications) store.finishDelivery(n.id, "email", "sent", iso);
    } catch {
      for (const n of notifications) store.finishDelivery(n.id, "email", "failed", iso);
    }
  }
}
