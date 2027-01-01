import { ChevronRightIcon, PencilSquareIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { matchPath, useLocation } from "react-router";
import { useSession } from "../auth/session";
import { personKey, usePersisted } from "../shell/persist";
import { HarnessUsageCard } from "./HarnessUsageCard";
import { PanelIconButton } from "./PanelIconButton";
import type { PageContext } from "./pages";
import { LABEL_CLASS, SLOT_GUTTER, SLOT_TEXT_PAD } from "./RecentRow";
import { WidgetEditor } from "./WidgetEditor";
import { StatsCard, useVitals } from "./Widgets";
import { defaultWidgets, sidebarWidgets, widgetOrder } from "./widget-registry";

/**
 * The "Widgets" page of the right column (v1's Widgets header and scroller), full height: a heading with the
 * pencil that opens the editor, and the person's widgets in their order. The widgets are the computer's and the open
 * space's VM's stats in one, and the harnesses' usage.
 */
export function WidgetsPage({ spaces, onToggle }: PageContext) {
  const vitals = useVitals();
  const me = useSession().data;
  const { pathname } = useLocation();
  const openSpaceId = matchPath("/spaces/:spaceId/*", pathname)?.params.spaceId;
  const openSpace = openSpaceId ? spaces.find((s) => s.id === openSpaceId) : undefined;
  const [stored, setStored] = usePersisted<string[]>(
    personKey(me?.id ?? "anon", "sidebarWidgets.v1"),
    defaultWidgets,
  );
  const order = widgetOrder(stored);
  const [editing, setEditing] = useState(false);
  const context = {
    // One widget for the computer and the open space's VM (decided 2026-11-14).
    vitals: <StatsCard vitals={vitals.data} pending={vitals.isPending} space={openSpace} />,
    models: null,
    usage: <HarnessUsageCard spaceId={openSpace?.id} />,
  };
  return (
    <div className="flex h-full min-h-0 flex-col p-2 pb-12 coarse:pb-15">
      <div className="flex h-7 shrink-0 items-center coarse:h-11">
        <h2 className={`flex min-w-0 grow items-center ${SLOT_GUTTER}`}>
          <span className={`min-w-0 grow truncate ${SLOT_TEXT_PAD} ${LABEL_CLASS}`}>Widgets</span>
        </h2>
        <button
          type="button"
          aria-label="Edit widgets"
          title="Edit widgets"
          onClick={() => setEditing(true)}
          className="flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-subtle/60 transition-colors hover:bg-wash hover:text-ink-muted focus-visible:outline-2 focus-visible:outline-splash coarse:size-11"
        >
          <PencilSquareIcon className="size-3.5" aria-hidden="true" />
        </button>
        <span className="flex shrink-0 items-center pl-1 coarse:[&_button]:size-11 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:p-1 [&_svg]:size-3.5">
          <PanelIconButton label="Fold the recent jobs column" onClick={() => onToggle?.()}>
            <ChevronRightIcon aria-hidden="true" />
          </PanelIconButton>
        </span>
      </div>
      <WidgetEditor open={editing} onOpenChange={setEditing} order={order} onChange={setStored} />
      <div
        data-widgets-body=""
        className="@container/card sidebar-scroll min-h-0 flex-1 overflow-y-auto pb-3 pt-3 scroll-py-3 [mask-image:linear-gradient(to_bottom,transparent,black_0.75rem,black_calc(100%_-_0.75rem),transparent)]"
      >
        {order.map((id) => {
          const widget = sidebarWidgets.find((item) => item.id === id);
          return widget ? (
            <div
              key={id}
              data-sidebar-widget={id}
              className="mb-2 last:mb-0 md:[&_.tp-widget]:px-2 [&_.tp-widget-actions]:mr-0 [&_.tp-widget-header]:flex-wrap @max-[13rem]/card:[&_.tp-wrow]:gap-0.5"
            >
              {widget.render(context)}
            </div>
          ) : null;
        })}
        {order.length === 0 ? (
          <p className="px-3 text-micro text-ink-muted">No widgets. Use Edit widgets to add one.</p>
        ) : null}
      </div>
    </div>
  );
}
