import { spaceTools } from "@turnpanel/api";
import { expect, it } from "vitest";
import { Database } from "../storage/database.js";
import { readAlwaysAllow, readSpaceSettings } from "./settings-tools.js";

it("defaults both job capacity and the independent sub-agent cap to unlimited", () => {
  const db = Database.openMemory("space");
  try {
    expect(readSpaceSettings(db)).toMatchObject({ concurrentJobLimit: 0, maxSubagents: 0 });
    db.run("insert into space_settings (key, value) values ('max_subagents', '4')");
    expect(readSpaceSettings(db)).toMatchObject({ concurrentJobLimit: 0, maxSubagents: 4 });
    expect(spaceTools.spaceSettingsSet.input.parse({ maxSubagents: 4 })).toEqual({ maxSubagents: 4 });
    for (const maxSubagents of [-1, 1.5, 101])
      expect(spaceTools.spaceSettingsSet.input.safeParse({ maxSubagents }).success).toBe(false);
  } finally {
    db.close();
  }
});

it("lets jobs use Always allow until a space admin turns it off", () => {
  const db = Database.openMemory("space");
  try {
    expect(readSpaceSettings(db).alwaysAllow).toBe(true);
    expect(readAlwaysAllow(db)).toBe(true);
    db.run("insert into space_settings (key, value) values ('always_allow', 'false')");
    expect(readSpaceSettings(db).alwaysAllow).toBe(false);
    expect(readAlwaysAllow(db)).toBe(false);
    expect(spaceTools.spaceSettingsSet.input.parse({ alwaysAllow: false })).toEqual({ alwaysAllow: false });
  } finally {
    db.close();
  }
});

it("defaults startup grace to two minutes and bounds space overrides to ten minutes", () => {
  const db = Database.openMemory("space");
  try {
    expect(readSpaceSettings(db).automationStartupGraceSeconds).toBe(120);
    db.run("insert into space_settings (key, value) values ('automation_startup_grace_seconds', '30')");
    expect(readSpaceSettings(db).automationStartupGraceSeconds).toBe(30);
    for (const seconds of [0, 30, 600])
      expect(
        spaceTools.spaceSettingsSet.input.safeParse({ automationStartupGraceSeconds: seconds }).success,
      ).toBe(true);
    for (const seconds of [-1, 0.5, 601])
      expect(
        spaceTools.spaceSettingsSet.input.safeParse({ automationStartupGraceSeconds: seconds }).success,
      ).toBe(false);
  } finally {
    db.close();
  }
});
