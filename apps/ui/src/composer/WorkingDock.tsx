import { ClockIcon, CpuChipIcon, SparklesIcon } from "@heroicons/react/24/outline";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useVisibleNow } from "../design/visibility";
import { AgentOrb } from "./Orb";
import { ComposerStatusStrip, type ComposerStripControl } from "./Region";
import {
  formatRunElapsed,
  randomLoadingPhraseDelay,
  STREAMING_MESSAGES,
  shuffleLoadingPhrases,
} from "./working-status";

/** Instrument chip on the dock's deep ground: one shape for every readout. */
const DOCK_CHIP_CLASS =
  "inline-flex h-[22px] min-w-0 items-center gap-1 rounded-full bg-[oklch(100%_0_0/0.1)] px-2 font-mono text-micro leading-none text-[oklch(82%_0.035_270)]";

function useElapsed(startedAt: number | null | undefined): number | null {
  const active = typeof startedAt === "number";
  const now = useVisibleNow(active, 1000);
  return active ? Math.max(0, now - startedAt) : null;
}

function RunElapsed({ startedAt, bare = false }: { startedAt: number; bare?: boolean }) {
  const elapsedMs = useElapsed(startedAt) ?? 0;
  const elapsed = formatRunElapsed(elapsedMs);
  return (
    <time
      role="timer"
      className={
        bare
          ? "shrink-0 font-mono text-micro tabular-nums text-[oklch(82%_0.035_270)]"
          : `${DOCK_CHIP_CLASS} shrink-0 tabular-nums`
      }
      dateTime={`PT${Math.max(0, Math.floor(elapsedMs / 1000))}S`}
      aria-label={`Run elapsed time ${elapsed}`}
      title="Elapsed since this run started"
    >
      {!bare && <ClockIcon className="h-3 w-3" aria-hidden="true" />}
      {elapsed}
    </time>
  );
}

/** The ambient headline: a shuffled bag of phrases that changes every half second to three seconds. */
function useHeadline(explicit: string | null | undefined): string {
  const [index, setIndex] = useState(0);
  const bag = useRef<{ cycle: number; phrases: string[] } | null>(null);
  const cycle = Math.floor(index / STREAMING_MESSAGES.length);
  if (!bag.current || bag.current.cycle !== cycle) {
    const previous = bag.current?.phrases[bag.current.phrases.length - 1];
    bag.current = { cycle, phrases: shuffleLoadingPhrases(STREAMING_MESSAGES, previous) };
  }
  useEffect(() => {
    if (explicit) return;
    let timeout: ReturnType<typeof setTimeout>;
    const next = () => {
      timeout = setTimeout(() => {
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          setIndex((i) => i + 1);
        }
        next();
      }, randomLoadingPhraseDelay());
    };
    next();
    return () => clearTimeout(timeout);
  }, [explicit]);
  return explicit ?? bag.current.phrases[index % STREAMING_MESSAGES.length] ?? "Working";
}

/**
 * The dock shown while a turn runs: the one deep surface in the app, flat indigo ink with the agent's orb,
 * a light headline, instrument chips and Stop (v1's AgentWorkingDock). `variant="strip"` is the phone's
 * collapsed stand-in for the activity stack; `compact` is the dock unfolded beneath that strip.
 */
export function WorkingDock({
  harnessLabel,
  model,
  startedAt,
  headline,
  onStop,
  variant = "dock",
  strip,
  stripMeta,
  compact = false,
}: {
  harnessLabel: string;
  model?: string | null | undefined;
  /** When the running turn began, in milliseconds. */
  startedAt?: number | null | undefined;
  /** Replaces the rotating headline with something real, such as "Loading the model". */
  headline?: string | null | undefined;
  onStop: () => unknown;
  variant?: "dock" | "strip";
  strip?: ComposerStripControl | undefined;
  stripMeta?: ReactNode;
  compact?: boolean;
}) {
  const label = useHeadline(headline);
  const hasElapsed = typeof startedAt === "number" && Number.isFinite(startedAt);
  const modelLabel = model ? (model.split(":").at(-1)?.split("/").at(-1) ?? model) : "Default model";

  if (variant === "strip" && strip) {
    return (
      <ComposerStatusStrip
        control={strip}
        tone="engine"
        label={`${harnessLabel}, ${label}. ${strip.expanded ? "Hide" : "Show"} what's happening`}
        lead={
          <span
            className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[oklch(36%_0.06_275)]"
            aria-hidden="true"
          >
            <span className="composer-breathe h-2 w-2 rounded-full bg-accent" />
          </span>
        }
        title={harnessLabel}
        status={label}
        meta={
          <>
            {hasElapsed ? <RunElapsed key={startedAt} startedAt={startedAt} bare /> : null}
            {stripMeta}
          </>
        }
        trailing={
          <button
            type="button"
            onClick={() => void onStop()}
            aria-label="Stop"
            title="Stop"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-sm bg-[oklch(100%_0_0/0.1)] transition-[background-color,transform] duration-[140ms] hover:bg-[oklch(100%_0_0/0.18)] active:scale-[.97]"
          >
            <span className="h-2.5 w-2.5 rounded-xs bg-[oklch(70%_0.19_15)]" />
          </button>
        }
      />
    );
  }

  return (
    <div className="composer-fade-in">
      <div className="engine-dock relative overflow-hidden rounded-md">
        <div className="relative z-10 flex items-center gap-3 px-3 py-3">
          {!compact && <AgentOrb size={40} state="working" className="shrink-0" />}
          <div className="min-w-0 flex-1">
            {!compact && (
              <p className="min-w-0 truncate text-ui font-semibold text-[oklch(96%_0.012_255)]">
                {harnessLabel} · <span className="font-medium text-[oklch(84%_0.09_180)]">{label}</span>
              </p>
            )}
            <div
              className={`flex h-[22px] min-w-0 flex-nowrap items-center gap-2 overflow-hidden ${compact ? "" : "mt-2"}`}
            >
              <span className={`${DOCK_CHIP_CLASS} shrink-0`} title={`Running on ${harnessLabel}`}>
                <CpuChipIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                {harnessLabel}
              </span>
              <span
                className={`${DOCK_CHIP_CLASS} min-w-0 max-w-[12rem]`}
                title={model ?? "The default model"}
              >
                <SparklesIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{modelLabel}</span>
              </span>
              {hasElapsed && !compact ? <RunElapsed key={startedAt} startedAt={startedAt} /> : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 self-start">
            {!compact && (
              <button
                type="button"
                onClick={() => void onStop()}
                aria-label="Stop"
                title="Stop"
                className="inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-sm bg-[oklch(100%_0_0/0.1)] px-3 text-micro font-semibold text-[oklch(96%_0.012_255)] transition-[background-color,transform] duration-[140ms] hover:bg-[oklch(100%_0_0/0.18)] active:scale-[.97]"
              >
                <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[oklch(70%_0.19_15)]" />
                Stop
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
