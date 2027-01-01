import { ArrowUpRightIcon, PencilIcon, Squares2X2Icon } from "@heroicons/react/24/outline";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import type { AppSummary } from "../apps/AppCard";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { inboxLabel, useInboxCounts } from "../inbox/counts";
import type { MorePages } from "../jobs/job-pages";
import { AnimatePresence } from "../motion";
import { prefetchSection } from "../routes";
import { spaceKey, usePersisted } from "../shell/persist";
import { AppTile } from "../sidebar/AppTile";
import { PanelSectionHeader, SectionBody, WindowMore } from "../sidebar/Section";
import { useWindowedRows } from "../sidebar/windowed";
import { defaultGrid, resolveGrid, shortcuts } from "./app-grid";
import { EditAppGrid } from "./EditAppGrid";
import { ShortcutIcon } from "./ShortcutIcon";
import { spacePath } from "./sections";

export function SpaceAppGrid({
  spaceId,
  personId,
  desktop,
  terminal,
  apps,
  open,
  toggle,
  fill,
  appMenu,
  home,
  more,
  renderJobs,
  onNavigate,
}: {
  spaceId: string;
  personId: string;
  desktop: boolean;
  terminal: boolean;
  apps: AppSummary[];
  open: boolean;
  toggle: () => void;
  fill: boolean;
  appMenu: (app: AppSummary) => (close: () => void) => ContextMenuNodes;
  home: (id: string) => boolean;
  more: MorePages | undefined;
  renderJobs: (app: AppSummary) => ReactNode;
  onNavigate?: (() => void) | undefined;
}) {
  const [saved, save] = usePersisted(spaceKey(personId, "appGrid", spaceId), defaultGrid);
  const layout = Array.isArray(saved?.order) && Array.isArray(saved?.hidden) ? saved : defaultGrid;
  const [editing, edit] = useState(false);
  const catalog = shortcuts(apps, { desktop, terminal });
  const { visible } = resolveGrid(catalog, layout);
  const rows = useWindowedRows(visible, { resetKey: spaceId, ...(more ? { more } : {}) });
  const inbox = useInboxCounts().data?.spaces[spaceId];
  const bodyId = `apps-body-${spaceId}`;
  const action =
    "grid size-7 place-items-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11";
  return (
    <>
      <PanelSectionHeader
        id="apps"
        label="Apps"
        icon={Squares2X2Icon}
        bodyId={bodyId}
        collapsed={!open}
        count={visible.length}
        onToggle={toggle}
        action={
          <>
            <button
              type="button"
              title="Edit apps"
              aria-label="Edit apps"
              className={action}
              onClick={() => edit(true)}
            >
              <PencilIcon aria-hidden="true" />
            </button>
            <Link
              to={spacePath(spaceId, "apps")}
              title="All apps"
              aria-label="All apps"
              onClick={onNavigate}
              className={action}
            >
              <ArrowUpRightIcon aria-hidden="true" />
            </Link>
          </>
        }
      />
      <AnimatePresence initial={false}>
        {open && (
          <SectionBody
            key={bodyId}
            id={bodyId}
            ref={rows.scrollRef}
            role="region"
            aria-label="Apps"
            className={fill ? "" : "!basis-auto !grow-0 max-h-[min(52%,19rem)]"}
          >
            <nav aria-label="Space pages" className="@container/grid shrink-0">
              <div className="grid grid-cols-3 gap-1 py-1 @min-[14.75rem]/grid:grid-cols-4 @min-[21rem]/grid:grid-cols-5">
                {rows.rows.map((item) => (
                  <AppTile
                    key={item.key}
                    to={
                      item.app
                        ? `${spacePath(spaceId, "apps")}/${item.app.id}`
                        : spacePath(spaceId, item.page)
                    }
                    name={item.page === "inbox" ? inboxLabel(item.label, inbox) : item.label}
                    label={item.page === "automations" ? "Automate" : item.label}
                    description={item.app?.description}
                    icon={<ShortcutIcon item={item} unread={Boolean(inbox?.unread)} />}
                    home={!!item.app && home(item.app.id)}
                    items={item.app ? appMenu(item.app) : undefined}
                    prefetch={item.page ? () => prefetchSection(item.page) : undefined}
                    onNavigate={onNavigate}
                  />
                ))}
                {!visible.length && (
                  <button
                    type="button"
                    onClick={() => edit(true)}
                    className="col-span-full min-h-11 rounded-sm text-ui text-splash-ink hover:bg-wash"
                  >
                    Add shortcuts
                  </button>
                )}
              </div>
            </nav>
            {apps.map(renderJobs)}
            <WindowMore rows={rows} />
          </SectionBody>
        )}
      </AnimatePresence>
      {editing && (
        <EditAppGrid
          catalog={catalog}
          layout={layout}
          close={() => edit(false)}
          save={(next) => {
            save(next);
            edit(false);
            if (!open) toggle();
          }}
        />
      )}
    </>
  );
}
