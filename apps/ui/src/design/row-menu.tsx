import { type ReactNode, useCallback, useState } from "react";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { useContextMenuTrigger } from "../context-menu/useContextMenuTrigger";

/**
 * Right-click and long-press menu for one row, tile or card (v1's ContextMenu on its lists). Spread `props`
 * on the row's outer element and render `menu` beside it:
 *
 *   const { props, menu } = useRowMenu("Job actions", () => [{ kind: "action", id: "rename", ... }]);
 *   <li {...props}>...</li>{menu}
 *
 * `build` runs when the menu opens, so it always sees current data. Rows keep their own explicit buttons too:
 * the menu is a shortcut, never the only way.
 */
export function useRowMenu(label: string, build: () => ContextMenuNodes, enabled = true) {
  const [open, setOpen] = useState<{ anchor: ContextMenuAnchor; touch: boolean } | null>(null);
  const [items, setItems] = useState<ContextMenuNodes>([]);
  const close = useCallback(() => setOpen(null), []);
  const trigger = useContextMenuTrigger({
    enabled,
    onOpen: (anchor, opts) => {
      setItems(build());
      setOpen({ anchor, touch: opts?.fromTouch ?? false });
    },
  });
  const { isTouchDrag: _unused, ...props } = trigger;
  const menu: ReactNode = open ? (
    <ContextMenu
      anchor={open.anchor}
      items={items}
      label={label}
      onClose={close}
      deferInteraction={open.touch}
    />
  ) : null;
  /** Opens the same menu from a visible button (a row's "More" button), anchored at a point on screen. */
  const openAt = useCallback(
    (anchor: ContextMenuAnchor) => {
      if (!enabled) return;
      setItems(build());
      setOpen({ anchor, touch: false });
    },
    [build, enabled],
  );
  return { props, menu, open: open !== null, openAt };
}

type RowTag = "li" | "div" | "tr";

/**
 * A row, card or tile with a context menu: `<RowMenu as="li" label="Job actions" menu={() => [...]}>`. The
 * element is the one a list would have used anyway, so layout is unchanged.
 */
export function RowMenu({
  as: Tag = "li",
  label,
  menu,
  enabled = true,
  className,
  children,
}: {
  as?: RowTag;
  label: string;
  menu: () => ContextMenuNodes;
  enabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const row = useRowMenu(label, menu, enabled);
  return (
    <Tag {...row.props} className={className}>
      {children}
      {row.menu}
    </Tag>
  );
}
