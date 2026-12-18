import { notificationTools, type Principal } from "@turnpanel/api";
import { nextAllowedTime } from "../notifications/quiet-hours.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { Hub } from "../stream/hub.js";

type Notice = notificationTools.NotificationView;
const failures = new Set(["job.failed", "job.usage_paused", "automation.failed", "service.failed"]);
const key = (n: Notice) => (n.request ? `${n.request.jobId}/${n.request.requestId}` : n.id);

/** Never put untrusted notification text in the speaker queue. */
export function cue(n: Notice, directorSpace: string) {
  if (n.type === "needs_you") {
    if (n.kind === "director.needs_you") return "Director needs your input on screen.";
    if (n.kind.endsWith("needs_approval")) return "A job needs your approval. Please review it on screen.";
    return "A job needs your input. Please review it on screen.";
  }
  if (failures.has(n.kind) && n.priority !== "info") {
    if (n.kind === "job.usage_paused") return "A job paused at its usage limit.";
    return n.kind === "service.failed"
      ? "A service failed."
      : n.kind === "job.failed"
        ? "A job failed."
        : "An automation failed.";
  }
  if (n.spaceId === directorSpace && n.kind.startsWith("custom:") && n.link?.route === "/director")
    return "Director has an update for you.";
  return undefined;
}

export class DirectorAlerts {
  private pending = new Map<string, Notice>();
  private speakerMuted = false;
  private silent = new WeakSet<Notice>();
  private seen = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private enabled = false;
  private next = 0;
  private quietUntil = 0;
  private playing = false;
  private unwatch: () => void;
  private current?: Notice;
  private busy = false;

  constructor(
    hub: Hub,
    private registry: ToolRegistry,
    private principal: Principal,
    private spaceId: string,
    private ready: () => boolean,
    private announce: (text: string, route: string | null) => void,
  ) {
    this.unwatch = hub.subscribe("workspace:notifications", (raw) => {
      const e = notificationTools.notificationStreamEvent.safeParse(raw).data;
      if (!e || e.personId !== principal.personId || e.type === "inbox.tasks.changed") return;
      if (e.type === "notification.created") {
        const n = e.notification;
        if (
          !this.enabled ||
          n.personId !== e.personId ||
          n.readAt ||
          !cue(n, spaceId) ||
          this.seen.has(key(n))
        )
          return;
        this.seen.add(key(n));
        if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value as string);
        if (this.speakerMuted) this.silent.add(n);
        this.pending.set(key(n), n);
        this.activity();
        this.schedule();
      } else {
        const gone = (n: Notice) =>
          e.type === "notification.read" ? e.ids.includes(n.id) : e.spaceId === n.spaceId;
        for (const [id, n] of this.pending) if (gone(n)) this.pending.delete(id);
        if (this.current && gone(this.current)) {
          this.current = undefined;
          this.announce("", null);
        }
      }
    });
  }

  get reference() {
    return this.current?.id;
  }
  setEnabled(value: boolean) {
    this.enabled = value;
    if (!value) {
      this.pending.clear();
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
  setSpeakerMuted(muted: boolean) {
    this.speakerMuted = muted;
    if (muted) for (const n of this.pending.values()) this.silent.add(n);
  }
  playback(value: boolean) {
    this.playing = value;
    this.activity();
  }
  activity() {
    this.quietUntil = Date.now() + 1000;
  }
  close() {
    this.setEnabled(false);
    this.unwatch();
  }

  private schedule() {
    if (this.timer || this.busy || !this.pending.size || !this.enabled) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.busy = true;
        void this.deliver()
          .catch(() => this.pending.clear())
          .finally(() => {
            this.busy = false;
            this.schedule();
          });
      },
      Math.max(1000, this.next - Date.now()),
    ).unref();
  }
  private async deliver() {
    const now = Date.now();
    for (const [id, n] of this.pending) if (now - Date.parse(n.createdAt) > 120000) this.pending.delete(id);
    if (!this.pending.size || this.playing || now < this.quietUntil || !this.ready()) return;
    const batch = [...this.pending.values()];
    const call = (tool: string, input: unknown) =>
      this.registry.call({ tool, input, principal: this.principal });
    const prefs = (await call("notifications.preferences.get", {})) as {
      quietHours: notificationTools.QuietHours | null;
    };
    const page = (await call("notifications.list", { unreadOnly: true, limit: 100 })) as { items: Notice[] };
    if (!this.enabled || this.playing || Date.now() < this.quietUntil || !this.ready()) return;
    const valid = batch.filter(
      (n) => this.pending.delete(key(n)) && page.items.some((item) => item.id === n.id && !item.readAt),
    );
    const first = valid[0];
    if (!first || nextAllowedTime(prefs.quietHours, new Date()).getTime() > Date.now()) return;
    this.next = Date.now() + 30000;
    this.current = valid.length === 1 ? first : undefined;
    const route = this.current?.link?.route;
    this.announce(
      valid.every((n) => this.silent.has(n))
        ? ""
        : valid.length > 1
          ? "Several updates need your attention in the inbox."
          : (cue(first, this.spaceId) as string),
      route && /^\/(?![/\\])/.test(route) ? route : "/inbox",
    );
  }
}
