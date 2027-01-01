import {
  ArrowPathIcon,
  Bars3BottomLeftIcon,
  CheckIcon,
  EllipsisHorizontalIcon,
  PaperAirplaneIcon,
  SparklesIcon,
  Squares2X2Icon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { type CanvasLiveBindings, type DirectorCanvas, filesPageLink, type Space } from "@turnpanel/api";
import type { Surface as SurfaceDocument, SurfaceLayout, Unit } from "@turnpanel/ui-schema";
import { DropdownMenu } from "radix-ui";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useActions } from "../actions/context";
import { useToolMutation } from "../api/hooks";
import { floatLayer, IconButton, menuItem } from "../design/button";
import { ErrorBlock } from "../design/kit";
import { rawFileUrl } from "../files/raw";
import { Surface, type SurfaceHost } from "../surfaces";
import { SurfaceIcon } from "../surfaces/icons";
import type { InspectTarget } from "./useDirectorData";

interface DirectorCanvasAppProps {
  spaceId: string;
  canvas: DirectorCanvas | null;
  live?: CanvasLiveBindings | undefined;
  spaces: readonly Space[];
  loading: boolean;
  fetching: boolean;
  error: Error | null;
  paused: boolean;
  asking: boolean;
  onRefresh: () => void;
  onInspect: (target: InspectTarget) => void;
  onAskDirector: (prompt: string) => void;
}

const STARTER_PROMPTS: readonly { title: string; detail: string; icon: string; prompt: string }[] = [
  {
    title: "Live Mission Control",
    detail: "Active work, systems pulse, blockers and quick actions",
    icon: "🧭",
    prompt:
      "Build a live Mission Control Canvas using $live bindings showing active delegated work, systems health, any issues, plan progress and interactive action buttons.",
  },
  {
    title: "Workstreams & Outcomes",
    detail: "Parallel job status, outcome progress gauges and wave controls",
    icon: "🚀",
    prompt:
      "Create a live Workstreams & Outcomes Canvas using $live.work and $live.outcomes bindings with status charts, progress bars and interactive controls.",
  },
  {
    title: "Systems & Spend Pulse",
    detail: "Space matrix, service/automation issues and monthly budget",
    icon: "🛡️",
    prompt:
      "Create a live Systems & Spend Canvas using $live.systems and $live.director bindings showing space metrics, non-nominal issues and budget utilization.",
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasMultiplePanes(surface: Record<string, unknown>): boolean {
  const root = surface.root as Unit | undefined;
  const kids = root?.children ?? [];
  if (kids.length < 2) return false;
  if (root?.type === "stack" || root?.type === "column" || root?.type === "grid") {
    return kids.some((c) => c.type === "pane") || kids.length >= 2;
  }
  return false;
}

function defaultLayoutOf(surface: Record<string, unknown>): SurfaceLayout {
  if (surface.layout === "tiled" || surface.layout === "single") return surface.layout;
  const root = surface.root as Unit | undefined;
  const kids = root?.children ?? [];
  return kids.filter((c) => c.type === "pane").length >= 2 ? "tiled" : "single";
}

function relativeTime(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 10_000) return "just now";
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return `${Math.max(1, Math.floor(ms / 1000))}s ago`;
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

/** Matches TurnPanel space/job/service/automation routes so Canvas drill-downs open in the in-place Inspector. */
function inspectTargetFromRoute(route: string, spaces: readonly Space[]): InspectTarget | null {
  const clean = route.split("?")[0]?.split("#")[0] ?? route;
  const jobMatch = /^\/spaces\/([^/]+)\/jobs\/([^/]+)$/.exec(clean);
  if (jobMatch?.[1] && jobMatch[2] && jobMatch[2] !== "all") {
    const spaceName = spaces.find((s) => s.id === jobMatch[1])?.name;
    return { kind: "job", spaceId: jobMatch[1], jobId: jobMatch[2], spaceName };
  }
  const svcMatch = /^\/spaces\/([^/]+)\/automations\/services\/([^/]+)$/.exec(clean);
  if (svcMatch?.[1] && svcMatch[2]) {
    const spaceName = spaces.find((s) => s.id === svcMatch[1])?.name;
    return { kind: "service", spaceId: svcMatch[1], serviceId: svcMatch[2], spaceName };
  }
  const autoMatch = /^\/spaces\/([^/]+)\/automations\/([^/]+)$/.exec(clean);
  if (autoMatch?.[1] && autoMatch[2] && autoMatch[2] !== "services") {
    const spaceName = spaces.find((s) => s.id === autoMatch[1])?.name;
    return { kind: "automation", spaceId: autoMatch[1], automationId: autoMatch[2], spaceName };
  }
  const spaceMatch = /^\/spaces\/([^/]+)$/.exec(clean);
  if (spaceMatch?.[1]) {
    const found = spaces.find((s) => s.id === spaceMatch[1]);
    return { kind: "space", spaceId: spaceMatch[1], spaceName: found?.name ?? spaceMatch[1] };
  }
  return null;
}

/**
 * Right-sidebar live Generative UI Canvas owned by Director (director.md §11).
 * Renders `@turnpanel/ui-schema` surfaces bound to live `$live.*` TurnPanel state and Director's
 * custom `surface.data`, with repeatable interactions wired through `canvas.interact`.
 */
export function DirectorCanvasApp({
  spaceId,
  canvas,
  live,
  spaces,
  loading,
  fetching,
  error,
  paused,
  asking,
  onRefresh,
  onInspect,
  onAskDirector,
}: DirectorCanvasAppProps) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const uiActions = useActions();

  const interact = useToolMutation("canvas.interact", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "canvas.get"] });
    },
  });
  const clear = useToolMutation("canvas.clear", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "canvas.get"] });
    },
  });

  const [layoutOverride, setLayoutOverride] = useState<SurfaceLayout | null>(null);
  const [adaptOpen, setAdaptOpen] = useState(false);
  const [adaptText, setAdaptText] = useState("");
  const [lastFeedback, setLastFeedback] = useState<{ text: string; tone: "ok" | "error" } | null>(null);

  const mergedSurface = useMemo<SurfaceDocument | null>(() => {
    if (!canvas) return null;
    const raw = canvas.surface;
    const existingData = isRecord(raw.data) ? raw.data : {};
    return {
      ...raw,
      data: live ? { ...existingData, live } : existingData,
    } as unknown as SurfaceDocument;
  }, [canvas, live]);

  const interactAsync = interact.mutateAsync;
  const revision = canvas?.revision;

  const host = useMemo<SurfaceHost>(
    () => ({
      onOutcome: async (outcome) => {
        setLastFeedback(null);
        try {
          const res = await interactAsync({
            outcome: outcome as unknown as Record<string, unknown>,
            ...(revision ? { revision } : {}),
          });
          setLastFeedback({
            text: res.stateUpdated ? `Updated: ${res.summary}` : `Sent to Director: ${res.summary}`,
            tone: "ok",
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : "Could not send Canvas interaction.";
          setLastFeedback({ text: message, tone: "error" });
          throw err;
        }
      },
      onReply: (text) => {
        onAskDirector(text);
      },
      navigate: (route) => {
        const target = inspectTargetFromRoute(route, spaces);
        if (target) onInspect(target);
        else navigate(route);
      },
      fileUrl: (path, o) => rawFileUrl(spaceId, path, o),
      openPath: (path) => navigate(filesPageLink(spaceId, { file: path })),
      pathLink: (path) => filesPageLink(spaceId, { file: path }),
      ...(uiActions
        ? {
            describeAction: (id: string, params: Record<string, string>) => {
              const v = uiActions.check(id, params, "agent");
              return v.ok
                ? { ok: true, label: v.action.label, icon: v.action.icon }
                : { ok: false, reason: v.reason, label: v.action?.label, icon: v.action?.icon };
            },
            runAction: (id: string, params: Record<string, string>) =>
              void uiActions.run(id, params, "agent"),
          }
        : {}),
    }),
    [interactAsync, revision, onAskDirector, spaces, onInspect, navigate, spaceId, uiActions],
  );

  const submitAdapt = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = adaptText.trim();
    if (!trimmed || paused || asking) return;
    onAskDirector(`Update the Canvas: ${trimmed}`);
    setAdaptText("");
    setAdaptOpen(false);
  };

  if (loading && !canvas) {
    return (
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="h-8 w-44 animate-pulse rounded-sm bg-well" />
        <div className="grid grid-cols-2 gap-3">
          <div className="h-24 animate-pulse rounded-md bg-well" />
          <div className="h-24 animate-pulse rounded-md bg-well" />
        </div>
        <div className="h-44 animate-pulse rounded-md bg-well" />
      </div>
    );
  }

  if (error && !canvas) {
    return (
      <div className="p-4">
        <ErrorBlock error={error} onRetry={onRefresh} />
      </div>
    );
  }

  // Ambient empty state when Director has not created a Canvas yet.
  if (!canvas || !mergedSurface) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-5">
        <div className="mx-auto flex w-full max-w-xl flex-col gap-5">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <span className="inline-flex size-7 items-center justify-center rounded-md border border-line bg-well text-accent">
                <SparklesIcon aria-hidden="true" className="size-4" />
              </span>
              <h2 className="font-display text-title font-semibold text-ink">Director Canvas</h2>
            </div>
            <p className="text-ui text-ink-muted">
              A live, adaptive workspace where Director renders current work, charts, boards, timelines and
              interactive controls bound directly to live TurnPanel state.
            </p>
          </div>

          {live ? (
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-md border border-line bg-well/60 px-3 py-2.5">
                <div className="text-micro text-ink-subtle">Active work</div>
                <div className="mt-0.5 font-display text-lg font-semibold tabular-nums text-ink">
                  {live.work.activeCount}
                </div>
                <div className="truncate text-micro text-ink-muted">{live.work.statusSummary}</div>
              </div>
              <div className="rounded-md border border-line bg-well/60 px-3 py-2.5">
                <div className="text-micro text-ink-subtle">Systems</div>
                <div
                  className={`mt-0.5 font-display text-lg font-semibold ${
                    live.systems.nominal ? "text-accent-deep" : "text-error-ink"
                  }`}
                >
                  {live.systems.healthLabel}
                </div>
                <div className="truncate text-micro text-ink-muted">{live.systems.servicesLabel}</div>
              </div>
              <div className="rounded-md border border-line bg-well/60 px-3 py-2.5">
                <div className="text-micro text-ink-subtle">Outcomes</div>
                <div className="mt-0.5 font-display text-lg font-semibold tabular-nums text-ink">
                  {live.outcomes.activeCount}
                </div>
                <div className="truncate text-micro text-ink-muted">
                  {live.inbox.needsResponseCount > 0
                    ? `${live.inbox.needsResponseCount} in inbox`
                    : `${live.systems.spaceCount} spaces`}
                </div>
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            <div className="text-micro font-medium uppercase tracking-wider text-ink-subtle">
              Ask Director to draw a Canvas
            </div>
            {STARTER_PROMPTS.map((item) => (
              <button
                key={item.title}
                type="button"
                disabled={paused || asking}
                onClick={() => onAskDirector(item.prompt)}
                className="group flex items-start gap-3 rounded-md border border-line bg-well/40 px-3.5 py-3 text-left transition-colors duration-[140ms] hover:border-line-strong hover:bg-well disabled:opacity-50"
              >
                <span aria-hidden="true" className="mt-0.5 text-base leading-none">
                  {item.icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-ui font-medium text-ink group-hover:text-ink">
                    {item.title}
                  </span>
                  <span className="mt-0.5 block text-micro text-ink-muted">{item.detail}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const canSwitchLayout = hasMultiplePanes(canvas.surface);
  const layout: SurfaceLayout = layoutOverride ?? defaultLayoutOf(canvas.surface);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-sheet">
      <div className="shrink-0 border-b border-line px-3 py-1.5">
        <div className="flex items-center gap-2">
          {canvas.icon && <SurfaceIcon name={canvas.icon} className="size-4 shrink-0 text-ink-muted" />}
          <div className="min-w-0 flex-1">
            <h2
              title={canvas.title}
              className="line-clamp-2 text-ui font-semibold text-ink [overflow-wrap:anywhere]"
            >
              {canvas.title}
            </h2>
            {canvas.subtitle && (
              <p title={canvas.subtitle} className="truncate text-micro text-ink-muted">
                {canvas.subtitle}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={paused}
              aria-expanded={adaptOpen}
              onClick={() => setAdaptOpen((v) => !v)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-sm px-2 text-ui font-medium transition-colors disabled:opacity-40 coarse:h-11 ${adaptOpen ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"}`}
            >
              <SparklesIcon aria-hidden="true" className="size-4" />
              Adapt
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <IconButton label="Canvas options" className="!size-8 coarse:!size-11">
                  <EllipsisHorizontalIcon aria-hidden="true" className="size-5" />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={4}
                  collisionPadding={8}
                  className={`${floatLayer} z-50 min-w-52 rounded-md p-1`}
                >
                  <DropdownMenu.Label className="px-3 py-2 text-micro text-ink-muted">
                    Revision {canvas.revision} · {relativeTime(canvas.updatedAt)}
                  </DropdownMenu.Label>
                  {canSwitchLayout && (
                    <>
                      <DropdownMenu.RadioGroup
                        aria-label="Canvas layout"
                        value={layout}
                        onValueChange={(v) => setLayoutOverride(v === "single" ? "single" : "tiled")}
                      >
                        {(["tiled", "single"] as const).map((mode) => {
                          const Icon = mode === "tiled" ? Squares2X2Icon : Bars3BottomLeftIcon;
                          return (
                            <DropdownMenu.RadioItem key={mode} value={mode} className={menuItem}>
                              <Icon aria-hidden="true" className="size-4" />
                              {mode === "tiled" ? "Tiled layout" : "Single column layout"}
                              <DropdownMenu.ItemIndicator className="ml-auto">
                                <CheckIcon aria-hidden="true" className="size-4 text-accent" />
                              </DropdownMenu.ItemIndicator>
                            </DropdownMenu.RadioItem>
                          );
                        })}
                      </DropdownMenu.RadioGroup>
                      <DropdownMenu.Separator className="my-1 h-px bg-line" />
                    </>
                  )}
                  <DropdownMenu.Item className={menuItem} onSelect={onRefresh} disabled={fetching}>
                    <ArrowPathIcon
                      aria-hidden="true"
                      className={`size-4 ${fetching ? "animate-spin" : ""}`}
                    />
                    Refresh live Canvas data
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className={`${menuItem} text-error-ink`}
                    onSelect={() => clear.mutate({})}
                    disabled={clear.isPending}
                  >
                    <TrashIcon aria-hidden="true" className="size-4" />
                    Clear Canvas
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </div>

        {/* Inline "Adapt Canvas" quick instruction bar */}
        {adaptOpen ? (
          <form onSubmit={submitAdapt} className="mt-2 flex items-center gap-1.5">
            <input
              type="text"
              value={adaptText}
              onChange={(e) => setAdaptText(e.target.value)}
              placeholder="Ask Director to adapt this Canvas..."
              aria-label="Ask Director to adapt Canvas"
              className="h-8 min-w-0 flex-1 rounded-sm border border-line bg-well px-2.5 text-ui text-ink placeholder:text-ink-subtle focus:border-accent focus:outline-none"
            />
            <button
              type="submit"
              disabled={!adaptText.trim() || paused || asking}
              aria-label="Send Canvas update request"
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-sm bg-accent px-2.5 text-micro font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <PaperAirplaneIcon aria-hidden="true" className="size-3.5" />
            </button>
          </form>
        ) : null}

        {/* Subtle interaction feedback bar */}
        {lastFeedback ? (
          <p
            role={lastFeedback.tone === "error" ? "alert" : "status"}
            className={`mt-1.5 truncate text-micro ${
              lastFeedback.tone === "error" ? "text-error-ink" : "text-ink-muted"
            }`}
          >
            {lastFeedback.text}
          </p>
        ) : null}
      </div>

      {/* Live Generative UI Surface (inside .tp-surface-pane so bento tile cards & responsive spans apply) */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-frame">
        <div data-surface-pane data-layout={layout} className="tp-surface-pane tp-canvas-pane">
          <div className="tp-surface-pane-body">
            <Surface
              surface={mergedSurface}
              host={host}
              framed={false}
              layout={layout}
              archived={paused}
              answeredBy={null}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
