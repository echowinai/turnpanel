import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ArrowTrendingUpIcon,
  BoltIcon,
  BookOpenIcon,
  ChatBubbleLeftRightIcon,
  CheckIcon,
  ClipboardDocumentIcon,
  CommandLineIcon,
  CubeIcon,
  ExclamationCircleIcon,
  PlayIcon,
  ServerStackIcon,
  Squares2X2Icon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Space, serviceTools } from "@turnpanel/api";
import { Suspense, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { toolKey, useSpaceStream, useStreamTopic, useTool, useToolMutation } from "../api/hooks";
import { useAutomationsLive } from "../automations/live";
import { ReviewUpdate } from "../automations/ServiceUpdateReview";
import { commandLine, serviceStatus } from "../automations/service-words";
import { useServicesLive } from "../automations/services-live";
import { runWord } from "../automations/words";
import { Button, IconButton } from "../design/button";
import { ErrorBlock, Outcome, PageSkeleton, RowsSkeleton, Switch } from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { SpaceGlyph } from "../rail/SpaceTile";
import type { useVoiceSession } from "../voice/VoicePanel";
import { DirectorOutcomeInspector } from "./DirectorOutcomeInspector";
import { lazyJobView as JobView } from "./lazy-job-view";
import { formatSpaceTitle, spaceEmoji } from "./topology-data";
import {
  ATTENTION_STATUSES,
  ERROR_STATUSES,
  humanizeStatus,
  type InspectTarget,
  kindRoute,
  LIVE_STATUSES,
  OVERVIEW_KINDS,
  OVERVIEW_LABELS,
  type OverviewKind,
  type OverviewSpace,
  resourcePath,
} from "./useDirectorData";

interface DirectorInspectorProps {
  target: InspectTarget;
  spaces?: readonly Space[] | undefined;
  overviewSpaces?: readonly OverviewSpace[] | undefined;
  onClose: () => void;
  onBack?: (() => void) | undefined;
  onSelect: (next: InspectTarget) => void;
  onAskDirector: (prompt: string) => void;
  asking?: boolean | undefined;
  paused: boolean;
}

const KIND_ICONS: Record<OverviewKind, typeof ServerStackIcon> = {
  services: ServerStackIcon,
  automations: BoltIcon,
  jobs: CommandLineIcon,
  apps: Squares2X2Icon,
  skills: BookOpenIcon,
};

function fullPathFor(target: InspectTarget): string | null {
  if (target.kind === "outcome") return null;
  if (target.kind === "space") return `/spaces/${target.spaceId}`;
  if (target.kind === "job") return `/spaces/${target.spaceId}/jobs/${target.jobId}`;
  if (target.kind === "service") return `/spaces/${target.spaceId}/automations/services/${target.serviceId}`;
  return `/spaces/${target.spaceId}/automations/${target.automationId}`;
}

function defaultAskPrompt(target: InspectTarget): string {
  if (target.kind === "outcome") {
    return `Review the outcome "${target.title ?? target.outcomeId}" (${target.outcomeId}). Summarize current metric progress, what our recent experiments taught us, and what you recommend for the next cycle.`;
  }
  if (target.kind === "space") {
    return `Give me a quick health and activity summary for the space "${target.spaceName}" (space ${target.spaceId}) and flag anything that needs attention.`;
  }
  const spaceLabel = target.spaceName ?? target.spaceId;
  if (target.kind === "job") {
    return `Check on the job "${target.title ?? target.jobId}" in ${spaceLabel} (space ${target.spaceId}, job ${target.jobId}) and tell me where it stands or if anything is blocking it.`;
  }
  if (target.kind === "service") {
    return `Inspect the service "${target.name ?? target.serviceId}" in ${spaceLabel} (space ${target.spaceId}, service ${target.serviceId}). Report its current health, recent logs and any issues.`;
  }
  return `Inspect the automation "${target.name ?? target.automationId}" in ${spaceLabel} (space ${target.spaceId}, automation ${target.automationId}). Check its latest run and let me know if anything needs attention.`;
}

/**
 * Floating in-place inspector inside Director so an admin can inspect Spaces, view Job transcripts and answer
 * approvals, start/stop/restart Services, approve pending service updates and trigger Automations right on the canvas.
 */
export function DirectorInspector({
  target,
  spaces = [],
  overviewSpaces = [],
  onClose,
  onBack,
  onSelect,
  onAskDirector,
  asking = false,
  paused,
}: DirectorInspectorProps) {
  const spaceInfo = target.kind === "outcome" ? undefined : spaces.find((s) => s.id === target.spaceId);
  const emoji = spaceEmoji(spaceInfo);
  const Icon =
    target.kind === "outcome"
      ? ArrowTrendingUpIcon
      : target.kind === "space"
        ? CubeIcon
        : target.kind === "job"
          ? CommandLineIcon
          : target.kind === "service"
            ? ServerStackIcon
            : BoltIcon;
  const heading =
    target.kind === "outcome"
      ? (target.title ?? "Outcome")
      : target.kind === "space"
        ? target.spaceName
        : target.kind === "job"
          ? (target.title ?? "Job")
          : target.kind === "service"
            ? (target.name ?? "Service")
            : (target.name ?? "Automation");
  const openHref = fullPathFor(target);
  const backSpace =
    !onBack && target.kind !== "space" && target.kind !== "outcome" && target.spaceName
      ? { spaceId: target.spaceId, spaceName: target.spaceName }
      : null;

  return (
    <aside aria-label={`Inspect ${heading}`} className="flex h-full min-h-0 w-full flex-col bg-sheet">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-4">
        {onBack ? (
          <IconButton label="Back" onClick={onBack} className="!size-8 coarse:!size-11">
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
          </IconButton>
        ) : backSpace ? (
          <IconButton
            label={`Back to ${backSpace.spaceName}`}
            onClick={() =>
              onSelect({
                kind: "space",
                spaceId: backSpace.spaceId,
                spaceName: backSpace.spaceName,
              })
            }
            className="!size-8 coarse:!size-11"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
          </IconButton>
        ) : target.kind === "space" && spaceInfo ? (
          <SpaceGlyph space={spaceInfo} size="sm" className="!size-8 !rounded-sm" />
        ) : (
          <span className="grid size-8 shrink-0 place-items-center rounded-sm bg-well text-ink-muted">
            <Icon aria-hidden="true" className="size-4.5" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-display text-body font-semibold text-ink" title={heading}>
            {heading}
          </h2>
          {target.kind === "outcome" ? (
            <p className="truncate text-micro text-ink-subtle">Outcome goal</p>
          ) : target.kind !== "space" && target.spaceName ? (
            <p className="truncate text-micro text-ink-subtle">{formatSpaceTitle(target.spaceName, emoji)}</p>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="neutral"
          disabled={paused || asking}
          onClick={() => onAskDirector(defaultAskPrompt(target))}
          title={`Ask Director about ${heading}`}
        >
          <ChatBubbleLeftRightIcon aria-hidden="true" className="size-4" />
          <span className="max-sm:sr-only">Ask Director</span>
        </Button>
        {openHref ? (
          <Link
            to={openHref}
            aria-label="Open in space"
            title="Open in space"
            className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink coarse:size-11"
          >
            <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4.5" />
          </Link>
        ) : null}
        <IconButton label="Close inspector" onClick={onClose} className="!size-8 coarse:!size-11">
          <XMarkIcon aria-hidden="true" className="size-4.5" />
        </IconButton>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {target.kind === "outcome" ? (
          <DirectorOutcomeInspector
            outcomeId={target.outcomeId}
            spaces={spaces}
            paused={paused}
            onSelect={onSelect}
            onAskDirector={onAskDirector}
            onArchived={onClose}
          />
        ) : target.kind === "space" ? (
          <SpaceInspectorBody
            spaceId={target.spaceId}
            spaceName={target.spaceName}
            focusKind={target.focusKind}
            overviewSpace={overviewSpaces.find((s) => s.id === target.spaceId)}
            onSelect={onSelect}
          />
        ) : target.kind === "job" ? (
          <JobInspectorBody spaceId={target.spaceId} jobId={target.jobId} />
        ) : target.kind === "service" ? (
          <ServiceInspectorBody
            spaceId={target.spaceId}
            spaceName={target.spaceName}
            serviceId={target.serviceId}
          />
        ) : (
          <AutomationInspectorBody
            spaceId={target.spaceId}
            spaceName={target.spaceName}
            automationId={target.automationId}
            onOpenJob={(jobId) =>
              onSelect({
                kind: "job",
                spaceId: target.spaceId,
                spaceName: target.spaceName,
                jobId,
                title: `${target.name ?? "Automation"} run`,
              })
            }
          />
        )}
      </div>
    </aside>
  );
}

function SpaceInspectorBody({
  spaceId,
  spaceName,
  focusKind,
  overviewSpace,
  onSelect,
}: {
  spaceId: string;
  spaceName: string;
  focusKind?: OverviewKind | undefined;
  overviewSpace: OverviewSpace | undefined;
  onSelect: (next: InspectTarget) => void;
}) {
  const client = useQueryClient();
  const [section, setSection] = useState<OverviewKind | "all">(focusKind ?? "all");
  useEffect(() => {
    setSection(focusKind ?? "all");
  }, [spaceId, focusKind]);

  const trustSkill = useToolMutation("skills.review", {
    space: spaceId,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "director.overview"] });
    },
  });

  if (!overviewSpace) {
    return (
      <div className="flex flex-col gap-3 p-4 text-ui text-ink-muted">
        <p>No live resources loaded for {spaceName}.</p>
        <Button
          size="sm"
          variant="neutral"
          className="self-start"
          onClick={() => void client.invalidateQueries({ queryKey: ["tool", "director.overview"] })}
        >
          Refresh
        </Button>
      </div>
    );
  }
  const byKind = Object.groupBy(overviewSpace.resources, (r) => r.kind);
  const allGroups = OVERVIEW_KINDS.filter(
    (k) =>
      (byKind[k]?.length ?? 0) > 0 || overviewSpace.unavailable.includes(k) || overviewSpace.more.includes(k),
  );
  const groups = section === "all" ? allGroups : allGroups.filter((k) => k === section);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-4 pt-3 pb-6">
      <div className="flex items-center gap-2 text-micro text-ink-muted">
        <span
          aria-hidden="true"
          className={`size-2 rounded-full ${
            ERROR_STATUSES.has(overviewSpace.status)
              ? "bg-error"
              : LIVE_STATUSES.has(overviewSpace.status)
                ? "bg-accent"
                : "bg-ink-subtle"
          }`}
        />
        <span>{humanizeStatus(overviewSpace.status)}</span>
        <span className="text-ink-subtle">·</span>
        <span className="font-mono text-ink-subtle">
          {overviewSpace.resources.length} {overviewSpace.resources.length === 1 ? "resource" : "resources"}
        </span>
        <IconButton
          label="Refresh space resources"
          onClick={() => void client.invalidateQueries({ queryKey: ["tool", "director.overview"] })}
          className="ml-auto !size-7 coarse:!size-9"
        >
          <ArrowPathIcon aria-hidden="true" className="size-3.5" />
        </IconButton>
      </div>

      {allGroups.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-pressed={section === "all"}
            onClick={() => setSection("all")}
            className={`rounded-sm px-2 py-1 text-micro font-medium transition-colors ${
              section === "all" ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
            }`}
          >
            All
          </button>
          {allGroups.map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={section === k}
              onClick={() => setSection(k)}
              className={`rounded-sm px-2 py-1 text-micro font-medium transition-colors ${
                section === k ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
              }`}
            >
              {OVERVIEW_LABELS[k]}
            </button>
          ))}
        </div>
      ) : null}

      {trustSkill.error ? <Outcome error={trustSkill.error} /> : null}

      {groups.length === 0 ? (
        <p className="rounded-md bg-well p-4 text-ui text-ink-muted">
          This space has no running services, automations or jobs yet.
        </p>
      ) : (
        groups.map((kind) => {
          const Icon = KIND_ICONS[kind];
          const items = byKind[kind] ?? [];
          const unavailable = overviewSpace.unavailable.includes(kind);
          const more = overviewSpace.more.includes(kind);
          return (
            <section key={kind} aria-label={OVERVIEW_LABELS[kind]} className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 px-1">
                <Icon aria-hidden="true" className="size-4 text-ink-subtle" />
                <h3 className="text-micro font-semibold text-ink-muted">{OVERVIEW_LABELS[kind]}</h3>
                {unavailable ? (
                  <span className="text-micro text-warning-ink">Unavailable</span>
                ) : (
                  <span className="font-mono text-micro text-ink-subtle">
                    {items.length}
                    {more ? "+" : ""}
                  </span>
                )}
                <Link
                  to={kindRoute(spaceId, kind)}
                  aria-label={`Open all ${OVERVIEW_LABELS[kind].toLowerCase()}`}
                  className="ml-auto inline-flex size-6 items-center justify-center rounded-xs text-ink-subtle hover:bg-wash hover:text-ink"
                >
                  <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
                </Link>
              </div>
              {!unavailable ? (
                <ul className="flex flex-col gap-1 rounded-md bg-well p-1.5">
                  {items.map((r) => {
                    const isErr = ERROR_STATUSES.has(r.status);
                    const isWarn = !isErr && ATTENTION_STATUSES.has(r.status);
                    const isLive = LIVE_STATUSES.has(r.status);
                    const rowInner = (
                      <>
                        <span
                          aria-hidden="true"
                          className={`size-2 shrink-0 rounded-full ${
                            isErr
                              ? "bg-error"
                              : isWarn
                                ? "bg-warning"
                                : isLive
                                  ? "bg-accent"
                                  : "bg-ink-subtle"
                          }`}
                        />
                        <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{r.name}</span>
                        <span
                          className={`shrink-0 text-micro ${
                            isErr
                              ? "text-error-ink"
                              : isWarn
                                ? "text-warning-ink"
                                : isLive
                                  ? "text-accent-deep"
                                  : "text-ink-subtle"
                          }`}
                        >
                          {isErr || isWarn ? (
                            <span className="inline-flex items-center gap-1">
                              <ExclamationCircleIcon aria-hidden="true" className="size-3.5" />
                              {humanizeStatus(r.status)}
                            </span>
                          ) : (
                            humanizeStatus(r.status)
                          )}
                        </span>
                      </>
                    );
                    return (
                      <li key={r.id}>
                        {r.kind === "jobs" || r.kind === "services" || r.kind === "automations" ? (
                          <button
                            type="button"
                            onClick={() => {
                              if (r.kind === "jobs") {
                                onSelect({ kind: "job", spaceId, spaceName, jobId: r.id, title: r.name });
                              } else if (r.kind === "services") {
                                onSelect({
                                  kind: "service",
                                  spaceId,
                                  spaceName,
                                  serviceId: r.id,
                                  name: r.name,
                                });
                              } else {
                                onSelect({
                                  kind: "automation",
                                  spaceId,
                                  spaceName,
                                  automationId: r.id,
                                  name: r.name,
                                });
                              }
                            }}
                            className="flex min-h-10 w-full items-center gap-2.5 rounded-sm bg-sheet px-3 py-1.5 text-left transition-colors duration-[140ms] hover:bg-wash"
                          >
                            {rowInner}
                          </button>
                        ) : r.kind === "skills" && r.status === "unreviewed" ? (
                          <div className="flex min-h-10 items-center gap-2 rounded-sm bg-sheet px-3 py-1.5">
                            <Link
                              to={resourcePath(spaceId, r)}
                              className="flex min-w-0 flex-1 items-center gap-2.5 hover:underline"
                            >
                              {rowInner}
                            </Link>
                            <Button
                              size="sm"
                              variant="tonal"
                              disabled={trustSkill.isPending}
                              onClick={() => trustSkill.mutate({ skill: r.name, decision: "trust" })}
                            >
                              <CheckIcon aria-hidden="true" className="size-3.5" />
                              Trust
                            </Button>
                          </div>
                        ) : (
                          <Link
                            to={resourcePath(spaceId, r)}
                            className="flex min-h-10 items-center gap-2.5 rounded-sm bg-sheet px-3 py-1.5 transition-colors duration-[140ms] hover:bg-wash"
                          >
                            {rowInner}
                          </Link>
                        )}
                      </li>
                    );
                  })}
                  {more ? (
                    <li>
                      <Link to={kindRoute(spaceId, kind)} className="link block px-2 py-1 text-micro">
                        View all {OVERVIEW_LABELS[kind].toLowerCase()}
                      </Link>
                    </li>
                  ) : null}
                </ul>
              ) : null}
            </section>
          );
        })
      )}
    </div>
  );
}

const INACTIVE_VOICE: ReturnType<typeof useVoiceSession> = {
  active: false,
  gate: undefined,
  blocked: null,
  label: "Voice",
  start: () => {},
  error: null,
  consent: <></>,
  live: null,
};

function JobInspectorBody({ spaceId, jobId }: { spaceId: string; jobId: string }) {
  useSpaceStream(spaceId);
  const spaceQuery = useTool("spaces.get", {}, { space: spaceId, retry: 1 });
  if (spaceQuery.isError) {
    return (
      <div className="p-4">
        <ErrorBlock error={spaceQuery.error} onRetry={() => void spaceQuery.refetch()} />
      </div>
    );
  }
  if (!spaceQuery.data) {
    return <PageSkeleton label="Loading job" />;
  }
  return (
    <div className="min-h-0 flex-1 overflow-hidden">
      <Suspense fallback={<PageSkeleton label="Loading job" />}>
        <JobView
          key={`${spaceId}:${jobId}`}
          voice={INACTIVE_VOICE}
          jobId={jobId}
          space={spaceQuery.data}
          embed={{ readOnly: false, compact: false }}
        />
      </Suspense>
    </div>
  );
}

type LogLine = serviceTools.ServiceLogLine;

function ServiceInspectorBody({
  spaceId,
  spaceName,
  serviceId,
}: {
  spaceId: string;
  spaceName?: string | undefined;
  serviceId: string;
}) {
  const client = useQueryClient();
  const [liveLines, setLiveLines] = useState<LogLine[] | null>(null);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const logBox = useRef<HTMLDivElement>(null);
  const followLogs = useRef(true);

  const got = useTool("services.get", { id: serviceId, lines: 120 }, { space: spaceId, staleTime: 0 });
  useServicesLive(spaceId, (id, more) => {
    if (id !== serviceId) return;
    setLiveLines((prev) => [...(prev ?? []), ...more].slice(-500));
  });

  useEffect(() => {
    if (got.data?.logs) {
      setLiveLines((prev) => (prev && prev.length > got.data.logs.length ? prev : got.data.logs));
    }
  }, [got.data?.logs]);

  useEffect(() => {
    if (logBox.current && followLogs.current) logBox.current.scrollTop = logBox.current.scrollHeight;
  }, [liveLines]);

  const invalidate = () => {
    void client.invalidateQueries({
      queryKey: toolKey("services.get", spaceId, { id: serviceId, lines: 120 }),
    });
    void client.invalidateQueries({ queryKey: ["tool", "director.overview"] });
    void client.invalidateQueries({ queryKey: toolKey("director.get", null, {}) });
  };

  const start = useToolMutation("services.start", { space: spaceId, onSuccess: invalidate });
  const stop = useToolMutation("services.stop", { space: spaceId, onSuccess: invalidate });
  const restart = useToolMutation("services.restart", { space: spaceId, onSuccess: invalidate });

  if (got.isError) {
    return (
      <div className="p-4">
        <ErrorBlock error={got.error} onRetry={() => void got.refetch()} />
      </div>
    );
  }
  if (!got.data) {
    return (
      <div className="p-4">
        <RowsSkeleton label="Loading service" rows={4} />
      </div>
    );
  }

  const s = got.data.service;
  const st = serviceStatus(s);
  const busy = start.isPending || stop.isPending || restart.isPending;
  const running = s.status === "running" || s.status === "starting" || s.status === "restarting";
  const lines = liveLines ?? got.data.logs;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-6">
      <div className="flex flex-wrap items-center gap-2 rounded-md bg-well px-3 py-2.5">
        <StatusDot look={st.dot} />
        <span className="text-ui font-medium text-ink">{st.word}</span>
        {s.statusReason ? <span className="truncate text-micro text-ink-muted">{s.statusReason}</span> : null}
        <div className="ml-auto flex items-center gap-1.5">
          {running ? (
            <>
              <Button
                size="sm"
                variant="neutral"
                disabled={busy}
                onClick={() => restart.mutate({ id: s.id })}
              >
                <ArrowPathIcon aria-hidden="true" className="size-4" />
                Restart
              </Button>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => stop.mutate({ id: s.id })}>
                <StopIcon aria-hidden="true" className="size-4" />
                Stop
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => start.mutate({ id: s.id })}>
              <PlayIcon aria-hidden="true" className="size-4" />
              Start
            </Button>
          )}
        </div>
      </div>

      {start.error ? <Outcome error={start.error} /> : null}
      {stop.error ? <Outcome error={stop.error} /> : null}
      {restart.error ? <Outcome error={restart.error} /> : null}

      {got.data.pendingUpdate ? (
        <ReviewUpdate
          inline
          service={s}
          spaceName={spaceName}
          proposal={got.data.pendingUpdate}
          spaceId={spaceId}
          refresh={invalidate}
        />
      ) : null}

      <div className="flex flex-col gap-2 rounded-md bg-well p-3 text-ui">
        {s.description ? <p className="text-ink-muted">{s.description}</p> : null}
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-micro">
          <span className="font-mono text-ink-subtle">Command</span>
          <code className="min-w-0 flex-1 break-all font-mono text-ink">
            {commandLine(s.definition.command)}
          </code>
        </div>
        {s.definition.port ? (
          <div className="flex items-baseline gap-4 text-micro">
            <span className="font-mono text-ink-subtle">Port</span>
            <span className="font-mono text-ink">{s.definition.port}</span>
          </div>
        ) : null}
      </div>

      <section aria-label="Recent logs" className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-micro font-semibold text-ink-subtle">Recent logs</h3>
          {lines.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(lines.map((l) => l.text).join("\n"))
                  .then(() => {
                    setCopiedLogs(true);
                    window.setTimeout(() => setCopiedLogs(false), 1800);
                  })
                  .catch(() => {});
              }}
              className="inline-flex items-center gap-1 rounded-xs px-2 py-0.5 text-micro text-ink-muted hover:bg-wash hover:text-ink"
            >
              {copiedLogs ? (
                <>
                  <CheckIcon aria-hidden="true" className="size-3.5 text-accent-deep" />
                  Copied
                </>
              ) : (
                <>
                  <ClipboardDocumentIcon aria-hidden="true" className="size-3.5" />
                  Copy
                </>
              )}
            </button>
          ) : null}
        </div>
        <div
          ref={logBox}
          role="log"
          aria-label={`${s.name} logs`}
          onScroll={(e) => {
            const el = e.currentTarget;
            followLogs.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
          className="max-h-80 min-h-40 flex-1 overflow-auto rounded-md bg-well p-3 font-mono text-micro leading-relaxed"
        >
          {lines.length === 0 ? (
            <p className="text-ink-subtle">Nothing printed yet.</p>
          ) : (
            lines.map((l, i) => (
              <div
                key={i}
                className={`whitespace-pre-wrap break-words ${
                  l.stream === "stderr"
                    ? "text-error-ink"
                    : l.stream === "system"
                      ? "italic text-ink-subtle"
                      : "text-ink"
                }`}
              >
                {l.text || " "}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

function AutomationInspectorBody({
  spaceId,
  automationId,
  onOpenJob,
}: {
  spaceId: string;
  spaceName?: string | undefined;
  automationId: string;
  onOpenJob: (jobId: string) => void;
}) {
  const client = useQueryClient();
  useAutomationsLive(spaceId);
  useStreamTopic(`space:${spaceId}:automations`, undefined, () => {
    void client.invalidateQueries({ queryKey: toolKey("automations.runs", spaceId) });
  });
  const list = useTool("automations.list", {}, { space: spaceId, staleTime: 0 });
  const runs = useTool("automations.runs", { id: automationId, limit: 10 }, { space: spaceId, staleTime: 0 });

  const invalidate = () => {
    void client.invalidateQueries({ queryKey: toolKey("automations.list", spaceId) });
    void client.invalidateQueries({ queryKey: toolKey("automations.runs", spaceId) });
    void client.invalidateQueries({ queryKey: ["tool", "director.overview"] });
    void client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] });
  };

  const toggle = useToolMutation("automations.enable", { space: spaceId, onSuccess: invalidate });
  const runNow = useToolMutation("automations.run", { space: spaceId, onSuccess: invalidate });

  if (list.isError) {
    return (
      <div className="p-4">
        <ErrorBlock error={list.error} onRetry={() => void list.refetch()} />
      </div>
    );
  }
  if (!list.data) {
    return (
      <div className="p-4">
        <RowsSkeleton label="Loading automation" rows={4} />
      </div>
    );
  }

  const a = list.data.items.find((item) => item.id === automationId);
  if (!a) {
    return <p className="p-4 text-ui text-ink-muted">This automation is no longer in this space.</p>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-6">
      <div className="flex flex-wrap items-center gap-3 rounded-md bg-well px-3 py-2.5">
        <Switch
          label={a.enabled ? "Disable automation" : "Enable automation"}
          checked={a.enabled}
          disabled={toggle.isPending}
          onCheckedChange={(enabled) => toggle.mutate({ id: a.id, enabled })}
        />
        <div className="min-w-0 flex-1">
          <p className="text-ui font-medium text-ink">{a.enabled ? "Enabled" : "Disabled"}</p>
          <p className="truncate text-micro text-ink-muted">{a.triggerSummary}</p>
        </div>
        <Button
          size="sm"
          variant="primary"
          disabled={runNow.isPending}
          onClick={() => runNow.mutate({ id: a.id })}
        >
          <PlayIcon aria-hidden="true" className="size-4" />
          Run now
        </Button>
      </div>

      {toggle.error ? <Outcome error={toggle.error} /> : null}
      {runNow.error ? <Outcome error={runNow.error} /> : null}
      {a.statusReason ? <p className="text-ui text-warning-ink">{a.statusReason}</p> : null}
      {a.description ? <p className="text-ui text-ink-muted">{a.description}</p> : null}

      <section aria-label="Recent runs" className="flex flex-col gap-2">
        <h3 className="text-micro font-semibold text-ink-subtle">Recent runs</h3>
        {runs.isError ? (
          <Outcome error={runs.error} />
        ) : runs.isPending ? (
          <RowsSkeleton label="Loading runs" rows={3} />
        ) : runs.data?.items.length ? (
          <ul className="flex flex-col gap-1">
            {runs.data.items.map((run) => {
              const w = runWord(run.status);
              const content = (
                <>
                  <StatusDot look={w.dot} small />
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{w.word}</span>
                  <Time iso={run.startedAt} />
                </>
              );
              return (
                <li key={run.id}>
                  {run.jobId ? (
                    <button
                      type="button"
                      onClick={() => run.jobId && onOpenJob(run.jobId)}
                      className="flex min-h-10 w-full items-center gap-2.5 rounded-sm px-2.5 py-1.5 text-left hover:bg-wash coarse:min-h-11"
                    >
                      {content}
                    </button>
                  ) : (
                    <div className="flex min-h-10 items-center gap-2.5 px-2.5 py-1.5">{content}</div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-ui text-ink-subtle">No runs recorded yet.</p>
        )}
      </section>
    </div>
  );
}
