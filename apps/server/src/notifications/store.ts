import { newId, notificationTools } from "@turnpanel/api";
import type { Database } from "../storage/database.js";
import { readJson, writeJson } from "../storage/database.js";

type NotificationType = notificationTools.NotificationType;
type NotificationView = notificationTools.NotificationView;
type NotificationPriority = notificationTools.NotificationPriority;
type NotificationRule = notificationTools.NotificationRule;
type QuietHours = notificationTools.QuietHours;

interface Raw {
  id: string;
  user_id: string;
  type: NotificationType;
  kind: string;
  priority: NotificationPriority;
  space_id: string | null;
  title: string;
  body: string | null;
  link: string | null;
  source: string | null;
  request: string | null;
  created_at: string;
  read_at: string | null;
}

const source = notificationTools.notification.shape.source;
const link = notificationTools.notification.shape.link.unwrap();
const request = notificationTools.notificationRequest;

function toView(r: Raw): NotificationView {
  return {
    id: r.id,
    personId: r.user_id,
    type: r.type,
    kind: r.kind,
    priority: r.priority,
    spaceId: r.space_id,
    title: r.title,
    body: r.body,
    link: r.link ? readJson(link, r.link, "notifications.link") : null,
    source: r.source ? readJson(source, r.source, "notifications.source") : { kind: "system" },
    request: r.request ? readJson(request, r.request, "notifications.request") : null,
    createdAt: r.created_at,
    readAt: r.read_at,
  };
}

export interface CustomKind {
  id: string;
  spaceId: string;
  slug: string;
  label: string;
  priority: NotificationPriority;
}

export interface ListFilter {
  unreadOnly: boolean;
  spaceId?: string | undefined;
  priority?: NotificationPriority | undefined;
  cursor?: string | undefined;
  limit: number;
}

/** Where a person's quiet hours and pop-up choice live: the `*` row of `notification_preferences`. */
const QUIET_ROW = "*";

export interface Subscription {
  id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel: string | null;
  createdAt: string;
  lastOkAt: string | null;
}

interface RawSub {
  id: string;
  user_id: string;
  endpoint: string;
  keys: string;
  device_label: string | null;
  created_at: string;
  last_ok_at: string | null;
}

const subKeys = notificationTools.pushSubscribe.input.shape.keys;

function toSub(r: RawSub): Subscription {
  return {
    id: r.id,
    userId: r.user_id,
    endpoint: r.endpoint,
    keys: readJson(subKeys, r.keys, "push_subscriptions.keys"),
    deviceLabel: r.device_label,
    createdAt: r.created_at,
    lastOkAt: r.last_ok_at,
  };
}

export interface DeliveryRow {
  notificationId: string;
  channel: "push" | "email";
  dueAt: string;
}

/** `notifications`, `notification_preferences`, `push_subscriptions` and `notification_deliveries` in the cluster directory. */
export class NotificationStore {
  constructor(private readonly db: Database) {}

  insert(n: Omit<NotificationView, "id" | "readAt"> & { id?: string }): NotificationView {
    const id = n.id ?? newId("notification");
    this.db.run(
      `insert into notifications (id, user_id, type, kind, priority, space_id, title, body, link, source, request, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        n.personId,
        n.type,
        n.kind,
        n.priority,
        n.spaceId,
        n.title,
        n.body,
        n.link ? writeJson(link, n.link, "notifications.link") : null,
        writeJson(source, n.source, "notifications.source"),
        n.request ? writeJson(request, n.request, "notifications.request") : null,
        n.createdAt,
      ],
    );
    return { ...n, id, readAt: null };
  }

  get(id: string): NotificationView | undefined {
    const r = this.db.get<Raw>("select * from notifications where id = ?", [id]);
    return r ? toView(r) : undefined;
  }

  list(personId: string, opts: ListFilter): { items: NotificationView[]; next: string | null } {
    const where = ["user_id = ?"];
    const params: (string | number)[] = [personId];
    if (opts.unreadOnly) where.push("read_at is null");
    if (opts.spaceId) {
      where.push("space_id = ?");
      params.push(opts.spaceId);
    }
    if (opts.priority) {
      where.push("priority = ?");
      params.push(opts.priority);
    }
    if (opts.cursor) {
      where.push("id < ?");
      params.push(opts.cursor);
    }
    const rows = this.db.all<Raw>(
      `select * from notifications where ${where.join(" and ")} order by id desc limit ?`,
      [...params, opts.limit + 1],
    );
    const page = rows.slice(0, opts.limit).map(toView);
    const last = page[page.length - 1];
    return { items: page, next: rows.length > opts.limit && last ? last.id : null };
  }

  unread(personId: string, spaceId?: string): number {
    return (
      this.db.get<{ n: number }>(
        `select count(*) as n from notifications where user_id = ? and read_at is null${spaceId ? " and space_id = ?" : ""}`,
        spaceId ? [personId, spaceId] : [personId],
      )?.n ?? 0
    );
  }

  /** Unread counts by space (null for notifications about no space) and priority, for the badges. */
  unreadCounts(personId: string): { spaceId: string | null; priority: NotificationPriority; n: number }[] {
    return this.db
      .all<{ space_id: string | null; priority: NotificationPriority; n: number }>(
        `select space_id, priority, count(*) as n from notifications
          where user_id = ? and read_at is null group by space_id, priority`,
        [personId],
      )
      .map((r) => ({ spaceId: r.space_id, priority: r.priority, n: r.n }));
  }

  /** Marks read and returns the ids that changed (already-read ones are left alone). */
  markRead(personId: string, ids: string[] | "all", now: string, spaceId?: string): string[] {
    return this.db.transaction(() => {
      const rows =
        ids === "all"
          ? this.db.all<{ id: string }>(
              `select id from notifications where user_id = ? and read_at is null${spaceId ? " and space_id = ?" : ""}`,
              spaceId ? [personId, spaceId] : [personId],
            )
          : ids.flatMap(
              (id) =>
                this.db.get<{ id: string }>(
                  "select id from notifications where id = ? and user_id = ? and read_at is null",
                  [id, personId],
                ) ?? [],
            );
      for (const r of rows) this.db.run("update notifications set read_at = ? where id = ?", [now, r.id]);
      return rows.map((r) => r.id);
    });
  }

  /** Unread notifications whose link is exactly `route`, for people who may have been asked. */
  unreadByLink(type: NotificationType, route: string): NotificationView[] {
    return this.db
      .all<Raw>("select * from notifications where type = ? and read_at is null and link is not null", [type])
      .map(toView)
      .filter((n) => n.link?.route === route);
  }

  deleteForSpace(personId: string, spaceId: string): number {
    return this.db.run("delete from notifications where user_id = ? and space_id = ?", [personId, spaceId])
      .changes;
  }

  /** Removes notifications older than the cutoff, read or not (notifications.md §6). */
  purgeOlderThan(cutoffIso: string): number {
    return this.db.run("delete from notifications where created_at < ?", [cutoffIso]).changes;
  }

  // Preferences

  rules(personId: string): NotificationRule[] {
    return this.db
      .all<{
        kind: string;
        priority: NotificationRule["priority"];
        enabled: number;
        push: number;
        email: number;
      }>(
        "select kind, priority, enabled, push, email from notification_rules where user_id = ? order by kind, priority",
        [personId],
      )
      .map((r) => ({
        kind: r.kind,
        priority: r.priority,
        enabled: r.enabled === 1,
        push: r.push === 1,
        email: r.email === 1,
      }));
  }

  setRule(personId: string, rule: NotificationRule): void {
    this.db.run(
      `insert into notification_rules (user_id, kind, priority, enabled, push, email) values (?, ?, ?, ?, ?, ?)
       on conflict (user_id, kind, priority) do update
         set enabled = excluded.enabled, push = excluded.push, email = excluded.email`,
      [personId, rule.kind, rule.priority, +rule.enabled, +rule.push, +rule.email],
    );
  }

  clearRule(personId: string, kind: string, priority: NotificationRule["priority"]): boolean {
    return (
      this.db.run("delete from notification_rules where user_id = ? and kind = ? and priority = ?", [
        personId,
        kind,
        priority,
      ]).changes > 0
    );
  }

  // Custom kinds (declared by notify.send)

  /** Records a custom kind the first time it is used, and renames it when a label is given again. */
  declareKind(kind: CustomKind, now: string, relabel: boolean): CustomKind {
    this.db.run(
      `insert into notification_kinds (id, space_id, slug, label, priority, created_at, last_used_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set last_used_at = excluded.last_used_at${relabel ? ", label = excluded.label" : ""}`,
      [kind.id, kind.spaceId, kind.slug, kind.label, kind.priority, now, now],
    );
    return this.customKind(kind.id) ?? kind;
  }

  customKind(id: string): CustomKind | undefined {
    const r = this.db.get<{
      id: string;
      space_id: string;
      slug: string;
      label: string;
      priority: NotificationPriority;
    }>("select id, space_id, slug, label, priority from notification_kinds where id = ?", [id]);
    return r
      ? { id: r.id, spaceId: r.space_id, slug: r.slug, label: r.label, priority: r.priority }
      : undefined;
  }

  customKinds(): CustomKind[] {
    return this.db
      .all<{ id: string; space_id: string; slug: string; label: string; priority: NotificationPriority }>(
        "select id, space_id, slug, label, priority from notification_kinds order by space_id, label",
      )
      .map((r) => ({ id: r.id, spaceId: r.space_id, slug: r.slug, label: r.label, priority: r.priority }));
  }

  quietHours(personId: string): QuietHours | null {
    const r = this.db.get<{ quiet_hours: string | null }>(
      "select quiet_hours from notification_preferences where user_id = ? and type = ?",
      [personId, QUIET_ROW],
    );
    return r?.quiet_hours ? readJson(notificationTools.quietHours, r.quiet_hours, "quiet_hours") : null;
  }

  setQuietHours(personId: string, value: QuietHours | null): void {
    this.db.run(
      `insert into notification_preferences (user_id, type, quiet_hours) values (?, ?, ?)
       on conflict (user_id, type) do update set quiet_hours = excluded.quiet_hours`,
      [personId, QUIET_ROW, value ? writeJson(notificationTools.quietHours, value, "quiet_hours") : null],
    );
  }

  /** Pop-ups in the app when one of the person's jobs needs them; on unless they turned them off. */
  popups(personId: string): boolean {
    const r = this.db.get<{ popups: number | null }>(
      "select popups from notification_preferences where user_id = ? and type = ?",
      [personId, QUIET_ROW],
    );
    return r?.popups !== 0;
  }

  setPopups(personId: string, on: boolean): void {
    this.db.run(
      `insert into notification_preferences (user_id, type, popups) values (?, ?, ?)
       on conflict (user_id, type) do update set popups = excluded.popups`,
      [personId, QUIET_ROW, +on],
    );
  }

  // Push subscriptions

  subscriptions(personId: string): Subscription[] {
    return this.db
      .all<RawSub>("select * from push_subscriptions where user_id = ? order by created_at", [personId])
      .map(toSub);
  }

  /** One browser endpoint belongs to one person; subscribing again from it replaces the old row. */
  subscribe(input: {
    personId: string;
    endpoint: string;
    keys: { p256dh: string; auth: string };
    deviceLabel: string | null;
    now: string;
  }): Subscription {
    this.db.run("delete from push_subscriptions where endpoint = ?", [input.endpoint]);
    const id = newId("pushSubscription");
    this.db.run(
      "insert into push_subscriptions (id, user_id, endpoint, keys, device_label, created_at) values (?, ?, ?, ?, ?, ?)",
      [id, input.personId, input.endpoint, JSON.stringify(input.keys), input.deviceLabel, input.now],
    );
    const row = this.db.get<RawSub>("select * from push_subscriptions where id = ?", [id]);
    if (!row) throw new Error("The push subscription was not saved.");
    return toSub(row);
  }

  unsubscribe(personId: string, id: string): boolean {
    return (
      this.db.run("delete from push_subscriptions where id = ? and user_id = ?", [id, personId]).changes > 0
    );
  }

  removeSubscription(id: string): void {
    this.db.run("delete from push_subscriptions where id = ?", [id]);
  }

  touchSubscription(id: string, now: string): void {
    this.db.run("update push_subscriptions set last_ok_at = ? where id = ?", [now, id]);
  }

  // Deliveries

  scheduleDelivery(row: DeliveryRow): void {
    this.db.run("insert into notification_deliveries (notification_id, channel, due_at) values (?, ?, ?)", [
      row.notificationId,
      row.channel,
      row.dueAt,
    ]);
  }

  dueDeliveries(now: string): (DeliveryRow & { personId: string; type: NotificationType })[] {
    return this.db
      .all<{
        notification_id: string;
        channel: "push" | "email";
        due_at: string;
        user_id: string;
        type: NotificationType;
      }>(
        `select d.notification_id, d.channel, d.due_at, n.user_id, n.type
           from notification_deliveries d join notifications n on n.id = d.notification_id
          where d.state = 'pending' and d.due_at <= ? order by d.due_at, d.notification_id`,
        [now],
      )
      .map((r) => ({
        notificationId: r.notification_id,
        channel: r.channel,
        dueAt: r.due_at,
        personId: r.user_id,
        type: r.type,
      }));
  }

  finishDelivery(
    notificationId: string,
    channel: "push" | "email",
    state: "sent" | "skipped" | "failed",
    now: string,
  ): void {
    this.db.run(
      "update notification_deliveries set state = ?, sent_at = ? where notification_id = ? and channel = ?",
      [state, state === "sent" ? now : null, notificationId, channel],
    );
  }

  postponeDelivery(notificationId: string, channel: "push" | "email", dueAt: string): void {
    this.db.run("update notification_deliveries set due_at = ? where notification_id = ? and channel = ?", [
      dueAt,
      notificationId,
      channel,
    ]);
  }

  /** The newest email sent to the person for this type, for the one-per-15-minutes rule. */
  lastEmailSent(personId: string, type: NotificationType): string | undefined {
    return this.db.get<{ sent_at: string }>(
      `select d.sent_at from notification_deliveries d join notifications n on n.id = d.notification_id
        where n.user_id = ? and n.type = ? and d.channel = 'email' and d.state = 'sent'
        order by d.sent_at desc limit 1`,
      [personId, type],
    )?.sent_at;
  }
}
