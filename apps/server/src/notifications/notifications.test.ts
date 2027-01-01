import { randomBytes } from "node:crypto";
import type { JobEvent } from "@turnpanel/api";
import { notificationTools as t } from "@turnpanel/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { loadOrCreateWorkspaceDataKey } from "../secrets/workspace-key.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { attachNotificationHooks } from "./hooks.js";
import { checkPushEndpoint, loadOrCreateVapid, type PushResult, type PushSender } from "./push.js";
import { nextAllowedTime } from "./quiet-hours.js";
import { NotificationService, resolveDelivery } from "./service.js";
import type { Smtp, SmtpMessage } from "./smtp.js";
import { NotificationStore } from "./store.js";
import { registerNotificationTools } from "./tools.js";

const ALPHA = "spc_alpha";
const BETA = "spc_beta";
const START = Date.UTC(2026, 2, 1, 12, 0, 0);
const people = {
  usr_sam: { name: "Sam Rivera", email: "sam@example.org", role: "admin" as const },
  usr_priya: { name: "Priya Shah", email: "priya@example.org", role: "member" as const },
  usr_lee: { name: "Lee Chen", email: "lee@example.org", role: "member" as const },
  usr_gone: { name: "Gone Person", email: "gone@example.org", role: "member" as const },
};
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/example-device-1";
const KEYS = { p256dh: "BExampleKeyExampleKeyExampleKey", auth: "exampleAuth" };

class FakePush implements PushSender {
  sent: { endpoint: string; payload: string }[] = [];
  result: PushResult = "ok";
  async send(target: { endpoint: string }, payload: string) {
    this.sent.push({ endpoint: target.endpoint, payload });
    return this.result;
  }
}
class FakeSmtp implements Smtp {
  sent: SmtpMessage[] = [];
  async send(m: SmtpMessage) {
    this.sent.push(m);
  }
}

let db: Database;
let store: NotificationStore;
let hub: Hub;
let push: FakePush;
let smtp: FakeSmtp;
let now: number;
let service: NotificationService;
let removed: Set<string>;
let noAccess: Set<string>;

function build(opts: { withSmtp?: boolean } = {}) {
  service = new NotificationService({
    store,
    hub,
    people: {
      active: (id) => id in people && !removed.has(id),
      email: (id) => people[id as keyof typeof people]?.email,
    },
    canAccessSpace: (p) => !noAccess.has(p),
    peopleWithRoles: (_space, roles) =>
      Object.keys(people).filter((id) => roles.includes(id === "usr_sam" ? "admin" : "member")),
    push,
    ...(opts.withSmtp === false ? {} : { smtp }),
    clock: () => new Date(now),
    baseUrl: () => "https://turnpanel.example.org",
  });
}

beforeEach(() => {
  db = Database.openMemory("cluster");
  for (const [id, p] of Object.entries(people)) {
    db.run(
      `insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 1, '2026-01-01', '2026-01-01')`,
      [id, p.name, p.email],
    );
  }
  db.run(
    "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values ('node_a', 'Studio', 'pk', 'fp', 'darwin', 'arm64', '2026-03-01')",
  );
  db.run(
    "insert into spaces (id, name, kind, home_node_id, created_at) values (?, 'Quarterly planning', 'regular', 'node_a', '2026-03-01')",
    [ALPHA],
  );
  db.run(
    "insert into spaces (id, name, kind, home_node_id, created_at) values (?, 'Garden club', 'regular', 'node_a', '2026-03-01')",
    [BETA],
  );
  store = new NotificationStore(db);
  hub = new Hub();
  push = new FakePush();
  smtp = new FakeSmtp();
  now = START;
  removed = new Set(["usr_gone"]);
  noAccess = new Set();
  build();
});

const subscribe = (personId: string) =>
  store.subscribe({
    personId,
    endpoint: `${ENDPOINT}-${personId}`,
    keys: KEYS,
    deviceLabel: "Laptop",
    now: new Date(now).toISOString(),
  });

const basic = (to: string[], extra: Partial<Parameters<NotificationService["send"]>[0]> = {}) =>
  service.send({
    to,
    kind: "job.failed",
    spaceId: ALPHA,
    title: "A job failed",
    source: { kind: "job", id: "job_1" },
    ...extra,
  });

describe("who receives a notification", () => {
  it("skips removed people, people without access and spaces muted by an admin", () => {
    noAccess.add("usr_lee");
    expect(basic(["usr_priya", "usr_lee", "usr_gone", "usr_priya"])).toHaveLength(1);
    const muted = new NotificationService({
      store,
      hub,
      people: { active: () => true, email: () => undefined },
      canAccessSpace: () => true,
      mutedTypes: () => ["job_finished"],
      clock: () => new Date(now),
    });
    expect(
      muted.send({
        to: ["usr_priya"],
        kind: "job.failed",
        spaceId: ALPHA,
        title: "x",
        source: { kind: "job" },
      }),
    ).toHaveLength(0);
  });

  it("tells people they lost a space even though they can't reach it", () => {
    noAccess.add("usr_lee");
    const out = service.send({
      to: ["usr_lee"],
      kind: "job.taken_over",
      spaceId: ALPHA,
      title: "You were removed from Quarterly planning",
      source: { kind: "system" },
    });
    expect(out).toHaveLength(1);
  });

  it("removes a person's notifications about a space when they lose it", () => {
    basic(["usr_lee"]);
    service.removeForSpace("usr_lee", ALPHA);
    expect(store.list("usr_lee", { unreadOnly: false, limit: 10 }).items).toHaveLength(0);
  });
});

describe("in-app channel", () => {
  it("stores the notification and publishes it to the notifications topic with the person's id", () => {
    const seen: unknown[] = [];
    hub.subscribe("workspace:notifications", (e) => seen.push(e));
    const [n] = basic(["usr_priya"]);
    expect(seen).toEqual([{ type: "notification.created", personId: "usr_priya", notification: n }]);
    expect(service.markRead("usr_priya", "all")).toBe(1);
    expect(seen[1]).toMatchObject({ type: "notification.read", personId: "usr_priya", ids: [n?.id] });
    expect(store.unread("usr_priya")).toBe(0);
  });

  it("deletes notifications older than 90 days", async () => {
    basic(["usr_priya"]);
    now += 91 * 24 * 3600_000;
    await service.tick();
    expect(store.list("usr_priya", { unreadOnly: false, limit: 10 }).items).toHaveLength(0);
  });
});

describe("push", () => {
  it("sends the title only, never the body of a job notification", async () => {
    subscribe("usr_priya");
    basic(["usr_priya"], {
      body: "Quarterly numbers for Acme",
      link: { route: "/spaces/spc_alpha/jobs/job_1" },
    });
    await service.tick();
    expect(push.sent).toHaveLength(1);
    const payload = JSON.parse(push.sent[0]?.payload ?? "{}");
    expect(payload).toMatchObject({ title: "A job failed", url: "/spaces/spc_alpha/jobs/job_1" });
    expect(JSON.stringify(payload)).not.toContain("Acme");
  });

  it("deletes a subscription the push service reports gone", async () => {
    subscribe("usr_priya");
    push.result = "gone";
    basic(["usr_priya"]);
    await service.tick();
    expect(store.subscriptions("usr_priya")).toHaveLength(0);
  });

  it("is skipped when outside calls are off", async () => {
    subscribe("usr_priya");
    service = new NotificationService({
      store,
      hub,
      people: { active: () => true, email: () => undefined },
      canAccessSpace: () => true,
      push,
      pushAllowed: () => false,
      clock: () => new Date(now),
    });
    basic(["usr_priya"]);
    await service.tick();
    expect(push.sent).toHaveLength(0);
  });

  it("waits out quiet hours but not for security", async () => {
    subscribe("usr_priya");
    // 12:00 UTC is 22:00 in Brisbane (UTC+10), inside 21:00 to 07:00.
    store.setQuietHours("usr_priya", { start: "21:00", end: "07:00", timeZone: "Australia/Brisbane" });
    basic(["usr_priya"]);
    service.send({
      to: ["usr_priya"],
      kind: "security.account",
      title: "New sign-in",
      source: { kind: "system" },
    });
    await service.tick();
    expect(push.sent).toHaveLength(1); // security goes now; the job one is held
    now += 8 * 3600_000; // 20:00 UTC is 06:00 Brisbane, still quiet
    await service.tick();
    expect(push.sent).toHaveLength(1);
    now += 1.5 * 3600_000;
    await service.tick();
    expect(push.sent).toHaveLength(2);
  });

  it("quiet hours: next allowed time, across midnight and in another zone", () => {
    const quiet = { start: "22:00", end: "07:30", timeZone: "UTC" };
    expect(nextAllowedTime(quiet, new Date(Date.UTC(2026, 2, 1, 12, 0))).getTime()).toBe(
      Date.UTC(2026, 2, 1, 12, 0),
    );
    expect(nextAllowedTime(quiet, new Date(Date.UTC(2026, 2, 1, 23, 10, 30))).toISOString()).toBe(
      "2026-03-02T07:30:00.000Z",
    );
    expect(nextAllowedTime(quiet, new Date(Date.UTC(2026, 2, 2, 3, 0))).toISOString()).toBe(
      "2026-03-02T07:30:00.000Z",
    );
  });
});

describe("email", () => {
  it("is off without SMTP", async () => {
    build({ withSmtp: false });
    service.send({
      to: ["usr_priya"],
      kind: "automation.failed",
      priority: "urgent",
      title: "Weekly report failed",
      source: { kind: "automation" },
    });
    await service.tick();
    expect(smtp.sent).toHaveLength(0);
    expect(service.emailConfigured).toBe(false);
  });

  it("waits 30 minutes for a needs-you notification and skips it if answered meanwhile", async () => {
    const [a] = service.send({
      to: ["usr_priya"],
      kind: "job.needs_approval",
      spaceId: ALPHA,
      title: "A job needs your approval",
      source: { kind: "job", id: "job_1" },
    });
    const [b] = service.send({
      to: ["usr_lee"],
      kind: "job.needs_approval",
      spaceId: ALPHA,
      title: "A job needs your approval",
      source: { kind: "job", id: "job_1" },
    });
    await service.tick();
    expect(smtp.sent).toHaveLength(0);
    service.markRead("usr_priya", [a?.id ?? ""]);
    now += 31 * 60_000;
    await service.tick();
    expect(smtp.sent.map((m) => m.to)).toEqual(["lee@example.org"]);
    expect(b).toBeDefined();
  });

  it("sends at most one email per group per 15 minutes, batching the rest", async () => {
    const fail = (title: string) =>
      service.send({
        to: ["usr_priya"],
        kind: "automation.failed",
        priority: "urgent",
        title,
        source: { kind: "automation" },
      });
    fail("Weekly report failed");
    await service.tick();
    expect(smtp.sent).toHaveLength(1);
    now += 60_000;
    fail("Backup failed");
    fail("Digest failed");
    await service.tick();
    expect(smtp.sent).toHaveLength(1);
    now += 15 * 60_000;
    await service.tick();
    expect(smtp.sent).toHaveLength(2);
    expect(smtp.sent[1]?.subject).toBe("2 new notifications from TurnPanel");
    expect(smtp.sent[1]?.text).toContain("Backup failed");
  });

  it("always emails security notifications, even if the person turned email off", async () => {
    store.setRule("usr_priya", { kind: "*", priority: "*", enabled: false, push: false, email: false });
    service.send({
      to: ["usr_priya"],
      kind: "security.account",
      title: "A new sign-in to your account",
      source: { kind: "system" },
    });
    await service.tick();
    expect(smtp.sent).toHaveLength(1);
  });
});

describe("VAPID keys", () => {
  it("are generated once and kept as an organization secret", () => {
    const cluster = Database.openMemory("cluster");
    cluster.run(
      "insert into nodes (id, name, public_key, cert_fingerprint, platform, arch, joined_at) values ('node_a', 'Studio', 'pk', 'fp', 'darwin', 'arm64', '2026-03-01')",
    );
    const secrets = new WorkspaceSecrets(
      cluster,
      loadOrCreateWorkspaceDataKey(cluster, "node_a", randomBytes(32)),
    );
    const first = loadOrCreateVapid(secrets);
    expect(first.publicKey.length).toBeGreaterThan(40);
    expect(loadOrCreateVapid(secrets)).toEqual(first);
    expect(secrets.get("push.vapid")?.binding).toEqual({ mode: "broker" });
  });

  it("only lets browsers' own push services be subscribed", () => {
    expect(() => checkPushEndpoint(ENDPOINT)).not.toThrow();
    expect(() => checkPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).not.toThrow();
    expect(() => checkPushEndpoint("https://internal.example.org/hook")).toThrow(/push service/);
    expect(() => checkPushEndpoint("http://fcm.googleapis.com/x")).toThrow();
  });
});

describe("tools", () => {
  let registry: ToolRegistry;
  let audit: MemoryAudit;
  beforeEach(() => {
    const facts = new FakeFacts()
      .person("usr_priya", "member")
      .person("usr_lee", "member")
      .person("usr_sam", "admin")
      .space(ALPHA)
      .member("usr_priya", ALPHA, "member")
      .member("usr_lee", ALPHA, "member");
    audit = new MemoryAudit();
    registry = new ToolRegistry(
      new Broker(facts),
      audit,
      Object.values(t).filter((v) => typeof v === "object" && v !== null && "exposure" in v) as never,
    );
    registerNotificationTools(registry, {
      service,
      store,
      vapidPublicKey: () => "public-key-example",
      isSpaceMember: (p, s) => facts.membershipRole(p, s) !== undefined,
      canAccessSpace: () => true,
      clock: () => new Date(now),
    });
  });
  const call = (principal: ReturnType<typeof session>, tool: string, input: unknown, space?: string) =>
    registry.call({ principal, tool, input, ...(space ? { space } : {}) });

  it("lists and marks read only the caller's own notifications", async () => {
    basic(["usr_priya", "usr_lee"]);
    const mine = (await call(session("usr_priya"), "notifications.list", {})) as {
      items: { id: string }[];
      unread: number;
    };
    expect(mine.items).toHaveLength(1);
    expect(mine.unread).toBe(1);
    const theirs = (await call(session("usr_lee"), "notifications.list", {})) as { items: { id: string }[] };
    const result = (await call(session("usr_priya"), "notifications.markRead", {
      ids: [theirs.items[0]?.id],
    })) as { updated: number };
    expect(result.updated).toBe(0);
    expect(
      ((await call(session("usr_priya"), "notifications.markRead", { all: true })) as { updated: number })
        .updated,
    ).toBe(1);
  });

  it("sets and clears rules, refuses to turn off security email, and reports why email is unavailable", async () => {
    const out = (await call(session("usr_priya"), "notifications.preferences.set", {
      rule: { kind: "automation.failed", priority: "urgent", push: true, email: true },
    })) as { rules: unknown[]; emailUnavailable: string | null };
    expect(out.rules).toEqual([
      { kind: "automation.failed", priority: "urgent", enabled: true, push: true, email: true },
    ]);
    expect(out.emailUnavailable).toBeNull();
    // Setting one channel keeps what applies now for the others: important pushes but doesn't email.
    await call(session("usr_priya"), "notifications.preferences.set", {
      rule: { kind: "job.failed", enabled: false },
    });
    expect(store.rules("usr_priya")).toContainEqual({
      kind: "job.failed",
      priority: "*",
      enabled: false,
      push: true,
      email: false,
    });
    await call(session("usr_priya"), "notifications.preferences.set", {
      clear: { kind: "job.failed" },
    });
    expect(store.rules("usr_priya")).toHaveLength(1);
    await expect(
      call(session("usr_priya"), "notifications.preferences.set", {
        rule: { kind: "security.account", email: false },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      call(session("usr_priya"), "notifications.preferences.set", { rule: { kind: "no.such.kind" } }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await call(session("usr_priya"), "notifications.preferences.set", {
      quietHours: { start: "21:00", end: "07:00", timeZone: "Europe/Dublin" },
    });
    expect(store.quietHours("usr_priya")?.timeZone).toBe("Europe/Dublin");
    await expect(
      call(session("usr_priya"), "notifications.preferences.set", {
        quietHours: { start: "21:00", end: "07:00", timeZone: "Nowhere/Land" },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("lets an agent change the preferences of the person it works for, and only theirs", async () => {
    const job = jobToken("usr_priya", ALPHA, "job_7");
    await call(job, "notifications.preferences.set", {
      rule: { kind: "automation.failed", priority: "urgent", push: true, email: true },
    });
    expect(store.rules("usr_priya")).toHaveLength(1);
    expect(store.rules("usr_lee")).toHaveLength(0);
    expect(audit.actions()).toContain("tool.called");
    const kinds = (await call(job, "notifications.kinds", {})) as { items: { id: string }[] };
    expect(kinds.items.map((k) => k.id)).toContain("automation.failed");
    expect(kinds.items.map((k) => k.id)).not.toContain("job.finished");
    await expect(
      call(job, "notifications.preferences.set", { rule: { kind: "job.finished", enabled: true } }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("filters the inbox by space and priority and counts unread for the badges", async () => {
    basic(["usr_priya"]);
    service.send({
      to: ["usr_priya"],
      kind: "automation.finished",
      spaceId: BETA,
      title: "Done",
      source: { kind: "automation" },
    });
    service.send({
      to: ["usr_priya"],
      kind: "job.needs_approval",
      spaceId: BETA,
      title: "Approve",
      source: { kind: "job" },
    });
    service.send({ to: ["usr_priya"], kind: "system.update", title: "Update", source: { kind: "system" } });
    const inSpace = (await call(session("usr_priya"), "notifications.list", { spaceId: BETA })) as {
      items: { spaceId: string }[];
      unread: number;
    };
    expect(inSpace.items).toHaveLength(2);
    expect(inSpace.unread).toBe(2);
    const urgent = (await call(session("usr_priya"), "notifications.list", { priority: "urgent" })) as {
      items: { title: string }[];
    };
    expect(urgent.items.map((n) => n.title)).toEqual(["Approve"]);
    expect(await call(session("usr_priya"), "notifications.counts", {})).toEqual({
      unread: 4,
      urgent: 1,
      spaces: { [ALPHA]: { unread: 1, urgent: 0 }, [BETA]: { unread: 2, urgent: 1 } },
    });
    await call(session("usr_priya"), "notifications.markRead", { all: true, spaceId: BETA });
    expect(store.unread("usr_priya")).toBe(2);
  });

  it("keeps pop-ups on by default and beside quiet hours when turned off", async () => {
    const before = (await call(session("usr_priya"), "notifications.preferences.get", {})) as {
      popups: boolean;
    };
    expect(before.popups).toBe(true);
    await call(session("usr_priya"), "notifications.preferences.set", {
      quietHours: { start: "21:00", end: "07:00", timeZone: "Europe/Dublin" },
    });
    const off = (await call(session("usr_priya"), "notifications.preferences.set", { popups: false })) as {
      popups: boolean;
      quietHours: { start: string } | null;
    };
    expect(off.popups).toBe(false);
    expect(off.quietHours?.start).toBe("21:00");
    expect(store.popups("usr_lee")).toBe(true);
  });

  it("subscribes, lists and unsubscribes devices, auditing each change", async () => {
    const s = (await call(session("usr_priya"), "push.subscribe", {
      endpoint: ENDPOINT,
      keys: KEYS,
      deviceLabel: "Laptop",
    })) as { id: string };
    expect(((await call(session("usr_priya"), "push.list", {})) as { items: unknown[] }).items).toHaveLength(
      1,
    );
    await expect(call(session("usr_lee"), "push.unsubscribe", { id: s.id })).rejects.toMatchObject({
      code: "not_found",
    });
    await call(session("usr_priya"), "push.unsubscribe", { id: s.id });
    expect(audit.actions()).toEqual(expect.arrayContaining(["push.subscribed", "push.unsubscribed"]));
    await expect(
      call(session("usr_priya"), "push.subscribe", {
        endpoint: "https://internal.example.org/x",
        keys: KEYS,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("notify.send goes to the job's person by default, to space members on request, and is rate limited", async () => {
    const job = jobToken("usr_priya", ALPHA, "job_7");
    expect(await call(job, "notify.send", { id: "backup.finished", title: "Backup finished" })).toEqual({
      sent: 1,
      kind: `custom:${ALPHA}:backup.finished`,
    });
    expect(store.list("usr_priya", { unreadOnly: false, limit: 10 }).items[0]).toMatchObject({
      type: "agent",
      kind: `custom:${ALPHA}:backup.finished`,
      priority: "info",
      source: { kind: "job", id: "job_7" },
    });
    expect(
      await call(job, "notify.send", { id: "look", title: "Look", to: [{ type: "person", id: "usr_lee" }] }),
    ).toMatchObject({ sent: 1 });
    await expect(
      call(job, "notify.send", { id: "look", title: "Look", to: [{ type: "person", id: "usr_sam" }] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(call(job, "notify.send", { title: "No kind" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    for (let i = 0; i < 8; i++) await call(job, "notify.send", { id: "step", title: `Step ${i}` });
    await expect(call(job, "notify.send", { id: "step", title: "One too many" })).rejects.toMatchObject({
      code: "rate_limited",
    });
    now += 61_000;
    await call(job, "notify.send", { id: "step", title: "After a minute" });
  });

  it("notify.send reaches space roles, declares its kind so people can turn it off", async () => {
    const job = jobToken("usr_priya", ALPHA, "job_8");
    const out = (await call(job, "notify.send", {
      id: "deploy.finished",
      label: "Deploy finished",
      title: "Deployed",
      priority: "important",
      roles: ["member"],
    })) as { sent: number };
    expect(out.sent).toBe(2);
    expect(store.list("usr_lee", { unreadOnly: false, limit: 10 }).items[0]).toMatchObject({
      priority: "important",
    });
    const kinds = (await call(session("usr_lee"), "notifications.kinds", {})) as {
      items: { id: string; label: string; custom: boolean; spaceId: string | null }[];
    };
    expect(kinds.items).toContainEqual(
      expect.objectContaining({
        id: `custom:${ALPHA}:deploy.finished`,
        label: "Deploy finished",
        custom: true,
        spaceId: ALPHA,
      }),
    );
    await call(session("usr_lee"), "notifications.preferences.set", {
      rule: { kind: `custom:${ALPHA}:deploy.finished`, enabled: false },
    });
    const again = (await call(job, "notify.send", {
      id: "deploy.finished",
      title: "Deployed again",
      roles: ["member"],
    })) as { sent: number };
    expect(again.sent).toBe(1);
  });
});

describe("delivery rules", () => {
  it("defaults to the inbox for info, push for important, push and email for urgent", () => {
    expect(resolveDelivery([], "automation.finished", "info", "job_finished")).toEqual({
      enabled: true,
      push: false,
      email: false,
    });
    expect(resolveDelivery([], "job.failed", "important", "job_finished")).toEqual({
      enabled: true,
      push: true,
      email: false,
    });
    expect(resolveDelivery([], "job.needs_approval", "urgent", "needs_you")).toEqual({
      enabled: true,
      push: true,
      email: true,
    });
  });

  it("uses the most specific rule: kind and priority, then kind, then priority, then every kind", () => {
    const rule = (kind: string, priority: "*" | "info" | "important" | "urgent", push: boolean) => ({
      kind,
      priority,
      enabled: true,
      push,
      email: false,
    });
    const rules = [
      rule("*", "*", false),
      rule("*", "urgent", true),
      rule("automation.failed", "*", false),
      { kind: "automation.failed", priority: "urgent" as const, enabled: true, push: true, email: true },
    ];
    expect(resolveDelivery(rules, "automation.failed", "urgent", "automation_failed")).toMatchObject({
      push: true,
      email: true,
    });
    expect(resolveDelivery(rules, "automation.failed", "important", "automation_failed").push).toBe(false);
    expect(resolveDelivery(rules, "job.failed", "urgent", "job_finished").push).toBe(true);
    expect(resolveDelivery(rules, "job.failed", "info", "job_finished").push).toBe(false);
  });

  it("emails an urgent automation failure when the person asked for it, and creates nothing when turned off", async () => {
    store.setRule("usr_priya", {
      kind: "automation.failed",
      priority: "urgent",
      enabled: true,
      push: true,
      email: true,
    });
    store.setRule("usr_priya", {
      kind: "automation.failed",
      priority: "*",
      enabled: false,
      push: false,
      email: false,
    });
    const fail = (priority: "important" | "urgent") =>
      service.send({
        to: ["usr_priya"],
        kind: "automation.failed",
        priority,
        title: "x",
        source: { kind: "automation" },
      });
    expect(fail("important")).toHaveLength(0);
    expect(fail("urgent")).toHaveLength(1);
    await service.tick();
    expect(smtp.sent).toHaveLength(1);
  });

  it("refuses a kind nobody declared", () => {
    expect(() =>
      service.send({
        to: ["usr_priya"],
        kind: "custom:spc_alpha:never",
        title: "x",
        source: { kind: "agent" },
      }),
    ).toThrow(/Unknown notification kind/);
  });
});

describe("job event hooks", () => {
  /** Approvals the job service is answering itself in job_auto's mode, and how each one settles. */
  const autoAllows = new Map<string, Promise<boolean>>();
  const job = (id: string) =>
    id === "job_1"
      ? { ownerId: "usr_priya", title: "Weekly report" }
      : id === "job_auto"
        ? { ownerId: "usr_priya", title: "Always allowed", autoAllowing: (a: string) => autoAllows.get(a) }
        : id === "job_sub"
          ? { ownerId: "usr_priya", title: "Find the release notes", subagent: true }
          : id === "job_space"
            ? { ownerId: "space", title: "Nightly sync" }
            : undefined;
  const event = (kind: JobEvent["kind"], data: unknown, jobId = "job_1"): JobEvent =>
    ({ id: "evt_1", jobId, spaceId: ALPHA, seq: 1, at: "x", kind, data }) as unknown as JobEvent;
  const approval = { approvalId: "apr_1", title: "Run a command", detail: "ls", options: [] };

  beforeEach(() => {
    autoAllows.clear();
    attachNotificationHooks({
      hub,
      service,
      job: (_s, id) => job(id),
      spaceAdmins: () => ["usr_sam"],
      clock: () => new Date(now),
    });
  });
  const inbox = (p: string) => store.list(p, { unreadOnly: false, limit: 10 }).items;

  it("asks only the owner of a person's job, not the space admins, and settles when answered", () => {
    const allow = { id: "allow", label: "Allow once", kind: "allow_once" as const };
    hub.publish(
      "job:job_1",
      event("approval.requested", { ...approval, command: "ls -la", options: [allow] }),
    );
    expect(inbox("usr_priya")[0]).toMatchObject({
      type: "needs_you",
      kind: "job.needs_approval",
      priority: "urgent",
      title: "A job needs your approval",
      link: { route: "/spaces/spc_alpha/jobs/job_1?request=apr_1" },
      // The inbox answers it there, and shows what it approves.
      request: { kind: "approval", jobId: "job_1", requestId: "apr_1", summary: "ls -la", options: [allow] },
    });
    expect(inbox("usr_sam")).toHaveLength(0);
    expect(inbox("usr_lee")).toHaveLength(0);
    hub.publish(
      "job:job_1",
      event("approval.resolved", {
        approvalId: "apr_1",
        optionId: "o",
        by: { type: "person", id: "usr_priya" },
      }),
    );
    expect(store.unread("usr_priya")).toBe(0);
  });

  it("says nothing of an approval the job's mode allows by itself", async () => {
    autoAllows.set("apr_1", Promise.resolve(true));
    hub.publish("job:job_auto", event("approval.requested", approval, "job_auto"));
    await new Promise((r) => setTimeout(r, 0));
    expect(inbox("usr_priya")).toHaveLength(0);
  });

  it("asks after all when the job's mode couldn't allow an approval", async () => {
    autoAllows.set("apr_1", Promise.resolve(false));
    hub.publish("job:job_auto", event("approval.requested", approval, "job_auto"));
    expect(inbox("usr_priya")).toHaveLength(0);
    await vi.waitFor(() => expect(inbox("usr_priya")).toHaveLength(1));
    expect(inbox("usr_priya")[0]).toMatchObject({
      title: "A job needs your approval",
      link: { route: "/spaces/spc_alpha/jobs/job_auto?request=apr_1" },
    });
  });

  it("asks the space admins about a job that runs as the space", () => {
    hub.publish("job:job_space", event("question.asked", { questionId: "q_1", questions: [] }, "job_space"));
    expect(inbox("usr_sam")[0]).toMatchObject({
      type: "needs_you",
      title: "A job has a question for you",
      link: { route: "/spaces/spc_alpha/jobs/job_space?request=q_1" },
    });
    expect(inbox("usr_priya")).toHaveLength(0);
  });

  it("sends an approval about one person's own secrets only to that person", () => {
    hub.publish(
      "job:job_1",
      event("approval.requested", { ...approval, forPerson: { type: "person", id: "usr_priya" } }),
    );
    expect(inbox("usr_priya")).toHaveLength(1);
    expect(inbox("usr_sam")).toHaveLength(0);
  });

  it.each([
    [401, "rejected access"],
    [403, "rejected access"],
    [429, "rate limiting"],
    [500, "temporarily unavailable"],
    [400, "provider address"],
  ] as const)("stores only safe provider guidance for %i", (status, guidance) => {
    hub.publish(
      "job:job_1",
      event("turn.ended", {
        outcome: "failed",
        error: {
          code: "provider_error",
          message: `${status}: {"detail":"private-example"}`,
          retryable: true,
        },
      }),
    );
    const [note] = inbox("usr_priya");
    expect(note?.body).toContain(guidance);
    expect(JSON.stringify(note)).not.toContain("private-example");
  });

  it("notifies the owner of a failure once", () => {
    hub.publish(
      "job:job_1",
      event("turn.ended", {
        outcome: "failed",
        error: { code: "x", message: "Model unreachable", retryable: true },
      }),
    );
    hub.publish("space:spc_alpha:jobs", {
      type: "job.updated",
      job: { id: "job_1", title: "t", status: "failed", harness: "pi", archivedAt: null },
    });
    expect(inbox("usr_priya")).toHaveLength(1);
    expect(inbox("usr_priya")[0]).toMatchObject({ type: "job_finished", title: "A job failed" });
  });

  it("sends no inbox event, push or email when a job succeeds, even with all channels enabled", async () => {
    subscribe("usr_priya");
    store.setRule("usr_priya", { kind: "*", priority: "*", enabled: true, push: true, email: true });
    const streamed: unknown[] = [];
    hub.subscribe("workspace:notifications", (notification) => streamed.push(notification));

    const unwatch = hub.subscribe("job:job_1", () => undefined);
    hub.publish("job:job_1", event("turn.ended", { outcome: "done" }));
    unwatch();
    hub.publish("job:job_1", event("turn.ended", { outcome: "done" }));
    await service.tick();

    expect(inbox("usr_priya")).toEqual([]);
    expect(streamed).toEqual([]);
    expect(push.sent).toEqual([]);
    expect(smtp.sent).toEqual([]);
  });

  it("notifies once for a usage-limited tree, without failure alerts", () => {
    for (let i = 0; i < 9; i++)
      hub.publish(
        "job:job_sub",
        event(
          "turn.ended",
          {
            outcome: "failed",
            error: {
              code: "rate_limited",
              message: "Session limit",
              retryable: true,
              resetsAt: "2026-11-04T21:00:00.000Z",
            },
          },
          "job_sub",
        ),
      );
    hub.publish(
      "job:job_1",
      event("turn.ended", {
        outcome: "failed",
        error: { code: "rate_limited", message: "Session limit", retryable: true },
      }),
    );
    expect(inbox("usr_priya")).toHaveLength(0);
    hub.publish(
      "job:job_1",
      event("notice", {
        level: "warning",
        code: "usage_paused",
        text: "9 sub-agents paused: usage limit, resumes 21:00.",
      }),
    );
    expect(inbox("usr_priya")).toHaveLength(1);
    expect(inbox("usr_priya")[0]).toMatchObject({
      title: "Paused: usage limit",
      body: "9 sub-agents paused: usage limit, resumes 21:00.",
    });
  });

  it("says nothing of a harness's own sub-agent: its parent's run is what people hear about", () => {
    hub.publish(
      "job:job_sub",
      event(
        "turn.ended",
        { outcome: "failed", error: { code: "x", message: "No docs", retryable: false } },
        "job_sub",
      ),
    );
    hub.publish("space:spc_alpha:jobs", {
      type: "job.updated",
      job: { id: "job_sub", title: "t", status: "failed", harness: "claude-code", archivedAt: null },
    });
    hub.publish("job:job_sub", event("turn.ended", { outcome: "done" }, "job_sub"));
    expect(inbox("usr_priya")).toHaveLength(0);
  });

  it("tells the previous owner when someone takes their job over, and no one else", () => {
    // After the takeover the job is Sam's; the notice goes to Lee, whose job it was.
    hub.publish(
      "job:job_1",
      event("job.owner", {
        from: "usr_lee",
        to: { type: "person", id: "usr_sam" },
        by: { type: "person", id: "usr_sam" },
        toName: "Sam Rivera",
      }),
    );
    expect(inbox("usr_lee")[0]).toMatchObject({
      type: "access",
      title: "Sam Rivera took over your job",
      link: { route: "/spaces/spc_alpha/jobs/job_1" },
    });
    expect(inbox("usr_lee")[0]?.body).toContain("runs on their accounts from now on");
    expect(inbox("usr_sam")).toHaveLength(0);
  });

  it("ignores jobs it doesn't know", () => {
    hub.publish("job:job_404", event("approval.requested", approval, "job_404"));
    expect(inbox("usr_sam")).toHaveLength(0);
  });
});
