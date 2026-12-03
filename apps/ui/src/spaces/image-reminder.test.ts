import { describe, expect, it } from "vitest";
import { makeSpace } from "../testing/fixtures";
import { compareVersions, imageBehind } from "./image";
import { imageReminder, SECURITY_SNOOZE_MS, SNOOZE_MS, snoozedUntil } from "./image-reminder";

const HOUR = 60 * 60_000;
const now = Date.UTC(2026, 10, 3, 9);
const behind = makeSpace({
  id: "spc_reports",
  name: "Reports",
  imageVersion: "base-2026.10.9",
  latestImageVersion: "base-2026.11.1",
});
const security = { ...behind, latestImageRelease: { security: true, notes: null, notesUrl: null } };

describe("comparing base image versions", () => {
  it("orders by year, month and number, as numbers", () => {
    expect(compareVersions("base-2026.10.10", "base-2026.10.9")).toBeGreaterThan(0);
    expect(compareVersions("base-2026.11.1", "base-2026.10.12")).toBeGreaterThan(0);
    expect(compareVersions("base-2027.1.1", "base-2026.12.4")).toBeGreaterThan(0);
    expect(compareVersions("base-2026.11.1", "base-2026.11.1")).toBe(0);
  });

  it("calls a regular space behind only when the node's newest is newer than what it runs", () => {
    expect(imageBehind(behind)).toBe(true);
    expect(imageBehind({ ...behind, latestImageVersion: "base-2026.10.9" })).toBe(false);
    // Rolled back to an older image than the newest, it is behind; ahead of the node's newest, it isn't.
    expect(imageBehind({ ...behind, imageVersion: "base-2026.11.2" })).toBe(false);
    expect(imageBehind({ ...behind, imageVersion: null })).toBe(false);
    expect(imageBehind({ ...behind, latestImageVersion: null })).toBe(false);
    expect(imageBehind({ ...behind, kind: "local" })).toBe(false);
  });
});

describe("putting the prompt off", () => {
  it("lasts a day, then the prompt comes back", () => {
    const snooze = { version: "base-2026.11.1", at: now };
    expect(snoozedUntil(snooze, "base-2026.11.1", false, now + HOUR)).toBe(now + SNOOZE_MS);
    expect(snoozedUntil(snooze, "base-2026.11.1", false, now + SNOOZE_MS - 1)).not.toBeNull();
    expect(snoozedUntil(snooze, "base-2026.11.1", false, now + SNOOZE_MS)).toBeNull();
  });

  it("lasts an hour at most for a security release, even if it was put off before that was known", () => {
    const snooze = { version: "base-2026.11.1", at: now };
    expect(snoozedUntil(snooze, "base-2026.11.1", true, now + 10 * 60_000)).toBe(now + SECURITY_SNOOZE_MS);
    expect(snoozedUntil(snooze, "base-2026.11.1", true, now + SECURITY_SNOOZE_MS)).toBeNull();
  });

  it("doesn't carry over to a newer version", () => {
    expect(snoozedUntil({ version: "base-2026.10.12", at: now }, "base-2026.11.1", false, now)).toBeNull();
    expect(snoozedUntil(undefined, "base-2026.11.1", false, now)).toBeNull();
  });
});

describe("who is reminded, and how", () => {
  it("prompts someone who may update, and keeps the indicator while the prompt is put off", () => {
    const open = imageReminder(behind, { mayUpdate: true, now });
    expect(open).toMatchObject({ behind: true, from: "base-2026.10.9", to: "base-2026.11.1", prompt: true });
    const later = imageReminder(behind, {
      mayUpdate: true,
      snooze: { version: "base-2026.11.1", at: now },
      now: now + HOUR,
    });
    expect(later).toMatchObject({ behind: true, prompt: false, snoozedUntil: now + SNOOZE_MS });
  });

  it("never prompts a member who can't update; they get the indicator alone", () => {
    expect(imageReminder(behind, { mayUpdate: false, now })).toMatchObject({
      behind: true,
      mayUpdate: false,
      prompt: false,
      snoozedUntil: null,
    });
  });

  it("marks a security release, and says nothing about a space that is up to date", () => {
    expect(imageReminder(security, { mayUpdate: true, now })).toMatchObject({ security: true, prompt: true });
    expect(imageReminder({ ...behind, imageVersion: "base-2026.11.1" }, { mayUpdate: true, now })).toEqual({
      behind: false,
    });
  });
});
