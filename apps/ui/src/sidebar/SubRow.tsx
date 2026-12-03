import { type ReactNode, useCallback, useState } from "react";
import { Link } from "react-router";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuNodes } from "../context-menu/ContextMenu";
import { useContextMenuTrigger } from "../context-menu/useContextMenuTrigger";

/** What a sub-row's dot says: working, waiting for a person, failed, or nothing worth a colour. */
export type SubRowDot = "running" | "attention" | "failed" | "muted" | "none";

const DOT_CLASS: Record<Exclude<SubRowDot, "none">, string> = {
  running: "bg-accent sidebar-working-dot",
  attention: "bg-warning thinking-dot",
  failed: "bg-error/75",
  muted: "bg-ink-muted/40",
};

/** The height of a sub-row, which the elbow in front of it turns at the middle of (v1's 32px rows). */
export const SUB_ROW_PX = 32;

/**
 * A compact row under a job (v1's process and browser tab rows): a small icon, a name, a status dot at the right,
 * a link to where it opens and a context menu on right-click and touch-hold. Dimmed for something that has ended.
 */
export function SubRow({
  kind,
  id,
  to,
  label,
  title,
  icon,
  dot,
  dotWord,
  dim = false,
  onNavigate,
  menuLabel,
  items,
}: {
  kind: "browser-tab";
  id: string;
  to: string;
  label: string;
  title?: string | undefined;
  icon: ReactNode;
  dot: SubRowDot;
  /** The dot in words, for screen readers and the tooltip. */
  dotWord?: string | undefined;
  dim?: boolean;
  onNavigate?: (() => void) | undefined;
  menuLabel: string;
  items: (close: () => void) => ContextMenuNodes;
}) {
  const [menu, setMenu] = useState<{ anchor: ContextMenuAnchor; touch: boolean } | null>(null);
  const open = useCallback((anchor: ContextMenuAnchor, opts?: { fromTouch?: boolean }) => {
    setMenu({ anchor, touch: Boolean(opts?.fromTouch) });
  }, []);
  const close = useCallback(() => setMenu(null), []);
  const trigger = useContextMenuTrigger({ enabled: true, onOpen: open });
  return (
    <>
      <div
        data-sub-row={kind}
        data-sub-row-id={id}
        className="sidebar-chat-row group relative flex h-8 shrink-0 items-center rounded-sm text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink coarse:h-11"
      >
        <Link
          to={to}
          title={title ?? label}
          onClick={onNavigate}
          onContextMenu={trigger.onContextMenu}
          onTouchStart={trigger.onTouchStart}
          onTouchMove={trigger.onTouchMove}
          onTouchEnd={trigger.onTouchEnd}
          onTouchCancel={trigger.onTouchCancel}
          onClickCapture={trigger.onClickCapture}
          className={`flex h-full min-w-0 grow items-center gap-2 rounded-sm pl-3 pr-6 text-ui outline-offset-[-2px] ${
            dim ? "opacity-60" : ""
          }`}
        >
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-full"
          >
            {icon}
          </span>
          <span className="min-w-0 truncate">{label}</span>
          {dotWord ? <span className="sr-only">, {dotWord}</span> : null}
        </Link>
        {dot !== "none" ? (
          <span
            aria-hidden="true"
            title={dotWord}
            className={`pointer-events-none absolute right-2 top-1/2 size-2 -translate-y-1/2 rounded-full ${DOT_CLASS[dot]}`}
          />
        ) : null}
      </div>
      {menu ? (
        <ContextMenu
          anchor={menu.anchor}
          label={menuLabel}
          onClose={close}
          deferInteraction={menu.touch}
          items={items(close)}
        />
      ) : null}
    </>
  );
}
