import { renderHook } from "@testing-library/react";
import {
  ACTION_IDS,
  ACTIONS,
  actionLink,
  SETTINGS_PAGES,
  SPACE_SETTINGS_PAGES,
  type Space,
} from "@turnpanel/api";
import { matchRoutes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Me } from "../auth/session";
import { routes } from "../routes";
import { SETTINGS_SECTIONS } from "../settings/sections";
import { settingsGroups, settingsSectionList } from "../spaces/workspace-pages";
import { makeSpace, owner, sam } from "../testing/fixtures";
import { useActionsApi } from "./context";
import { ACTION_HANDLERS, type ActionEnv } from "./handlers";
import { actionPaletteItems } from "./palette";

const SPACE = "spc_01hzyabcdefghjkmnpqrstvwxy";
const JOB = "job_01hzyabcdefghjkmnpqrstvwxy";
const garden = makeSpace({ id: SPACE, name: "Garden plans" });
const viewing = makeSpace({ id: SPACE, name: "Garden plans", role: "viewer" });

function env(over: Partial<ActionEnv> = {}): ActionEnv {
  return {
    navigate: vi.fn(),
    spaceId: SPACE,
    openNewSpace: vi.fn(),
    showShortcuts: vi.fn(),
    toggleTheme: vi.fn(),
    toggleLeft: vi.fn(),
    toggleRight: vi.fn(),
    toggleTerminal: vi.fn(),
    signOut: vi.fn(),
    ...over,
  };
}

function api(o: { me?: Me; spaces?: Space[]; env?: ActionEnv; visible?: Set<string> | null } = {}) {
  const e = o.env ?? env();
  const { result } = renderHook(() =>
    useActionsApi({ env: e, me: o.me ?? sam, spaces: o.spaces ?? [garden], visible: o.visible ?? null }),
  );
  return { actions: result.current, env: e };
}

describe("the UI's action handlers", () => {
  it("only offers Desktop for sandboxed spaces", () => {
    for (const kind of ["local", "super", "director", "regular"] as const) {
      const { actions } = api({ spaces: [{ ...garden, kind }] });
      expect(actions.check("desktop.open", {}).ok).toBe(kind === "regular");
    }
  });

  it("has a handler for every registered action", () => {
    expect(Object.keys(ACTION_HANDLERS).sort()).toEqual([...ACTION_IDS].sort());
  });

  it("names only pages that exist", () => {
    for (const a of ACTIONS) {
      const params: Record<string, string> =
        a.id === "people.open" ? { personId: sam.id } : a.id === "jobs.open" ? { jobId: JOB } : {};
      const link = actionLink(a, params, SPACE) as string;
      const matched = matchRoutes(routes, new URL(link, "http://turnpanel.test").pathname) ?? [];
      expect(matched.at(-1)?.route.path, `${a.id} → ${link}`).not.toBe("*");
    }
  });

  it("knows the same settings pages as the registry", () => {
    const org = settingsGroups("owner", true, false, true).flatMap((g) => g.sections.map((s) => s.id));
    expect(org.sort()).toEqual([...SETTINGS_PAGES].sort());
    expect(SETTINGS_SECTIONS.map((s) => s.id).sort()).toEqual([...SPACE_SETTINGS_PAGES].sort());
  });

  it("goes to a page in the current space, and opens a dialog", () => {
    const { actions, env: e } = api();
    expect(actions.run("files.open", { file: "/work/notes/plan.md" }).ok).toBe(true);
    expect(e.navigate).toHaveBeenCalledWith(
      `/spaces/${SPACE}/files?path=%2Fwork%2Fnotes&open=%2Fwork%2Fnotes%2Fplan.md`,
    );
    const admin = api({ me: owner });
    expect(admin.actions.run("spaces.new").ok).toBe(true);
    expect(admin.env.openNewSpace).toHaveBeenCalled();
  });

  it("refuses what the person can't do, and window-only actions an agent asks for", () => {
    const { actions, env: e } = api({ spaces: [viewing] });
    expect(actions.run("jobs.new")).toMatchObject({ ok: false, reason: "You can't use New job here." });
    expect(actions.check("spaces.new")).toMatchObject({ ok: false });
    expect(actions.check("theme.toggle", {}, "agent")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("command palette"),
    });
    expect(actions.check("theme.toggle").ok).toBe(true);
    expect(api({ env: env({ spaceId: undefined }) }).actions.check("memory.open")).toMatchObject({
      ok: false,
      reason: "Open a space first.",
    });
    expect(e.navigate).not.toHaveBeenCalled();
  });
});

describe("the palette's pages and actions", () => {
  const items = (me: Me, space: Space, over: Partial<ActionEnv> = {}) => {
    const { actions, env: e } = api({ me, spaces: [space], env: env(over) });
    return {
      env: e,
      items: actionPaletteItems(actions, {
        selected: space,
        settingsPages: settingsSectionList(me.role),
        spaceSettingsPages: [{ id: "general", label: "General" }],
      }),
    };
  };

  it("lists the registry's actions the person can use, once each, with shortcuts", () => {
    const { items: member } = items(sam, garden);
    const labels = member.map((i) => i.label);
    expect(labels).toEqual(expect.arrayContaining(["New job", "Files", "Memory", "Settings: General"]));
    expect(labels).toContain("Settings: Profile");
    expect(labels).not.toContain("New space");
    expect(new Set(member.map((i) => i.id)).size).toBe(member.length);
    expect(member.find((i) => i.label === "New job")).toMatchObject({ group: "Actions" });
    expect(member.find((i) => i.label === "Files")).toMatchObject({ group: "Pages", hint: "Garden plans" });
    expect(member.find((i) => i.label === "New job")?.shortcut).toBeTruthy();
    expect(items(owner, garden).items.map((i) => i.label)).toContain("New space");
  });

  it("leaves out what this window doesn't offer, and runs a row through its handler", () => {
    const { items: list, env: e } = items(sam, garden, { toggleTerminal: undefined, signOut: undefined });
    const labels = list.map((i) => i.label);
    expect(labels).not.toContain("Open terminal");
    expect(labels).not.toContain("Sign out");
    list.find((i) => i.label === "Settings: General")?.run?.();
    expect(e.navigate).toHaveBeenCalledWith(`/spaces/${SPACE}/settings/general`);
  });
});
