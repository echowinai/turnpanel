import { PlusIcon } from "@heroicons/react/24/outline";
import type { UseQueryResult } from "@tanstack/react-query";
import type { ApiError } from "@turnpanel/api";
import { useState } from "react";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { EmptyState, ErrorBlock } from "../design/kit";
import {
  CATEGORY_LABELS,
  type Category,
  CHIPS_FROM,
  type Connection,
  matchRange,
  rankTargets,
  summarise,
  type Target,
} from "./model";
import { CustomTile, TargetTile, TILE_GRID, TileSkeleton } from "./parts";
import { RouteCard } from "./RouteCard";

const chip = (on: boolean) =>
  `h-8 rounded-full px-3 text-ui coarse:h-11 ${on ? "bg-well font-medium text-ink" : "text-ink-muted hover:bg-wash"}`;

/**
 * The searchable catalogue: a grid of services, category chips once there are enough to need them, and, for
 * the chosen service, its ways in best first with one button each.
 */
export function Catalogue({
  spaceId,
  query: catalogue,
  connections,
  selected,
  onSelect,
  mayConnectSpace,
  mayConnectPerson,
  onConnected,
  onAddCustom,
}: {
  spaceId: string;
  query: UseQueryResult<ToolOutput<"integrations.catalogue">, ApiError>;
  connections: readonly Connection[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  mayConnectSpace: boolean;
  mayConnectPerson: boolean;
  onConnected: (c: Connection) => void;
  onAddCustom: () => void;
}) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<Category | null>(null);
  const [openRoutes, setOpenRoutes] = useState<Record<string, boolean>>({});
  const [connecting, setConnecting] = useState<string | null>(null);

  if (catalogue.isPending)
    return (
      <div className={TILE_GRID} role="status" aria-label="Loading services">
        <TileSkeleton />
        <TileSkeleton />
        <TileSkeleton />
        <TileSkeleton />
      </div>
    );
  if (catalogue.isError)
    return <ErrorBlock error={catalogue.error} onRetry={() => void catalogue.refetch()} />;

  const targets = catalogue.data.targets.filter((t) => t.id !== "custom");
  const chips = targets.length >= CHIPS_FROM;
  const present = (Object.keys(CATEGORY_LABELS) as Category[]).filter((c) =>
    targets.some((t) => t.category === c),
  );
  const shown = rankTargets(
    targets.filter((t) => !chips || !category || t.category === category),
    search,
  );
  const target: Target | undefined = targets.find((t) => t.id === selected);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {chips ? (
          <fieldset aria-label="Filter services" className="contents">
            <button
              type="button"
              aria-pressed={category === null}
              className={chip(category === null)}
              onClick={() => setCategory(null)}
            >
              All
            </button>
            {present.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={category === c}
                className={chip(category === c)}
                onClick={() => setCategory(category === c ? null : c)}
              >
                {CATEGORY_LABELS[c]}
              </button>
            ))}
          </fieldset>
        ) : null}
        <input
          type="search"
          aria-label="Search services"
          placeholder="Search services"
          className={`${field} ${chips ? "ml-auto w-full sm:w-56" : "w-full sm:w-64"}`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {shown.length === 0 ? (
        <EmptyState
          title={search.trim() ? `No service matches "${search.trim()}"` : "No services yet"}
          action={
            <Button size="sm" variant="neutral" onClick={onAddCustom}>
              <PlusIcon aria-hidden="true" className="size-4" />
              Add a custom MCP server
            </Button>
          }
        />
      ) : (
        <div className={TILE_GRID}>
          {shown.map((t) => (
            <TargetTile
              key={t.id}
              target={t}
              summary={summarise(t, connections)}
              selected={selected === t.id}
              range={matchRange(search, t.label)}
              onSelect={() => {
                setConnecting(null);
                onSelect(selected === t.id ? null : t.id);
              }}
            />
          ))}
          {catalogue.data.targets.some((t) => t.id === "custom") ? (
            <CustomTile onSelect={onAddCustom} />
          ) : null}
        </div>
      )}
      {target ? (
        <section aria-label={`Ways to connect ${target.label}`} className="mt-2 flex flex-col gap-2">
          <h3 className="font-display text-body font-semibold">Connect {target.label}</h3>
          {target.routes.length === 0 ? (
            <p className="text-ui text-ink-muted">No way to connect {target.label} yet.</p>
          ) : (
            <ul className="flex flex-col gap-1 rounded-md bg-well p-1 [&_.bg-well]:!bg-sheet">
              {target.routes.map((r) => (
                <RouteCard
                  key={r.id}
                  spaceId={spaceId}
                  target={target}
                  route={r}
                  open={openRoutes[r.id] === true}
                  onToggle={() => setOpenRoutes((o) => ({ ...o, [r.id]: !o[r.id] }))}
                  connecting={connecting === r.id}
                  onConnect={() => setConnecting(r.id)}
                  onCancel={() => setConnecting(null)}
                  onConnected={(c) => {
                    setConnecting(null);
                    onConnected(c);
                  }}
                  mayConnectSpace={mayConnectSpace}
                  mayConnectPerson={mayConnectPerson}
                  existing={connections.filter((c) => c.target === target.id && c.route === r.id).length}
                />
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}
