import type { AppSummary } from "../apps/AppCard";
import { type SectionId, sectionLabel } from "./sections";

const defaults: SectionId[] = [
  "inbox",
  "desktop",
  "files",
  "terminal",
  "memory",
  "skills",
  "automations",
  "settings",
];
const optional: SectionId[] = ["activity", "usage", "jobs", "apps"];

export type Shortcut = { key: string; label: string } & (
  | { page: SectionId; app?: never }
  | { app: AppSummary; page?: never }
);
export type GridLayout = { order: string[]; hidden: string[] };
export const defaultGrid: GridLayout = { order: [], hidden: optional };

export function shortcuts(
  apps: readonly AppSummary[],
  pages: { terminal: boolean; desktop: boolean },
): Shortcut[] {
  const page = (id: SectionId): Shortcut => ({ key: id, label: sectionLabel(id), page: id });
  return [
    ...defaults.filter((id) => (id !== "terminal" && id !== "desktop") || pages[id]).map(page),
    ...apps.map((app) => ({ key: `app:${app.id}`, label: app.name, app })),
    ...optional.map(page),
  ];
}

// Resolve against today's catalog so a saved order cannot grant access or lose newly installed apps.
export function resolveGrid(catalog: Shortcut[], layout: GridLayout) {
  const hidden = new Set(Array.isArray(layout?.hidden) ? layout.hidden : defaultGrid.hidden);
  const byKey = new Map(catalog.map((item) => [item.key, item]));
  const keys = new Set([...(Array.isArray(layout?.order) ? layout.order : []), ...byKey.keys()]);
  return {
    visible: Array.from(keys).flatMap((key) => {
      const item = byKey.get(key);
      return item && !hidden.has(key) ? [item] : [];
    }),
    available: catalog.filter((item) => hidden.has(item.key)),
  };
}

export function moveShortcut(keys: string[], from: number, to: number) {
  const key = keys[from];
  if (!key || !keys[to] || from === to) return keys;
  const next = keys.slice();
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}
