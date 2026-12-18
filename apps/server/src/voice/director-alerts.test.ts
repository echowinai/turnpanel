import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolRegistry } from "../registry/registry.js";
import { Hub } from "../stream/hub.js";
import { session } from "../testing/fakes.js";
import { DirectorAlerts } from "./director-alerts.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

function setup() {
  const hub = new Hub();
  const announce = vi.fn();
  const prefs = { quietHours: null as null | { start: string; end: string; timeZone: string } };
  const items: { id: string }[] = [];
  const registry = {
    call: async ({ tool }: { tool: string }) => (tool === "notifications.list" ? { items } : prefs),
  } as unknown as ToolRegistry;
  const alerts = new DirectorAlerts(hub, registry, session("usr_sam"), "spc_d", () => true, announce);
  const send = (id: string, personId = "usr_sam") => {
    const notification = {
      id,
      personId,
      type: "needs_you",
      kind: "job.needs_approval",
      priority: "urgent",
      spaceId: "spc_a",
      title: "Do not say this",
      body: null,
      link: { route: "/inbox" },
      source: { kind: "job", id: "job_1" },
      request: { kind: "approval", jobId: "job_1", requestId: id, summary: null, options: [] },
      createdAt: new Date().toISOString(),
      readAt: null,
    };
    items.push(notification);
    hub.publish("workspace:notifications", { type: "notification.created", personId, notification });
  };
  const read = (id: string) =>
    hub.publish("workspace:notifications", { type: "notification.read", personId: "usr_sam", ids: [id] });
  return { send, read, alerts, announce, prefs };
}
it("waits for playback, rechecks pending requests, deduplicates and limits bursts", async () => {
  const { alerts, send, read, announce } = setup();
  alerts.setEnabled(true);
  alerts.playback(true);
  send("ntf_1");
  send("ntf_1");
  send("ntf_2");
  send("ntf_3", "usr_other");
  await vi.advanceTimersByTimeAsync(3000);
  expect(announce).not.toHaveBeenCalled();
  read("ntf_2");
  alerts.playback(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(announce).toHaveBeenCalledWith("A job needs your approval. Please review it on screen.", "/inbox");
  expect(alerts.reference).toBe("ntf_1");
  send("ntf_1");
  send("ntf_4");
  send("ntf_5");
  await vi.advanceTimersByTimeAsync(29999);
  expect(announce).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(announce).toHaveBeenLastCalledWith("Several updates need your attention in the inbox.", "/inbox");
  expect(alerts.reference).toBeUndefined();
  alerts.close();
});
it("never catches up on disabled, quiet or expired notices", async () => {
  const { alerts, send, prefs, announce } = setup();
  send("ntf_0");
  alerts.setEnabled(true);
  await vi.advanceTimersByTimeAsync(2000);
  prefs.quietHours = { start: "11:00", end: "13:00", timeZone: "UTC" };
  send("ntf_1");
  await vi.advanceTimersByTimeAsync(2000);
  prefs.quietHours = null;
  alerts.playback(true);
  send("ntf_2");
  await vi.advanceTimersByTimeAsync(121000);
  alerts.playback(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(announce).not.toHaveBeenCalled();
  alerts.close();
});

it("keeps Review but never plays queued or muted notices after unmute", async () => {
  const { alerts, send, announce } = setup();
  alerts.setEnabled(true);
  send("ntf_1");
  alerts.setSpeakerMuted(true);
  send("ntf_2");
  alerts.setSpeakerMuted(false);
  await vi.advanceTimersByTimeAsync(1500);
  expect(announce.mock.calls).toEqual([["", "/inbox"]]);
  alerts.close();
});
