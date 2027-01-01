import { HomeIcon } from "@heroicons/react/16/solid";
import { type ReactNode, useState } from "react";
import { Link, useLocation } from "react-router";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { useContextMenuTrigger } from "../context-menu/useContextMenuTrigger";
import { Tip } from "../design/tip";

/** A square shortcut. The full name and description remain available on hover and focus. */
export function AppTile({
  to,
  name,
  label,
  description,
  icon,
  home,
  items,
  onNavigate,
  prefetch,
}: {
  to: string;
  name: string;
  label: string;
  description?: string | undefined;
  icon: ReactNode;
  home: boolean;
  items?: ((close: () => void) => ContextMenuNodes) | undefined;
  onNavigate?: (() => void) | undefined;
  prefetch?: (() => void) | undefined;
}) {
  const [menu, setMenu] = useState<{ anchor: ContextMenuAnchor; touch: boolean } | null>(null);
  const close = () => setMenu(null);
  const { isTouchDrag: _unused, ...trigger } = useContextMenuTrigger({
    enabled: Boolean(items),
    onOpen: (anchor, opts) => setMenu({ anchor, touch: Boolean(opts?.fromTouch) }),
  });
  const { pathname } = useLocation();
  const open = pathname === to || pathname.startsWith(`${to}/`);
  const title = home ? `${name}, Home app` : name;
  return (
    <>
      <Tip label={description ? `${title} · ${description}` : title} side="bottom" offset={4}>
        <Link
          {...trigger}
          to={to}
          title={name}
          aria-label={title}
          aria-current={open ? "page" : undefined}
          onMouseEnter={prefetch}
          onFocus={prefetch}
          onClick={onNavigate}
          className={`@container/tile relative flex aspect-square min-w-0 flex-col items-center justify-center rounded-md border transition-colors focus-visible:-outline-offset-2 ${open ? "border-splash/35 bg-well text-ink" : "border-transparent text-ink-muted hover:bg-wash hover:text-ink"}`}
        >
          {icon}
          {/* A wide tile reserves both lines, so the second stays inside it and a row's icons stay level. */}
          <span className="mt-1 h-3 w-full px-0.5 text-center text-micro font-medium leading-3 @min-[4.125rem]/tile:mt-0.5 @min-[4.125rem]/tile:h-6">
            {/* The extra pixel keeps descenders from being clipped by the 12px line box. */}
            <span className="line-clamp-1 break-words pb-px @min-[4.125rem]/tile:line-clamp-2">{label}</span>
          </span>
          {home && (
            <span
              data-row-badge=""
              title="Home app"
              className="absolute right-0.5 top-0.5 rounded-full bg-sheet text-splash-ink"
            >
              <HomeIcon aria-hidden="true" className="size-3.5" />
            </span>
          )}
        </Link>
      </Tip>
      {menu && items && (
        <ContextMenu
          anchor={menu.anchor}
          label="App actions"
          onClose={close}
          deferInteraction={menu.touch}
          items={items(close)}
        />
      )}
    </>
  );
}
