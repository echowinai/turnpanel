import type { ReactNode } from "react";

/** Add a definition here to make a widget available in the sidebar editor. Stable ids persist across releases. */
export interface SidebarWidget {
  id: string;
  title: string;
  defaultEnabled: boolean;
  render: (context: WidgetContext) => ReactNode;
}
export interface WidgetContext {
  vitals: ReactNode;
  models: ReactNode;
  usage?: ReactNode;
}
export const sidebarWidgets: readonly SidebarWidget[] = [
  { id: "harness-usage", title: "Usage", defaultEnabled: true, render: (context) => context.usage },
  // The open space's VM is part of Computer stats; a stored "space" id is dropped like any retired one.
  { id: "vitals", title: "Computer stats", defaultEnabled: true, render: (context) => context.vitals },
];
export const defaultWidgets = sidebarWidgets
  .filter((widget) => widget.defaultEnabled)
  .map((widget) => widget.id);

/** Ignore obsolete ids and malformed stored preferences without adding back widgets someone removed. */
export function widgetOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [...defaultWidgets];
  return [
    ...new Set(
      value.filter(
        (id): id is string => typeof id === "string" && sidebarWidgets.some((widget) => widget.id === id),
      ),
    ),
  ];
}
export function moveWidget(order: readonly string[], from: string, to: string): string[] {
  const next = [...order];
  const source = next.indexOf(from);
  const target = next.indexOf(to);
  if (source < 0 || target < 0) return next;
  next.splice(source, 1);
  next.splice(target, 0, from);
  return next;
}
