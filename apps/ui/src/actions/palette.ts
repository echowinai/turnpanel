import { ACTIONS, type ActionId, type AnyAction, type Space } from "@turnpanel/api";
import type { PaletteItem } from "../palette/filter";
import { type ShortcutId, shortcutHint } from "../shell/shortcuts";
import type { ActionsApi } from "./context";

/** The shortcut beside an action's row, where it has one (shell/shortcuts.ts). */
export const ACTION_SHORTCUT: Partial<Record<ActionId, ShortcutId>> = {
  "jobs.new": "newJob",
  "panel.toggle": "toggleLeft",
  "recents.toggle": "toggleRight",
  "terminal.toggle": "toggleTerminal",
  "shortcuts.show": "help",
};

/** The palette's Spaces group already lists every space. */
const LISTED_ELSEWHERE = new Set<string>(["spaces.open"]);

const groupOf = (a: AnyAction): PaletteItem["group"] =>
  a.kind === "dialog" || a.id.endsWith(".new") || ACTION_SHORTCUT[a.id as ActionId] ? "Actions" : "Pages";

/**
 * The palette's pages and actions, from the action registry (actions.md section 2): every action this window can
 * do with no params beyond its space, and the Settings pages one row each. There is no other list.
 */
export function actionPaletteItems(
  actions: ActionsApi,
  o: {
    selected: Space | undefined;
    settingsPages: readonly { id: string; label: string; group: string }[];
    spaceSettingsPages: readonly { id: string; label: string }[];
  },
): PaletteItem[] {
  const out: PaletteItem[] = [];
  const add = (a: AnyAction, params: Record<string, string>, item: Partial<PaletteItem> = {}) => {
    if (!actions.check(a.id, params).ok) return;
    const key = ACTION_SHORTCUT[a.id as ActionId];
    const suffix = Object.values(params).join("-");
    out.push({
      id: `action-${a.id}${suffix ? `-${suffix}` : ""}`,
      group: groupOf(a),
      usage:
        a.id === "settings.open" || a.id === "spaces.settings"
          ? {
              type: "settings",
              id: params.section ?? "general",
              spaceId: a.space ? o.selected?.id : undefined,
            }
          : { type: "action", id: a.id, spaceId: a.space ? o.selected?.id : undefined },
      label: a.label,
      hint: a.space ? o.selected?.name : undefined,
      keywords: a.keywords,
      shortcut: key ? shortcutHint(key) : undefined,
      run: () => void actions.run(a.id, params),
      ...item,
    });
  };
  // The open space's pages come first, as its sections do in the panel.
  for (const a of [...ACTIONS.filter((x) => x.space), ...ACTIONS.filter((x) => !x.space)]) {
    if (LISTED_ELSEWHERE.has(a.id)) continue;
    if (a.id === "settings.open") {
      for (const page of o.settingsPages)
        add(
          a,
          { section: page.id },
          { label: `Settings: ${page.label}`, hint: page.group, keywords: "settings" },
        );
      continue;
    }
    if (a.id === "spaces.settings") {
      add(a, {});
      for (const page of o.spaceSettingsPages)
        add(a, { section: page.id }, { label: `Settings: ${page.label}`, keywords: "space settings" });
      continue;
    }
    add(a, {});
  }
  return out;
}
