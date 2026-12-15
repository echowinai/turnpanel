import { ApiError, type Principal, type SpaceRole, notificationTools as t } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import { checkPushEndpoint } from "./push.js";
import { validTimeZone } from "./quiet-hours.js";
import { kindInfo, type NotificationService } from "./service.js";
import type { NotificationStore } from "./store.js";

export interface NotificationToolsDeps {
  service: NotificationService;
  store: NotificationStore;
  /** The workspace's public VAPID key. */
  vapidPublicKey(): string;
  isSpaceMember(personId: string, spaceId: string): boolean;
  canAccessSpace(personId: string, spaceId: string): boolean;
  /** The spaces a person can reach, for listing the custom kinds they may choose about. */
  spacesOf?(personId: string): readonly string[];
  /** Extra push service host names to accept (self-hosted gateways such as UnifiedPush). */
  extraPushHosts?: readonly string[];
  clock?(): Date;
}

const NOTIFY_PER_MINUTE = 10;

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

export function registerNotificationTools(registry: ToolRegistry, deps: NotificationToolsDeps): void {
  const { service, store } = deps;
  const clock = deps.clock ?? (() => new Date());

  const preferencesView = (personId: string) => ({
    rules: store.rules(personId),
    quietHours: service.quietHours(personId),
    popups: store.popups(personId),
    emailUnavailable: service.emailConfigured
      ? null
      : "Email isn't set up for this organization. An admin can add SMTP settings in Settings, Email.",
  });

  const reachable = (me: string, spaceId: string | null) => !spaceId || deps.canAccessSpace(me, spaceId);

  registry.implement(t.notificationsList, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (input.spaceId && !deps.canAccessSpace(me, input.spaceId)) {
      throw new ApiError("not_found", "That space doesn't exist, or you can't reach it.");
    }
    const page = store.list(me, {
      unreadOnly: input.unreadOnly,
      spaceId: input.spaceId,
      priority: input.priority,
      cursor: input.cursor,
      limit: input.limit,
    });
    // Anything about a space the person can no longer reach is left out, even if cleanup hasn't run.
    const items = page.items.filter((n) => reachable(me, n.spaceId));
    return { items, next: page.next, unread: store.unread(me, input.spaceId) };
  });

  registry.implement(t.notificationsCounts, (_input, ctx) => {
    const me = personOf(ctx.principal);
    const out = { unread: 0, urgent: 0, spaces: {} as Record<string, { unread: number; urgent: number }> };
    for (const row of store.unreadCounts(me)) {
      if (!reachable(me, row.spaceId)) continue;
      const urgent = row.priority === "urgent" ? row.n : 0;
      out.unread += row.n;
      out.urgent += urgent;
      if (row.spaceId) {
        const s = out.spaces[row.spaceId] ?? { unread: 0, urgent: 0 };
        s.unread += row.n;
        s.urgent += urgent;
        out.spaces[row.spaceId] = s;
      }
    }
    return out;
  });

  registry.implement(t.notificationsMarkRead, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (!input.all && !input.ids?.length) {
      throw new ApiError("invalid_input", "Say which notifications to mark read, or set all to true.");
    }
    return { updated: service.markRead(me, input.all ? "all" : (input.ids ?? []), input.spaceId) };
  });

  registry.implement(t.notificationsKinds, (_input, ctx) => {
    const me = personOf(ctx.principal);
    const system = t.SYSTEM_NOTIFICATION_KINDS.map((id) => {
      const k = t.NOTIFICATION_KINDS[id];
      return { id, label: k.label, group: k.group, priority: k.priority, spaceId: null, custom: false };
    });
    const mine = new Set(deps.spacesOf?.(me) ?? []);
    const custom = store
      .customKinds()
      .filter((k) => (deps.spacesOf ? mine.has(k.spaceId) : deps.canAccessSpace(me, k.spaceId)))
      .map((k) => ({
        id: k.id,
        label: k.label,
        group: "agent" as const,
        priority: k.priority,
        spaceId: k.spaceId,
        custom: true,
      }));
    return { items: [...system, ...custom] };
  });

  registry.implement(t.notificationsPreferencesGet, (_input, ctx) =>
    preferencesView(personOf(ctx.principal)),
  );

  const securityKind = (kind: string) => kindInfo(store, kind)?.group === "security";
  const knownKind = (kind: string) => kind === t.ANY || kindInfo(store, kind) !== undefined;

  registry.implement(t.notificationsPreferencesSet, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (input.rule) {
      const { kind, priority } = input.rule;
      if (!knownKind(kind)) {
        throw new ApiError(
          "invalid_input",
          `${kind} isn't a notification kind. notifications.kinds lists them, or use * for every kind.`,
        );
      }
      if (securityKind(kind) && (input.rule.email === false || input.rule.enabled === false)) {
        throw new ApiError(
          "invalid_input",
          "Security emails can't be turned off. They tell you about sign-ins and key changes.",
        );
      }
      // Start from what applies now, so setting one channel leaves the others as they were.
      const now =
        priority === t.ANY
          ? (store.rules(me).find((r) => r.kind === kind && r.priority === t.ANY) ?? {
              enabled: true,
              ...t.PRIORITY_DEFAULTS[kind === t.ANY ? "info" : (kindInfo(store, kind)?.priority ?? "info")],
            })
          : service.deliveryFor(me, kind, priority);
      store.setRule(me, {
        kind,
        priority,
        enabled: input.rule.enabled ?? now.enabled,
        push: input.rule.push ?? now.push,
        email: input.rule.email ?? now.email,
      });
    }
    if (input.clear) store.clearRule(me, input.clear.kind, input.clear.priority);
    if (input.quietHours !== undefined) {
      if (input.quietHours && !validTimeZone(input.quietHours.timeZone)) {
        throw new ApiError(
          "invalid_input",
          `${input.quietHours.timeZone} isn't a time zone name. Use one like Europe/Dublin.`,
        );
      }
      store.setQuietHours(me, input.quietHours);
    }
    if (input.popups !== undefined) store.setPopups(me, input.popups);
    return preferencesView(me);
  });

  registry.implement(t.pushPublicKey, () => ({ key: deps.vapidPublicKey() }));

  registry.implement(t.pushList, (_input, ctx) => ({
    items: store.subscriptions(personOf(ctx.principal)).map((s) => ({
      id: s.id,
      deviceLabel: s.deviceLabel,
      createdAt: s.createdAt,
      lastOkAt: s.lastOkAt,
    })),
  }));

  registry.implement(t.pushSubscribe, (input, ctx) => {
    const me = personOf(ctx.principal);
    checkPushEndpoint(input.endpoint, deps.extraPushHosts);
    const sub = store.subscribe({
      personId: me,
      endpoint: input.endpoint,
      keys: input.keys,
      deviceLabel: input.deviceLabel ?? null,
      now: clock().toISOString(),
    });
    ctx.audit({
      action: "push.subscribed",
      outcome: "success",
      target: { type: "push_subscription", id: sub.id, name: sub.deviceLabel ?? undefined },
    });
    return { id: sub.id, deviceLabel: sub.deviceLabel, createdAt: sub.createdAt, lastOkAt: sub.lastOkAt };
  });

  registry.implement(t.pushUnsubscribe, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (!store.unsubscribe(me, input.id)) {
      throw new ApiError("not_found", "That device isn't subscribed, or it isn't yours.");
    }
    ctx.audit({
      action: "push.unsubscribed",
      outcome: "success",
      target: { type: "push_subscription", id: input.id },
    });
    return { ok: true as const };
  });

  // notify.send: at most 10 a minute per job, run or app (notifications.md §4).
  const sent = new Map<string, number[]>();
  registry.implement(t.notify, (input, ctx) => {
    const me = personOf(ctx.principal);
    const spaceId = ctx.spaceId as string;
    const p = ctx.principal;
    const holder = p.jobId ?? p.runId ?? p.appId ?? me;
    const now = clock().getTime();
    const recent = (sent.get(holder) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= NOTIFY_PER_MINUTE) {
      throw new ApiError(
        "rate_limited",
        `notify.send is limited to ${NOTIFY_PER_MINUTE} a minute for each job or run. Combine messages and try again in a minute.`,
      );
    }
    const named = input.to?.map((r) => r.id) ?? [];
    const roles: readonly SpaceRole[] = input.roles ?? [];
    const recipients = named.length === 0 && roles.length === 0 ? [me] : named;
    const outsiders = recipients.filter((id) => id !== me && !deps.isSpaceMember(id, spaceId));
    if (outsiders.length > 0) {
      throw new ApiError(
        "invalid_input",
        "You can only notify members of this space. Remove the others from `to`.",
      );
    }
    sent.set(holder, [...recent, now]);
    const kind = store.declareKind(
      {
        id: t.customKindId(spaceId, input.id),
        spaceId,
        slug: input.id,
        label: input.label ?? input.id,
        priority: input.priority,
      },
      clock().toISOString(),
      input.label !== undefined,
    );
    // A Director job lives in its private home, even when sending in a project space.
    const privateAudience = !roles.length && recipients.every((id) => id === me);
    const route =
      p.caller === "director"
        ? privateAudience
          ? "/director"
          : `/spaces/${spaceId}`
        : p.jobId
          ? `/spaces/${spaceId}/jobs/${p.jobId}`
          : `/spaces/${spaceId}`;
    const created = service.send({
      to: recipients,
      roles,
      kind: kind.id as `custom:${string}`,
      priority: input.priority,
      spaceId,
      title: input.title,
      body: input.body,
      link: { route },
      source: p.jobId
        ? { kind: "job", id: p.jobId }
        : p.appId
          ? { kind: "app", id: p.appId }
          : { kind: "agent", ...(p.runId ? { id: p.runId } : {}) },
    });
    return { sent: created.length, kind: kind.id };
  });
}
