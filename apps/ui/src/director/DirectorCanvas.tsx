import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { DirectorStatus, DirectorWorkItem, Space } from "@turnpanel/api";
import { useCallback, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { AppIcon } from "../apps/AppIcon";
import { field, IconButton } from "../design/button";
import { pluralise } from "../design/format";
import { ErrorBlock } from "../design/kit";
import { splashStyle, swatchFor, TILE_TINT } from "../design/splash";
import { SpaceGlyph } from "../rail/SpaceTile";
import {
  buildCampusSceneData,
  type ContainedAsset,
  type SkillBadge,
  type SpaceRoomNode,
  type TopologyFilter,
  type TopologySignal,
} from "./topology-data";
import { humanizeStatus, type InspectTarget, type OverviewKind, type OverviewSpace } from "./useDirectorData";

export interface DirectorCanvasProps {
  status: DirectorStatus;
  spaces: Space[];
  workItems: DirectorWorkItem[];
  overviewSpaces: OverviewSpace[];
  loading: boolean;
  fetching: boolean;
  error: Error | null;
  onRefresh: () => void;
  selectedTarget: InspectTarget | null;
  onInspect: (target: InspectTarget) => void;
}

type NonNominalRow =
  | { key: string; kind: "asset"; asset: ContainedAsset }
  | { key: string; kind: "skill"; skill: SkillBadge; spaceId: string; spaceName: string };

interface SubsystemCell {
  kind: OverviewKind;
  label: string;
  compactLabel: string;
  wideLabel: string;
  value: string;
  empty: boolean;
  signal: TopologySignal;
  tooltip: string;
}

const MAX_INLINE_ISSUES = 4;

function signalDotClass(signal: TopologySignal, pulse = false): string {
  if (signal === "error") return "bg-error";
  if (signal === "attention") return "bg-warning";
  if (signal === "active") return pulse ? "bg-accent live-dot" : "bg-accent";
  return "bg-ink-subtle";
}

function cellValueTone(signal: TopologySignal, empty: boolean): string {
  if (signal === "error") return "text-error-ink";
  if (signal === "attention") return "text-warning-ink";
  return empty ? "text-ink-subtle/60" : "text-ink";
}

function kindWord(kind: ContainedAsset["kind"]): string {
  if (kind === "service") return "Service";
  if (kind === "automation") return "Automation";
  if (kind === "job") return "Job";
  return "App";
}

/**
 * Director Systems Overview (Prism Substrate Subsystem Matrix Cards):
 * - Quiet system health summary line directly on the sheet (no boxed banners or red borders)
 * - Clean, flat-surface Space cards (`bg-well`) with a borderless 5-column subsystem readout
 *   (Apps, unarchived Jobs, Services, Auto, Skills), flat non-nominal issue rows (only when
 *   something needs attention), and lightweight 1-click App links.
 */
export function DirectorCanvas({
  status,
  spaces,
  workItems,
  overviewSpaces,
  loading,
  fetching,
  error,
  onRefresh,
  selectedTarget,
  onInspect,
}: DirectorCanvasProps) {
  const [filter, setFilter] = useState<TopologyFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const scene = useMemo(
    () => buildCampusSceneData(overviewSpaces, workItems, spaces, status.serviceReviews ?? []),
    [overviewSpaces, workItems, spaces, status.serviceReviews],
  );

  const { nodes: allNodes, summary } = scene;

  const visibleNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allNodes.filter((n) => {
      if (filter === "active" && n.signal !== "active" && n.runningJobs === 0 && n.runningServices === 0)
        return false;
      if (filter === "issues" && n.signal !== "error" && n.signal !== "attention") return false;
      if (q) {
        const hay = [
          n.name,
          n.emoji ?? "",
          ...n.satellites.map((s) => `${s.label} ${s.status} ${s.detail ?? ""}`),
          ...n.brokenSkills.map((s) => s.name),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allNodes, filter, search]);

  const inspectAsset = useCallback(
    (asset: ContainedAsset) => {
      if (asset.kind === "job") {
        onInspect({
          kind: "job",
          spaceId: asset.spaceId,
          spaceName: asset.spaceName,
          jobId: asset.id,
          title: asset.label,
        });
      } else if (asset.kind === "service") {
        onInspect({
          kind: "service",
          spaceId: asset.spaceId,
          spaceName: asset.spaceName,
          serviceId: asset.id,
          name: asset.label,
        });
      } else if (asset.kind === "automation") {
        onInspect({
          kind: "automation",
          spaceId: asset.spaceId,
          spaceName: asset.spaceName,
          automationId: asset.id,
          name: asset.label,
        });
      } else {
        onInspect({
          kind: "space",
          spaceId: asset.spaceId,
          spaceName: asset.spaceName,
        });
      }
    },
    [onInspect],
  );

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center bg-sheet p-8">
        <ErrorBlock error={error} onRetry={onRefresh} />
      </div>
    );
  }

  const failingUnits = summary.servicesUnhealthy + summary.automationsFailing;
  const orgNonNominal = summary.nonNominalTotal;
  const orgSignal: TopologySignal =
    failingUnits > 0 || allNodes.some((n) => n.signal === "error")
      ? "error"
      : orgNonNominal > 0
        ? "attention"
        : summary.runningJobs > 0 || summary.servicesRunning > 0
          ? "active"
          : "idle";

  const summaryStats: string[] = [];
  if (summary.servicesTotal > 0)
    summaryStats.push(`${summary.servicesRunning}/${summary.servicesTotal} services`);
  if (summary.openJobsTotal > 0) summaryStats.push(`${summary.openJobsTotal} open jobs`);
  if (summary.automationsTotal > 0) summaryStats.push(`${summary.automationsTotal} auto`);
  if (summary.appsTotal > 0) summaryStats.push(`${summary.appsTotal} apps`);

  return (
    <section
      aria-label="Director spatial operations map"
      className="@container relative flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain bg-sheet"
    >
      <div className="mx-auto flex w-full max-w-[1280px] flex-1 flex-col gap-3 px-4 pt-3.5 pb-16 sm:px-5">
        {/* Toolbar: filter segmented control + collapsible search & refresh */}
        <div className="flex flex-wrap items-center gap-2">
          <fieldset className="m-0 inline-flex items-center gap-0.5 rounded-sm bg-well p-0.5">
            <legend className="sr-only">Filter topology</legend>
            {(
              [
                { id: "all", label: `All ${allNodes.length}` },
                { id: "active", label: `Active ${summary.spacesActive}` },
                { id: "issues", label: `Issues ${summary.spacesWithIssues}` },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={filter === opt.id}
                onClick={() => setFilter(opt.id)}
                className={`rounded-xs px-2.5 py-1 text-micro font-medium transition-colors duration-[140ms] ${
                  filter === opt.id ? "bg-sheet text-ink" : "text-ink-muted hover:text-ink"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </fieldset>

          <div className="ml-auto flex items-center gap-1">
            <IconButton
              label="Search systems"
              aria-pressed={searchOpen || search.length > 0}
              onClick={() => {
                if (searchOpen && !search) {
                  setSearchOpen(false);
                } else {
                  setSearchOpen(true);
                  requestAnimationFrame(() => searchInputRef.current?.focus());
                }
              }}
              className={`!size-8 coarse:!size-10 ${searchOpen || search ? "bg-well text-ink" : ""}`}
            >
              <MagnifyingGlassIcon aria-hidden="true" className="size-4" />
            </IconButton>

            <IconButton
              label="Refresh systems"
              onClick={onRefresh}
              disabled={fetching}
              className="!size-8 coarse:!size-10"
            >
              <ArrowPathIcon aria-hidden="true" className={`size-4 ${fetching ? "animate-spin" : ""}`} />
            </IconButton>
          </div>
        </div>

        {/* Collapsible search input */}
        {searchOpen || search.length > 0 ? (
          <div className="relative flex items-center">
            <MagnifyingGlassIcon
              aria-hidden="true"
              className="pointer-events-none absolute left-3 size-4 text-ink-subtle"
            />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Filter spaces"
              placeholder="Filter spaces, services, apps or automations…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setSearch("");
                  setSearchOpen(false);
                }
              }}
              className={`${field} !h-8 !pr-8 !pl-9 !text-ui coarse:!h-11`}
            />
            {search ? (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => {
                  setSearch("");
                  setSearchOpen(false);
                }}
                className="absolute right-2 inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
              >
                <XMarkIcon aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Quiet inline System Health telemetry line (no boxed banner) */}
        <output
          aria-label="Operations telemetry"
          className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-0.5 text-micro"
        >
          <span className="inline-flex items-center gap-2 font-medium">
            <span
              aria-hidden="true"
              className={`size-1.5 shrink-0 rounded-full ${
                orgSignal === "idle" ? "bg-accent" : signalDotClass(orgSignal, orgSignal === "active")
              }`}
            />
            {orgNonNominal === 0 ? (
              <span className="text-ink-muted">All systems nominal</span>
            ) : (
              <span className={orgSignal === "error" ? "text-error-ink" : "text-warning-ink"}>
                {orgNonNominal} non-nominal
                {summary.spacesWithIssues > 0 ? ` in ${pluralise(summary.spacesWithIssues, "space")}` : ""}
                {failingUnits > 0 ? ` (${failingUnits} failing)` : ""}
              </span>
            )}
          </span>

          {summaryStats.length > 0 ? (
            <span className="font-mono tabular-nums text-ink-subtle">{summaryStats.join(" · ")}</span>
          ) : null}
        </output>

        {/* Space Subsystem Matrix Grid */}
        {loading && allNodes.length === 0 ? (
          <div className="grid grid-cols-1 gap-3 @[760px]:grid-cols-2 @[1160px]:grid-cols-3">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="flex flex-col gap-3 rounded-md bg-well p-4">
                <div className="flex items-center gap-2.5">
                  <span className="skeleton size-7 rounded-sm" />
                  <span className="skeleton h-4 w-28" />
                  <span className="skeleton ml-auto h-3.5 w-14" />
                </div>
                <div className="grid grid-cols-5 gap-2">
                  {[0, 1, 2, 3, 4].map((c) => (
                    <div key={c} className="flex flex-col gap-1.5 py-1">
                      <span className="skeleton h-4 w-8" />
                      <span className="skeleton h-3 w-10" />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : visibleNodes.length === 0 ? (
          <div className="rounded-md bg-well px-6 py-10 text-center">
            <p className="text-ui font-medium text-ink">No matching spaces</p>
            <p className="mt-1 text-micro text-ink-muted">
              {filter !== "all" || search
                ? "Clear the filter to see all spaces and systems."
                : "Spaces and their systems appear here once created."}
            </p>
            {filter !== "all" || search ? (
              <button
                type="button"
                onClick={() => {
                  setFilter("all");
                  setSearch("");
                  setSearchOpen(false);
                }}
                className="mt-3 rounded-sm bg-sheet px-3 py-1.5 text-micro font-medium text-ink hover:bg-wash"
              >
                Clear filter
              </button>
            ) : null}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 @[760px]:grid-cols-2 @[1160px]:grid-cols-3">
            {visibleNodes.map((node) => (
              <SpaceMatrixCard
                key={node.id}
                node={node}
                selected={selectedTarget?.kind === "space" && selectedTarget.spaceId === node.id}
                onInspectSpace={(focusKind) =>
                  onInspect({
                    kind: "space",
                    spaceId: node.id,
                    spaceName: node.name,
                    ...(focusKind ? { focusKind } : {}),
                  })
                }
                onInspectAsset={inspectAsset}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function buildSubsystemCells(node: SpaceRoomNode): SubsystemCell[] {
  const hasMore = (k: OverviewKind) => node.more.includes(k);
  const plus = (k: OverviewKind) => (hasMore(k) ? "+" : "");

  const appsSignal: TopologySignal = node.brokenApps > 0 ? "error" : "idle";
  const jobsSignal: TopologySignal =
    node.failingJobs > 0
      ? "error"
      : node.waitingJobs > 0
        ? "attention"
        : node.runningJobs > 0
          ? "active"
          : "idle";
  const servicesSignal: TopologySignal = node.services.some((s) => s.signal === "error")
    ? "error"
    : node.services.some((s) => s.signal === "attention")
      ? "attention"
      : node.runningServices > 0
        ? "active"
        : "idle";
  const autoSignal: TopologySignal = node.automations.some((a) => a.signal === "error")
    ? "error"
    : node.automations.some((a) => a.signal === "attention")
      ? "attention"
      : node.automations.some((a) => a.signal === "active")
        ? "active"
        : "idle";
  const skillsSignal: TopologySignal = node.brokenSkills.some((s) => !s.unreviewed)
    ? "error"
    : node.brokenSkills.length > 0
      ? "attention"
      : "idle";

  return [
    {
      kind: "apps",
      label: "Apps",
      compactLabel: "Apps",
      wideLabel: "Apps",
      value: `${node.appsCount}${plus("apps")}`,
      empty: node.appsCount === 0,
      signal: appsSignal,
      tooltip:
        node.brokenApps > 0
          ? `Apps: ${node.appsCount} installed, ${node.brokenApps} with issues`
          : `Apps: ${node.appsCount} installed`,
    },
    {
      kind: "jobs",
      label: "Open jobs",
      compactLabel: "Jobs",
      wideLabel: "Jobs",
      value: `${node.openJobsCount}${plus("jobs")}`,
      empty: node.openJobsCount === 0,
      signal: jobsSignal,
      tooltip: `Jobs: ${node.openJobsCount}${plus("jobs")} unarchived${
        node.runningJobs > 0 ? `, ${node.runningJobs} running` : ""
      }${node.waitingJobs > 0 ? `, ${node.waitingJobs} waiting` : ""}${
        node.failingJobs > 0 ? `, ${node.failingJobs} failed` : ""
      }`,
    },
    {
      kind: "services",
      label: "Services",
      compactLabel: "Svc",
      wideLabel: "Services",
      value: node.totalServices > 0 ? `${node.runningServices}/${node.totalServices}` : "0",
      empty: node.totalServices === 0,
      signal: servicesSignal,
      tooltip:
        node.totalServices === 0
          ? "Services: none"
          : `Services: ${node.runningServices} running of ${node.totalServices}${
              node.nonNominalServices > 0 ? `, ${node.nonNominalServices} non-nominal` : ""
            }`,
    },
    {
      kind: "automations",
      label: "Automations",
      compactLabel: "Auto",
      wideLabel: "Auto",
      value: `${node.totalAutomations}${plus("automations")}`,
      empty: node.totalAutomations === 0,
      signal: autoSignal,
      tooltip:
        node.totalAutomations === 0
          ? "Automations: none"
          : `Automations: ${node.totalAutomations}${plus("automations")} configured${
              node.failingAutomations > 0 ? `, ${node.failingAutomations} failing` : ""
            }`,
    },
    {
      kind: "skills",
      label: "Skills",
      compactLabel: "Skills",
      wideLabel: "Skills",
      value: `${node.skillsCount}${plus("skills")}`,
      empty: node.skillsCount === 0,
      signal: skillsSignal,
      tooltip:
        node.brokenSkills.length > 0
          ? `Skills: ${node.skillsCount}${plus("skills")} (${node.brokenSkills.length} need review)`
          : `Skills: ${node.skillsCount}${plus("skills")}`,
    },
  ];
}

function collectNonNominalRows(node: SpaceRoomNode): NonNominalRow[] {
  const rows: NonNominalRow[] = [];
  for (const asset of node.satellites) {
    if (asset.signal === "error" || asset.signal === "attention") {
      rows.push({ key: asset.key, kind: "asset", asset });
    }
  }
  for (const skill of node.brokenSkills) {
    rows.push({
      key: `skill:${skill.id}`,
      kind: "skill",
      skill,
      spaceId: node.id,
      spaceName: node.name,
    });
  }
  return rows;
}

function SpaceMatrixCard({
  node,
  selected,
  onInspectSpace,
  onInspectAsset,
}: {
  node: SpaceRoomNode;
  selected: boolean;
  onInspectSpace: (focusKind?: OverviewKind) => void;
  onInspectAsset: (asset: ContainedAsset) => void;
}) {
  const swatch = swatchFor(node.id);
  const cells = buildSubsystemCells(node);
  const nonNominalRows = collectNonNominalRows(node);
  const shownIssues = nonNominalRows.slice(0, MAX_INLINE_ISSUES);
  const hiddenIssueCount = Math.max(0, nonNominalRows.length - shownIssues.length);
  const isNominal = node.signal !== "error" && node.signal !== "attention" && nonNominalRows.length === 0;

  return (
    <article
      className={`group/card flex h-full min-w-0 flex-col gap-3 rounded-md bg-well p-4 transition-colors duration-[140ms] ${
        selected ? "ring-1 ring-inset ring-splash" : ""
      }`}
    >
      {/* 1. Header: Space glyph + name + quiet status + hover-revealed open link */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onInspectSpace()}
          aria-label={`Inspect ${node.name}`}
          className="-ml-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-sm px-1 py-0.5 text-left transition-colors duration-[140ms] hover:bg-wash"
        >
          <span
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-splash-ink"
            style={{ ...splashStyle(swatch), background: TILE_TINT }}
          >
            {node.info ? (
              <SpaceGlyph space={node.info} />
            ) : (
              <span className="font-display text-ui font-semibold">
                {node.emoji || node.name.charAt(0).toUpperCase()}
              </span>
            )}
          </span>
          <span className="min-w-0 flex-1 truncate font-display text-body font-semibold text-ink">
            {node.name}
          </span>
        </button>

        {isNominal ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-micro text-ink-subtle">
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${
                node.signal === "active" ? "bg-accent live-dot" : "bg-accent/65"
              }`}
            />
            <span>{node.signal === "active" ? "Active" : "Nominal"}</span>
          </span>
        ) : (
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 text-micro font-medium tabular-nums ${
              node.signal === "error" ? "text-error-ink" : "text-warning-ink"
            }`}
          >
            <span aria-hidden="true" className={`size-1.5 rounded-full ${signalDotClass(node.signal)}`} />
            {node.failingCount > 0
              ? `${node.failingCount} failing`
              : node.waitingJobs > 0
                ? `${node.waitingJobs} waiting`
                : `${nonNominalRows.length} ${nonNominalRows.length === 1 ? "issue" : "issues"}`}
          </span>
        )}

        <Link
          to={`/spaces/${node.id}`}
          aria-label={`Open ${node.name}`}
          title={`Open ${node.name}`}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-subtle opacity-0 transition-opacity duration-[140ms] hover:bg-wash hover:text-ink focus-visible:opacity-100 group-hover/card:opacity-100 [@media(hover:none)]:opacity-100"
        >
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
        </Link>
      </div>

      {/* 2. Flat 5-Column Subsystem Strip directly on the card surface (zero dark inset boxes) */}
      <div className="grid grid-cols-5 gap-1">
        {cells.map((cell) => (
          <button
            key={cell.kind}
            type="button"
            onClick={() => onInspectSpace(cell.kind)}
            title={cell.tooltip}
            aria-label={`${node.name} ${cell.label}: ${cell.value}`}
            className="-mx-0.5 flex min-w-0 flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left transition-colors duration-[140ms] hover:bg-wash"
          >
            <span className="flex items-center gap-1.5">
              <span
                className={`truncate font-mono text-body font-medium leading-tight tabular-nums ${cellValueTone(cell.signal, cell.empty)}`}
              >
                {cell.value}
              </span>
              {cell.signal !== "idle" ? (
                <span
                  aria-hidden="true"
                  className={`size-1.5 shrink-0 rounded-full ${signalDotClass(cell.signal, cell.signal === "active")}`}
                />
              ) : null}
            </span>
            <span className="truncate text-micro leading-tight text-ink-subtle">
              {cell.compactLabel === cell.wideLabel ? (
                cell.compactLabel
              ) : (
                <>
                  <span className="@[420px]:hidden">{cell.compactLabel}</span>
                  <span className="hidden @[420px]:inline">{cell.wideLabel}</span>
                </>
              )}
            </span>
          </button>
        ))}
      </div>

      {/* 3. Flat Non-Nominal Rows (omitted entirely on nominal Spaces) */}
      {shownIssues.length > 0 ? (
        <div className="flex flex-col gap-0.5 border-t border-line/50 pt-2.5">
          {shownIssues.map((row) => {
            if (row.kind === "skill") {
              return (
                <button
                  key={row.key}
                  type="button"
                  onClick={() => onInspectSpace("skills")}
                  className="-mx-1.5 flex min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors duration-[140ms] hover:bg-wash"
                >
                  <span
                    aria-hidden="true"
                    className={`size-1.5 shrink-0 rounded-full ${row.skill.unreviewed ? "bg-warning" : "bg-error"}`}
                  />
                  <span className="min-w-0 flex-1 truncate text-ui text-ink">{row.skill.name}</span>
                  <span className="shrink-0 text-micro text-ink-subtle">Skill</span>
                  <span
                    className={`shrink-0 text-micro font-medium ${row.skill.unreviewed ? "text-warning-ink" : "text-error-ink"}`}
                  >
                    {row.skill.unreviewed ? "Unreviewed" : humanizeStatus(row.skill.status)}
                  </span>
                </button>
              );
            }

            const { asset } = row;
            if (asset.kind === "app") {
              return (
                <Link
                  key={row.key}
                  to={`/spaces/${node.id}/apps/${asset.id}`}
                  className="-mx-1.5 flex min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors duration-[140ms] hover:bg-wash"
                >
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-error" />
                  <span className="min-w-0 flex-1 truncate text-ui text-ink">{asset.label}</span>
                  <span className="shrink-0 text-micro text-ink-subtle">App</span>
                  <span className="shrink-0 text-micro font-medium text-error-ink">
                    {humanizeStatus(asset.status)}
                  </span>
                </Link>
              );
            }

            return (
              <button
                key={row.key}
                type="button"
                onClick={() => onInspectAsset(asset)}
                className="-mx-1.5 flex min-w-0 flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left transition-colors duration-[140ms] hover:bg-wash"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={`size-1.5 shrink-0 rounded-full ${signalDotClass(asset.signal)}`}
                  />
                  <span className="min-w-0 flex-1 truncate text-ui text-ink">{asset.label}</span>
                  <span className="shrink-0 text-micro text-ink-subtle">{kindWord(asset.kind)}</span>
                  <span
                    className={`shrink-0 text-micro font-medium ${
                      asset.signal === "error" ? "text-error-ink" : "text-warning-ink"
                    }`}
                  >
                    {humanizeStatus(asset.status)}
                  </span>
                </span>
                {asset.kind === "job" && asset.detail ? (
                  <span className="block w-full truncate pl-3.5 text-micro text-ink-muted">
                    {asset.detail}
                  </span>
                ) : null}
              </button>
            );
          })}

          {hiddenIssueCount > 0 ? (
            <button
              type="button"
              onClick={() => onInspectSpace()}
              className="-ml-1.5 self-start rounded-sm px-2 py-1 text-micro font-medium text-ink-muted transition-colors duration-[140ms] hover:bg-wash hover:text-ink"
            >
              +{hiddenIssueCount} more {hiddenIssueCount === 1 ? "issue" : "issues"}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 4. Lightweight 1-Click App Links (flat on card surface, no dark pills or tight truncation) */}
      {node.apps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1 border-t border-line/50 pt-2.5">
          {node.apps.map((app) => (
            <Link
              key={app.key}
              to={`/spaces/${node.id}/apps/${app.id}`}
              title={`Open ${app.label}`}
              className={`-ml-1 inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-sm px-2 text-micro font-medium transition-colors duration-[140ms] hover:bg-wash ${
                app.signal === "error" ? "text-error-ink" : "text-ink-muted hover:text-ink"
              }`}
            >
              <AppIcon
                name={app.label}
                iconUrl={app.iconUrl ?? undefined}
                className="size-4 shrink-0 rounded-xs"
              />
              <span className="truncate">{app.label}</span>
              {app.signal === "error" ? (
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-error" />
              ) : null}
            </Link>
          ))}
        </div>
      ) : null}

      {node.unavailable.length > 0 ? (
        <p className="text-micro text-ink-subtle">
          Couldn't load {node.unavailable.join(", ")} for this space.
        </p>
      ) : null}
    </article>
  );
}
