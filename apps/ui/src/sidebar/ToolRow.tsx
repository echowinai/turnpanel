import { type ReactNode, useCallback, useState } from "react";
import { NavLink } from "react-router";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { useContextMenuTrigger } from "../context-menu/useContextMenuTrigger";
import { SLOT_BOX, SLOT_GUTTER, SLOT_TEXT_PAD } from "./Section";

/** A row in the panel: the shared 32px (44px on touch) row with the 20px icon slot every row uses. */
export const rowClass = (active: boolean) =>
  `group relative flex h-8 items-center ${SLOT_GUTTER} text-ui font-medium outline-none transition-colors duration-100 coarse:h-11 ${
    active ? "panel-row-active rounded-sm text-ink" : "rounded-sm text-ink-muted hover:bg-wash hover:text-ink"
  }`;

/** An app row is taller than the shared row: a 28px tile, the name and a quiet one-line subtitle. */
export const APP_ROW_PX = 44;
const appRowClass = (active: boolean, trailing: boolean) =>
  `group relative flex h-11 items-center gap-2.5 pl-2.5 ${trailing ? "pr-8" : "pr-3"} text-ui outline-none transition-colors duration-100 ${
    active ? "panel-row-active rounded-sm text-ink" : "rounded-sm text-ink-muted hover:bg-wash hover:text-ink"
  }`;

/**
 * An app, skill or destination row (v1's ToolRow over PanelRow): a link in the shared row geometry, with a
 * context menu on right-click and touch-hold when the caller gives it items.
 */
export function ToolRow({
  to,
  label,
  title,
  icon,
  end,
  subtitle,
  prominent = false,
  reserveTrailing = false,
  badge,
  menuLabel,
  items,
  onNavigate,
}: {
  to: string;
  label: string;
  title?: string;
  icon: ReactNode;
  end?: boolean;
  /** A quiet second line under the label (prominent rows only). */
  subtitle?: string;
  /** The taller app row: the icon fills a 28px slot instead of the shared 20px one. */
  prominent?: boolean;
  /** Leaves room at the end of a prominent row for a control the caller lays over it (a fold caret). */
  reserveTrailing?: boolean;
  /** A small mark after the label (prominent rows only), such as the Home app's; its label is read with the row's. */
  badge?: { icon: ReactNode; label: string } | undefined;
  menuLabel?: string;
  items?: (close: () => void) => ContextMenuNodes;
  onNavigate?: () => void;
}) {
  const [menu, setMenu] = useState<{ anchor: ContextMenuAnchor; touch: boolean } | null>(null);
  const open = useCallback((anchor: ContextMenuAnchor, opts?: { fromTouch?: boolean }) => {
    setMenu({ anchor, touch: Boolean(opts?.fromTouch) });
  }, []);
  const close = useCallback(() => setMenu(null), []);
  const trigger = useContextMenuTrigger({ enabled: Boolean(items), onOpen: open });
  return (
    <>
      <NavLink
        to={to}
        end={end}
        title={title}
        aria-label={
          prominent && (subtitle || badge) ? (badge ? `${label}, ${badge.label}` : label) : undefined
        }
        onClick={onNavigate}
        onContextMenu={trigger.onContextMenu}
        onTouchStart={trigger.onTouchStart}
        onTouchMove={trigger.onTouchMove}
        onTouchEnd={trigger.onTouchEnd}
        onTouchCancel={trigger.onTouchCancel}
        onClickCapture={trigger.onClickCapture}
        className={({ isActive }) =>
          prominent ? appRowClass(isActive, reserveTrailing) : rowClass(isActive)
        }
      >
        {({ isActive }) =>
          prominent ? (
            <>
              {/* A block, so the 28px square holds whatever the icon is (an inline span would ignore its size). */}
              <span className="flex size-7 shrink-0" aria-hidden="true">
                {icon}
              </span>
              <span className="min-w-0 grow text-left">
                <span className="flex min-w-0 items-center gap-1">
                  <span
                    className={`block min-w-0 truncate font-semibold ${isActive ? "text-ink" : "text-ink group-hover:text-ink"}`}
                  >
                    {label}
                  </span>
                  {badge ? (
                    <span
                      className="flex size-3.5 shrink-0 text-ink-subtle [&>svg]:size-full"
                      title={badge.label}
                      aria-hidden="true"
                      data-row-badge=""
                    >
                      {badge.icon}
                    </span>
                  ) : null}
                </span>
                {subtitle ? (
                  <span className="block truncate text-micro font-normal text-ink-subtle">{subtitle}</span>
                ) : null}
              </span>
            </>
          ) : (
            <>
              <span
                className={`${SLOT_BOX} ${isActive ? "text-ink" : "text-ink-muted group-hover:text-ink"}`}
                aria-hidden="true"
              >
                <span className="size-4.5 [&>svg]:size-full">{icon}</span>
              </span>
              <span className={`min-w-0 grow truncate text-left ${SLOT_TEXT_PAD}`}>{label}</span>
            </>
          )
        }
      </NavLink>
      {menu && items ? (
        <ContextMenu
          anchor={menu.anchor}
          label={menuLabel ?? "Actions"}
          onClose={close}
          deferInteraction={menu.touch}
          items={items(close)}
        />
      ) : null}
    </>
  );
}
