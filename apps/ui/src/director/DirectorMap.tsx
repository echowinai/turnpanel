import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  BookOpenIcon,
  BuildingOffice2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CommandLineIcon,
  CubeIcon,
  ExclamationCircleIcon,
  MagnifyingGlassIcon,
  ServerStackIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import type { Space as DirectorySpace, directorTools } from "@turnpanel/api";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { Loaded } from "../design/kit";
import { splashStyle, swatchFor, TILE_TINT } from "../design/splash";
import { SpaceGlyph } from "../rail/SpaceTile";

type Space = directorTools.OverviewSpace;
type Kind = directorTools.OverviewKind;
const labels: Record<Kind, string> = {
  jobs: "Jobs",
  services: "Services",
  apps: "Apps",
  automations: "Automations",
  skills: "Skills",
};
const routes: Record<Kind, string> = {
  jobs: "jobs",
  services: "automations?view=services",
  apps: "apps",
  automations: "automations",
  skills: "skills",
};
const attention = new Set([
  "failed",
  "invalid",
  "unhealthy",
  "interrupted",
  "paused_usage_limit",
  "needs_consent",
  "waiting",
  "unreviewed",
]);
function resourcePath(space: string, r: Space["resources"][number]) {
  const id = encodeURIComponent(r.id);
  const path =
    r.kind === "skills"
      ? `skills?skill=${id}`
      : r.kind === "services"
        ? `automations/services/${id}`
        : `${routes[r.kind]}/${id}`;
  return `/spaces/${space}/${path}`;
}

const icons = {
  jobs: CommandLineIcon,
  services: ServerStackIcon,
  apps: Squares2X2Icon,
  automations: BoltIcon,
  skills: BookOpenIcon,
};
const colors = {
  jobs: "azure",
  services: "mint",
  apps: "violet",
  automations: "amber",
  skills: "coral",
} as const;
const kinds = Object.keys(labels) as Kind[];
const toolbarButton =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-10";

function Status({ value }: { value: string }) {
  const warn = attention.has(value);
  const live = ["running", "installed", "active", "healthy"].includes(value);
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 text-micro ${warn ? "text-warning-ink" : "text-ink-muted"}`}
    >
      {warn ? (
        <ExclamationCircleIcon className="size-3.5" />
      ) : (
        <span className={`size-1.5 rounded-full ${live ? "bg-accent" : "bg-ink-subtle"}`} />
      )}
      {value.replaceAll("_", " ")}
    </span>
  );
}

function Glyph({ info }: { info: DirectorySpace | undefined }) {
  return info ? (
    <SpaceGlyph space={info} size="sm" className="!size-9 !rounded-lg" />
  ) : (
    <span
      className="grid size-9 shrink-0 place-items-center rounded-lg text-splash-ink"
      style={{ background: TILE_TINT }}
    >
      <CubeIcon className="size-5" />
    </span>
  );
}

function filterSpace(space: Space, term: string, issues: boolean) {
  const match = space.name.toLowerCase().includes(term);
  const matches = (kind: Kind) => match || kind.includes(term);
  const resources = space.resources.filter(
    (r) =>
      (matches(r.kind) ||
        [r.name, r.detail, r.status.replaceAll("_", " ")].join(" ").toLowerCase().includes(term)) &&
      (!issues || attention.has(r.status)),
  );
  const unavailable = space.unavailable.filter(matches);
  const more = space.more.filter(
    (kind) => resources.some((r) => r.kind === kind) || (!issues && matches(kind)),
  );
  if (!resources.length && !unavailable.length && !more.length && (!match || issues)) return [];
  return [{ ...space, resources, unavailable, more }];
}

function SpaceContents({
  space,
  filtered,
  focus,
}: {
  space: Space;
  filtered: boolean;
  focus: Kind | undefined;
}) {
  const grouped = Object.groupBy(space.resources, (r) => r.kind);
  const [folds, setFolds] = useState<Partial<Record<Kind, boolean>>>({});
  const [expanded, setExpanded] = useState<Partial<Record<Kind, boolean>>>({});
  const groups = kinds.filter(
    (kind) => grouped[kind] || space.unavailable.includes(kind) || space.more.includes(kind),
  );
  if (focus && groups.includes(focus)) groups.unshift(...groups.splice(groups.indexOf(focus), 1));
  if (!groups.length)
    return <p className="p-6 text-center text-ui text-ink-muted">No resources in this space</p>;
  return (
    <div className="grid items-start gap-3 p-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))]">
      {groups.map((kind) => {
        const Icon = icons[kind];
        const items = grouped[kind] ?? [];
        const open = !(folds[kind] ?? (focus !== undefined && focus !== kind));
        const unavailable = space.unavailable.includes(kind);
        const more = space.more.includes(kind);
        const path = `/spaces/${space.id}/${kind === "jobs" ? "jobs/all" : routes[kind]}`;
        const all = filtered || focus === kind || expanded[kind];
        const visible = all ? items : items.slice(0, 5);
        return (
          <section
            key={kind}
            aria-label={labels[kind]}
            style={splashStyle(colors[kind])}
            className="min-w-0 rounded-lg border border-line bg-sheet"
          >
            <div className="flex items-center gap-1 px-2">
              <button
                type="button"
                disabled={unavailable}
                aria-expanded={unavailable ? undefined : open}
                onClick={() => setFolds((old) => ({ ...old, [kind]: open }))}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-ui font-medium enabled:hover:text-splash-ink"
              >
                <span
                  className="grid size-7 shrink-0 place-items-center rounded-md text-splash-ink"
                  style={{ background: TILE_TINT }}
                >
                  <Icon className="size-4" />
                </span>
                {labels[kind]}
                {unavailable ? (
                  <span className="text-micro text-warning-ink">Unavailable</span>
                ) : (
                  <>
                    <span className="text-micro tabular-nums text-ink-muted">
                      {items.length}
                      {more ? "+" : ""}
                    </span>
                    <ChevronDownIcon
                      className={`ml-auto size-3.5 text-ink-subtle ${open ? "" : "-rotate-90"}`}
                    />
                  </>
                )}
              </button>
              <Link
                to={path}
                aria-label={`Open all ${labels[kind].toLowerCase()}`}
                title={`Open all ${labels[kind].toLowerCase()}`}
                className={toolbarButton}
              >
                <ArrowTopRightOnSquareIcon className="size-4" />
              </Link>
            </div>
            {open && !unavailable && (
              <div className="pb-2 pl-6 pr-2">
                {visible.map((r) => (
                  <div
                    key={r.id}
                    className="relative pl-4 before:absolute before:left-0 before:top-0 before:h-full before:border-l before:border-splash/40 last:before:h-1/2 after:absolute after:left-0 after:top-1/2 after:w-3 after:border-t after:border-splash/40"
                  >
                    <Link
                      className="flex min-h-10 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 text-ui hover:bg-wash hover:text-splash-ink"
                      to={resourcePath(space.id, r)}
                      title={r.name}
                    >
                      <span className="min-w-0 flex-auto basis-24 [overflow-wrap:anywhere]">
                        {r.name}
                        {r.detail && <span className="block text-micro text-ink-muted">{r.detail}</span>}
                      </span>
                      <Status value={r.status} />
                    </Link>
                  </div>
                ))}
                {!filtered && focus !== kind && items.length > 5 && (
                  <button
                    type="button"
                    className="px-2 py-1 text-micro text-link"
                    onClick={() => setExpanded((old) => ({ ...old, [kind]: !all }))}
                  >
                    {all ? "Show fewer" : `Show ${items.length - 5} more`}
                  </button>
                )}
                {more && (
                  <Link to={path} className="block px-2 py-1 text-micro text-link">
                    View all {labels[kind].toLowerCase()} ↗
                  </Link>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Organization({
  spaces,
  info,
  search,
  compact,
  select,
}: {
  spaces: Space[];
  info: Map<string, DirectorySpace>;
  search: boolean;
  compact: boolean;
  select: (id: string, kind?: Kind) => void;
}) {
  const totals = Object.groupBy(
    spaces.flatMap((space) => space.resources),
    (r) => r.kind,
  );
  const unavailable = spaces.reduce((n, s) => n + s.unavailable.length, 0);
  const rows = spaces.flatMap((space) =>
    space.resources.filter((r) => search || attention.has(r.status)).map((resource) => ({ space, resource })),
  );
  const [showAll, setShowAll] = useState(false);
  return (
    <div className="min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
      <header className="flex flex-wrap items-center gap-2 py-4">
        <BuildingOffice2Icon className="size-5 text-splash-ink" />
        <h2 className="text-body font-semibold">Organization</h2>
        <span className="text-micro text-ink-muted">
          {spaces.length} {spaces.length === 1 ? "space" : "spaces"}
        </span>
        {unavailable > 0 && (
          <span className="ml-auto text-micro text-warning-ink">
            {unavailable} {unavailable === 1 ? "group" : "groups"} unavailable
          </span>
        )}
      </header>
      <table aria-label="Resources by space" className="w-full table-fixed text-center text-ui tabular-nums">
        <thead>
          <tr className="text-micro text-ink-muted">
            <th scope="col" className={`text-left font-medium ${compact ? "w-[41%]" : "w-[29%]"}`}>
              Space
            </th>
            {kinds.map((kind) => {
              const Icon = icons[kind];
              return (
                <th
                  key={kind}
                  scope="col"
                  title={labels[kind]}
                  className="pb-2 font-medium"
                  style={splashStyle(colors[kind])}
                >
                  <Icon className="mx-auto size-4 text-splash-ink" />
                  <span className={compact ? "sr-only" : "mt-1 block"}>{labels[kind]}</span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {spaces.map((space) => {
            const grouped = Object.groupBy(space.resources, (r) => r.kind);
            return (
              <tr key={space.id} className="border-t border-line hover:bg-wash">
                <th scope="row" className="text-left font-medium">
                  <button
                    type="button"
                    data-space={space.id}
                    aria-label={`Explore ${space.name}`}
                    onClick={() => select(space.id)}
                    style={splashStyle(swatchFor(space.id))}
                    className="flex min-h-14 w-full items-center gap-2 py-2 text-left hover:text-splash-ink"
                  >
                    <Glyph info={info.get(space.id)} />
                    <span className="flex min-w-0 flex-col">
                      <span className="[overflow-wrap:anywhere]">{space.name}</span>
                      <Status value={space.status} />
                    </span>
                  </button>
                </th>
                {kinds.map((kind) => {
                  const count = grouped[kind]?.length ?? 0;
                  const unknown = space.unavailable.includes(kind);
                  const more = space.more.includes(kind);
                  const label = `${space.name} · ${labels[kind]} · ${unknown ? "Unavailable" : count + (more ? "+" : "")}`;
                  return (
                    <td key={kind} style={splashStyle(colors[kind])}>
                      {unknown || count || more ? (
                        <button
                          type="button"
                          title={label}
                          aria-label={label}
                          className="min-h-10 w-full rounded-md hover:bg-wash hover:text-splash-ink"
                          onClick={() => select(space.id, kind)}
                        >
                          {unknown ? (
                            <ExclamationCircleIcon className="mx-auto size-4 text-warning-ink" />
                          ) : (
                            `${count}${more ? "+" : ""}`
                          )}
                        </button>
                      ) : (
                        <span className="text-ink-subtle">0</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="border-y border-line bg-sheet font-semibold">
            <th scope="row" className="h-10 pl-2 text-left">
              Total
            </th>
            {kinds.map((kind) => {
              const count = totals[kind]?.length ?? 0;
              const partial = spaces.some((s) => s.more.includes(kind) || s.unavailable.includes(kind));
              return (
                <td key={kind}>
                  {partial && !count ? <span title="Unknown">?</span> : `${count}${partial ? "+" : ""}`}
                </td>
              );
            })}
          </tr>
        </tfoot>
      </table>
      <section className="mt-5">
        <h3 className="flex items-center gap-2 pb-2 text-ui font-semibold">
          {search ? "Search results" : "Needs attention"}
          <span className="text-micro font-normal text-ink-muted">{rows.length}</span>
        </h3>
        {rows.length === 0 && (
          <p className="text-ui text-ink-muted">{search ? "No matching resources" : "No reported issues"}</p>
        )}
        {(showAll ? rows : rows.slice(0, 10)).map(({ space, resource: r }) => {
          const Icon = icons[r.kind];
          return (
            <Link
              key={JSON.stringify([space.id, r.kind, r.id])}
              to={resourcePath(space.id, r)}
              className="flex items-center gap-2.5 border-t border-line py-2 hover:bg-wash"
              style={splashStyle(colors[r.kind])}
            >
              <span
                className="grid size-8 shrink-0 place-items-center rounded-md text-splash-ink"
                style={{ background: TILE_TINT }}
              >
                <Icon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-ui font-medium [overflow-wrap:anywhere]">{r.name}</span>
                <span className="block truncate text-micro text-ink-muted">
                  {space.name} · {labels[r.kind]}
                </span>
              </span>
              <Status value={r.status} />
              <ChevronRightIcon className="size-3.5 shrink-0 text-ink-subtle" />
            </Link>
          );
        })}
        {rows.length > 10 && (
          <button type="button" className="py-2 text-ui text-link" onClick={() => setShowAll(!showAll)}>
            {showAll ? "Show fewer" : `Show all ${rows.length}`}
          </button>
        )}
      </section>
    </div>
  );
}

export function DirectorMap() {
  const query = useTool(
    "director.overview",
    { limit: 100 },
    { staleTime: 30000, refetchInterval: 60000, retry: false },
  );
  const directory = useTool("spaces.list", {}, { staleTime: 60000 });
  const panel = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  const wide = width >= 660;
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setWidth(el.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const [search, setSearch] = useState("");
  const [issues, setIssues] = useState(false);
  const [selected, setSelected] = useState<string>();
  const term = search.trim().toLowerCase();
  const filtered = !!term || issues;
  const spaces = (query.data?.spaces ?? []).flatMap((s) => filterSpace(s, term, issues));
  const current = spaces.find((s) => s.id === selected);
  const [focus, setFocus] = useState<Kind>();
  const info = new Map(directory.data?.items.map((s) => [s.id, s]));
  const back = useRef<HTMLButtonElement>(null);
  function select(id: string, kind?: Kind) {
    setSelected(id);
    setFocus(kind);
    requestAnimationFrame(() => back.current?.focus());
  }
  function goBack() {
    setSelected(undefined);
    requestAnimationFrame(() =>
      Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("button[data-space]") ?? [])
        .find((button) => button.dataset.space === selected)
        ?.focus(),
    );
  }
  return (
    <div ref={panel} className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line p-2">
        <label className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-well px-2 focus-within:ring-1 focus-within:ring-splash">
          <MagnifyingGlassIcon className="size-4 shrink-0 text-ink-subtle" />
          <input
            type="search"
            aria-label="Search organization"
            className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-ink-subtle"
            placeholder="Find a space or resource"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setSelected(undefined);
            }}
          />
        </label>
        <button
          type="button"
          className={`${toolbarButton} ${issues ? "bg-warning/15 !text-warning-ink" : ""}`}
          title="Needs attention"
          aria-label="Needs attention"
          aria-pressed={issues}
          onClick={() => {
            setIssues(!issues);
            setSelected(undefined);
          }}
        >
          <ExclamationCircleIcon className="size-5" />
        </button>
        <button
          type="button"
          className={toolbarButton}
          title="Refresh map"
          aria-label="Refresh map"
          disabled={query.isFetching}
          onClick={() => {
            void query.refetch();
            void directory.refetch();
          }}
        >
          <ArrowPathIcon className={`size-4 ${query.isFetching ? "animate-spin" : ""}`} />
        </button>
      </div>
      <Loaded query={query} label="Mapping spaces">
        {() =>
          !spaces.length ? (
            <div className="m-auto p-6 text-center text-ui text-ink-muted">
              {filtered ? "No matching spaces" : "No spaces available"}
              {filtered && (
                <button
                  type="button"
                  className="mx-auto mt-2 block text-link"
                  onClick={() => {
                    setSearch("");
                    setIssues(false);
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          ) : !current ? (
            <Organization
              key={JSON.stringify([term, issues])}
              spaces={spaces}
              info={info}
              search={!!term}
              compact={width < 610}
              select={select}
            />
          ) : (
            <div className="flex min-h-0 flex-1">
              {wide && (
                <nav
                  aria-label="Organization spaces"
                  className="min-h-0 w-56 shrink-0 overflow-y-auto overscroll-contain border-r border-line p-2"
                >
                  <h2 className="p-2 text-ui font-semibold">Spaces</h2>
                  <div className="flex flex-col gap-1">
                    {spaces.map((space) => {
                      const active = current?.id === space.id;
                      return (
                        <button
                          key={space.id}
                          type="button"
                          aria-current={active ? "true" : undefined}
                          onClick={() => select(space.id)}
                          style={{
                            ...splashStyle(swatchFor(space.id)),
                            ...(active ? { background: TILE_TINT } : {}),
                          }}
                          className="min-w-0 rounded-lg p-2 text-left hover:bg-wash"
                        >
                          <span className="flex items-center gap-2">
                            <Glyph info={info.get(space.id)} />
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="[overflow-wrap:anywhere] text-ui font-medium">
                                {space.name}
                              </span>
                              <Status value={space.status} />
                            </span>
                            <ChevronRightIcon className="size-4 shrink-0 text-ink-subtle" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </nav>
              )}
              <div
                key={current.id}
                className="flex min-w-0 flex-1 flex-col"
                style={splashStyle(swatchFor(current.id))}
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-line p-3">
                  <button
                    type="button"
                    ref={back}
                    onClick={goBack}
                    className="inline-flex items-center gap-1 rounded-md p-1 text-ui text-ink-muted hover:bg-wash"
                  >
                    <ArrowLeftIcon className="size-4" />
                    Organization
                  </button>
                  <ChevronRightIcon className="size-3.5 shrink-0 text-ink-subtle" />
                  <Glyph info={info.get(current.id)} />
                  <Link
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 text-ui font-semibold hover:text-splash-ink"
                    title={`Open ${current.name}`}
                    to={`/spaces/${current.id}`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{current.name}</span>
                      <Status value={current.status} />
                    </span>
                    <ArrowTopRightOnSquareIcon className="size-4 shrink-0 text-ink-muted" />
                  </Link>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  <SpaceContents
                    focus={focus}
                    key={JSON.stringify([term, issues, focus])}
                    space={current}
                    filtered={filtered}
                  />
                </div>
              </div>
            </div>
          )
        }
      </Loaded>
    </div>
  );
}
