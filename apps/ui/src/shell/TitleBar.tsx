import { ArrowDownTrayIcon, MagnifyingGlassIcon } from "@heroicons/react/24/outline";
import type { Job } from "@turnpanel/api";
import { titleBarVariables } from "@turnpanel/tokens";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { useStreamStatus } from "../api/hooks";
import { useSignInMethods } from "../auth/turnpanel";
import { StatusDot } from "../design/status-dot";
import { splitTitleEmoji } from "../design/title-emoji";
import { statusLook } from "../jobs/status";
import { useAppUpdate } from "../settings/app-update";
import { startWindowDrag, useWindowState, useZoomShortcuts, windowControl } from "./window-chrome";

/** Hit targets inside the bar that must not start a window drag. */
const INTERACTIVE = "button, a, input, textarea, select, [role='button'], [data-no-drag]";

function ControlButton({
  label,
  onClick,
  danger = false,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-no-drag=""
      onClick={onClick}
      className={`inline-flex h-8 w-11 items-center justify-center rounded-sm text-ink-muted transition-colors duration-100 ${
        danger ? "hover:bg-error hover:text-error-content" : "hover:bg-wash hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}

const stroke = { stroke: "currentColor", strokeWidth: 1.2, fill: "none" } as const;

/** Minimize, maximize or restore, and close: drawn by the page where the desktop shell has no native frame. */
function WindowControls({ maximized }: { maximized: boolean }) {
  return (
    <div className="flex items-center gap-0.5" data-no-drag="">
      <ControlButton label="Minimize" onClick={() => void windowControl("minimize")}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <line x1="0" y1="5" x2="10" y2="5" {...stroke} />
        </svg>
      </ControlButton>
      <ControlButton
        label={maximized ? "Restore" : "Maximize"}
        onClick={() => void windowControl("toggle-maximize")}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          {maximized ? (
            <>
              <rect x="0.6" y="2.6" width="6.8" height="6.8" {...stroke} />
              <path d="M 2.6 2.6 V 0.6 H 9.4 V 7.4 H 7.4" {...stroke} />
            </>
          ) : (
            <rect x="0.6" y="0.6" width="8.8" height="8.8" {...stroke} />
          )}
        </svg>
      </ControlButton>
      <ControlButton label="Close" danger onClick={() => void windowControl("close")}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M 0.5 0.5 L 9.5 9.5 M 9.5 0.5 L 0.5 9.5" {...stroke} />
        </svg>
      </ControlButton>
    </div>
  );
}

/** The open job's emoji and name, centred in the bar like a document window, with its state beside it. */
function JobTitle({ job, waiting }: { job: Pick<Job, "title" | "status">; waiting?: string | undefined }) {
  const { emoji, label } = splitTitleEmoji(job.title.trim() || "Untitled");
  const look = statusLook(job, waiting);
  return (
    <div
      className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center justify-center gap-2 px-2"
      aria-live="polite"
    >
      <div className="flex min-w-0 max-w-full items-center gap-2" title={job.title}>
        {emoji ? (
          <span aria-hidden="true" className="shrink-0 select-none text-ui leading-none">
            {emoji}
          </span>
        ) : (
          <StatusDot small look={look.dot === "none" ? "none" : look.dot} />
        )}
        <span className="min-w-0 truncate font-display text-ui font-medium text-title-ink">{label}</span>
        {look.rank <= 1 || job.status === "failed" ? (
          <span
            data-title-status={job.status}
            className={`hidden shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-micro font-medium sm:inline-flex ${
              job.status === "waiting"
                ? "border border-[color-mix(in_oklab,var(--color-warning)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-warning)_13%,transparent)] text-warning-ink"
                : job.status === "failed"
                  ? "border border-[color-mix(in_oklab,var(--color-error)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-error)_13%,transparent)] text-error-ink"
                  : "border border-line bg-well/80 text-ink-muted"
            }`}
          >
            {job.status === "waiting" ? (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
            ) : null}
            {look.word}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** v1's "Syncing" mark: a breathing dot and one word while the live connection is coming back. */
function Syncing() {
  const status = useStreamStatus();
  const [late, setLate] = useState(false);
  // A reconnect that takes under two seconds is not worth a mark; only a real gap is.
  useEffect(() => {
    if (status !== "reconnecting") {
      setLate(false);
      return;
    }
    const timer = setTimeout(() => setLate(true), 2000);
    return () => clearTimeout(timer);
  }, [status]);
  if (status !== "reconnecting" || !late) return null;
  return (
    <span role="status" className="inline-flex shrink-0 items-center gap-1.5 px-2 text-micro text-ink-muted">
      <span aria-hidden="true" className="size-2 shrink-0 thinking-dot rounded-full bg-warning" />
      Syncing
      <span className="sr-only">. Reconnecting to the server; what you see is the last copy.</span>
    </span>
  );
}

export interface TitleBarProps {
  /** The phone's menu button and its spaces drawer. */
  nav: ReactNode;
  previewColour?: import("@turnpanel/api").settingsTools.TitleBarColour;
  /** The open space's name, centred on phones when no job is open. */
  spaceName?: string;
  /** The job on screen, if any. */
  openJob?: Pick<Job, "title" | "status">;
  /** Who the open job waits for when that isn't you (`waitingFor`). */
  openJobWaiting?: string | undefined;
  searchHint: string;
  onSearch: () => void;
  recentsToggle: ReactNode;
}

/**
 * The bar across the top of the frame (screens.md section 1): v1's TitleBar. In the desktop shell it is also the
 * window's drag region, keeps clear of the macOS traffic lights and draws the Windows controls.
 */
export function TitleBar({
  nav,
  spaceName,
  openJob,
  openJobWaiting,
  searchHint,
  onSearch,
  recentsToggle,
  previewColour,
}: TitleBarProps) {
  const methods = useSignInMethods().data;
  const colour = previewColour ?? methods?.titleBarColour ?? "default";
  const win = useWindowState();
  useZoomShortcuts();
  const inset = win && !win.fullScreen ? win.macInset : 0;

  // Mouse down on the bar's own surface moves the window; a double click maximizes it, like a native bar.
  const onMouseDown = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (!win || e.button !== 0 || (e.target as HTMLElement).closest(INTERACTIVE)) return;
      if (e.detail === 2) void windowControl("toggle-maximize");
      else startWindowDrag();
    },
    [win],
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the bar is the desktop window's drag region; every control in it is a real button
    <header
      onMouseDown={onMouseDown}
      data-title-bar-colour={colour}
      style={{ ...titleBarVariables(colour), ...(inset ? { paddingLeft: inset } : {}) }}
      className={`title-bar relative box-content flex h-10 shrink-0 select-none items-center gap-1 bg-transparent pl-[max(0.5rem,var(--safe-left,0px))] pr-[max(0.5rem,var(--safe-right,0px))] sm:h-8 ${
        colour === "default"
          ? "pt-[var(--safe-top,0px)] sm:pt-[calc(var(--safe-top,0px)+0.5rem)]"
          : "pt-[calc(var(--safe-top,0px)+10px)] sm:pt-[calc(var(--safe-top,0px)+18px)]"
      }`}
    >
      {colour !== "default" ? (
        <div
          data-title-bar-strip=""
          aria-hidden="true"
          className="title-bar-strip pointer-events-none absolute inset-x-0 top-0"
          style={{ height: "calc(10px + var(--safe-top, 0px))" }}
        />
      ) : null}
      {nav}
      <span className="flex items-center gap-2 px-2 max-sm:hidden">
        <img
          src="/brand/brand-icon-32.png"
          srcSet="/brand/brand-icon-64.png 2x"
          alt=""
          aria-hidden="true"
          className="prism-brand-mark size-6 rounded-[7px]"
        />
        <span className="font-display text-ui font-semibold tracking-tight text-title-ink">
          TurnPanel<span className="text-accent">.</span>
        </span>
      </span>
      <Syncing />
      {methods?.organization ? (
        <span
          className="relative z-10 max-w-32 truncate text-ui text-ink-muted max-sm:hidden"
          title={methods.organization}
        >
          {methods.organization}
        </span>
      ) : null}
      {openJob ? (
        <JobTitle job={openJob} waiting={openJobWaiting} />
      ) : spaceName ? (
        <span className="min-w-0 flex-1 truncate text-center text-ui text-title-ink sm:hidden">
          {spaceName}
        </span>
      ) : null}
      {!openJob ? <span className="flex-1" /> : null}
      <button
        type="button"
        onClick={onSearch}
        aria-label="Search"
        title={searchHint ? `Search (${searchHint})` : "Search"}
        className="relative z-10 inline-flex size-10 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink sm:h-8 sm:w-auto sm:gap-2 sm:rounded-full sm:border sm:border-line sm:bg-sheet/75 sm:pl-3 sm:pr-2 sm:text-ink-subtle sm:hover:bg-sheet xl:w-56 xl:justify-start xl:px-3"
      >
        <MagnifyingGlassIcon aria-hidden="true" className="size-6 sm:size-4" />
        <span className="hidden text-ui xl:inline">Search</span>
        {searchHint ? (
          <kbd className="hidden rounded-xs border border-line bg-well/80 px-1.5 py-0.5 font-mono text-[11px] leading-none text-ink-muted sm:inline xl:ml-auto">
            {searchHint}
          </kbd>
        ) : null}
      </button>
      {previewColour ? <UpdateIndicator /> : <TitleBarUpdate />}
      <span className="relative z-10 flex items-center">{recentsToggle}</span>
      {win?.pageControls ? <WindowControls maximized={win.maximized} /> : null}
    </header>
  );
}

function UpdateIndicator() {
  return (
    <Link
      to="/settings/updates"
      aria-label="Update available"
      title="Update available"
      className="relative z-10 inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink"
    >
      <ArrowDownTrayIcon aria-hidden="true" className="size-4" />
    </Link>
  );
}
function TitleBarUpdate() {
  const { found } = useAppUpdate();
  return found ? <UpdateIndicator /> : null;
}
