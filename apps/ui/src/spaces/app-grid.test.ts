import { expect, it } from "vitest";
import type { AppSummary } from "../apps/AppCard";
import { defaultGrid, moveShortcut, resolveGrid, shortcuts } from "./app-grid";

it("preserves a personal order, filters stale destinations and includes new apps", () => {
  const apps = [
    { id: "studio", name: "Studio" },
    { id: "atlas", name: "Atlas" },
  ] as AppSummary[];
  const catalog = shortcuts(apps, { terminal: false, desktop: true });
  const { visible, available } = resolveGrid(catalog, {
    order: ["app:studio", "terminal", "desktop", "desktop", "app:old"],
    hidden: [...defaultGrid.hidden, "inbox", "settings"],
  });
  const keys = visible.map((item) => item.key);
  expect(keys.slice(0, 2)).toEqual(["app:studio", "desktop"]);
  expect(keys.at(-1)).toBe("app:atlas");
  expect(keys).not.toContain("terminal");
  expect(keys).not.toContain("inbox");
  expect(available.map((item) => item.key)).toContain("inbox");
  expect(available.map((item) => item.key)).not.toContain("terminal");
  expect(resolveGrid(catalog, defaultGrid).visible[0]?.key).toBe("inbox");
});
it("moves tiles in both directions without disturbing their neighbors", () => {
  const keys = ["desktop", "inbox", "app:studio", "files"];
  const moved = moveShortcut(keys, 0, 3);
  expect(moved).toEqual(["inbox", "app:studio", "files", "desktop"]);
  expect(moveShortcut(moved, 3, 0)).toEqual(keys);
  expect(moveShortcut(keys, -1, 1)).toEqual(keys);
});
