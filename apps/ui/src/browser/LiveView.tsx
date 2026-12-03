import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "../design/button";
import { DeviceModeToggle } from "./DeviceModeToggle";
import { LiveStage, type Shortcut, shortcutOf } from "./LiveStage";
import { NavControls, UrlBar } from "./NavControls";
import { isBlankTab, NewTabPage } from "./NewTabPage";
import { HandoffStrip, PresenceLane } from "./PresenceLane";
import { TabStrip } from "./TabStrip";
import { type BrowserLive, type Codecs, ownerLabel, useBrowserLive } from "./useBrowserLive";
import { WorkingOverlay } from "./WorkingOverlay";

export type { Codecs } from "./useBrowserLive";

/** The live state's one-word status for the address bar (v1's badge): live, your turn, or idle. */
function StatusBadge({ live, className = "" }: { live: BrowserLive; className?: string }) {
  const running = live.state?.status === "running";
  const handoff = live.state?.handoff;
  const word = handoff ? "your turn" : running ? "live" : "idle";
  const title = handoff
    ? "A job is waiting for a person: take control, finish the step, then give it back"
    : running
      ? "The space's browser is running; jobs drive it"
      : "The browser is off";
  return (
    <span
      title={title}
      className={`${className} inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 font-mono text-micro ${
        handoff
          ? "bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] text-warning-ink"
          : running
            ? "bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep"
            : "bg-well text-ink-muted"
      }`}
    >
      <span
        aria-hidden="true"
        className={`size-2 rounded-full ${handoff ? "thinking-dot bg-warning" : running ? "bg-accent" : "bg-ink-subtle/40"}`}
      />
      {word}
    </span>
  );
}

/**
 * The space's agent browser, live (browser.md section 3), as the Browser page shows it (v1's Browser
 * page): back, forward, reload and the address; the tabs of every job; the device view; the picture;
 * and the status row with who is watching, who has control and Take control or Give back.
 */
export function LiveView({
  spaceId,
  spaceName,
  meId,
  codecs,
  nameOf,
  ownerName,
  newTabPage,
  focus,
  bleed = false,
  toolbarStart,
  toolbarEnd,
  onTabs,
}: {
  spaceId: string;
  spaceName: string;
  /** The signed-in person, to tell their own control from someone else's. */
  meId: string | undefined;
  codecs?: Codecs | null;
  /** A person's name, for "Sam Rivera has control". */
  nameOf?: (personId: string) => string | undefined;
  /** A job's title, for a tab's tooltip. */
  ownerName?: (owner: string) => string | undefined;
  /** Draws a new tab's page (the Browser page's adds the signed-in sites); the plain page otherwise. */
  newTabPage?: (live: BrowserLive) => ReactNode;
  /** Opens on a job's tab (a job's browser view): that tab when given and still open, else the job's newest. */
  focus?: { jobId: string; tabId?: string | undefined };
  /** Fills its container edge to edge, with no corners, outline or fixed height (the Browser page). */
  bleed?: boolean;
  /** Controls at the start of the toolbar, before back and forward (a job's browser view's way back to the job). */
  toolbarStart?: ReactNode;
  /** Controls at the end of the toolbar, after the status (the Browser page's settings button). */
  toolbarEnd?: ReactNode;
  /** Told the tabs whenever the browser's state changes (a job's browser view goes back once the job's are gone). */
  onTabs?: (tabs: BrowserLiveState["tabs"]) => void;
}) {
  const live = useBrowserLive({ spaceId, meId, ...(codecs !== undefined ? { codecs } : {}) });
  const { state, watched } = live;
  const address = useRef<HTMLInputElement>(null);
  const watching = state?.watching ?? null;
  const tabs = state?.tabs;
  useEffect(() => {
    if (tabs) onTabs?.(tabs);
  }, [tabs, onTabs]);
  // Nothing to look at yet (no tab, or one that hasn't been anywhere): the page starts at the address, so typing
  // an address and pressing Enter works as soon as it opens, and again after a new tab. Not on a touch screen,
  // where focus would raise the keyboard over the page.
  const needsAddress =
    state != null &&
    (!watched || isBlankTab(watched.url)) &&
    (state.status === "stopped" || state.status === "running");
  useEffect(() => {
    if (!needsAddress) return;
    if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) return;
    address.current?.focus();
    address.current?.select();
  }, [needsAddress, watching]);
  // Show the focused job's tab once it exists, unless a person is already using the browser.
  const pointedAt = useRef<string | null>(null);
  const focusKey = focus ? `${focus.jobId}/${focus.tabId ?? ""}` : null;
  useEffect(() => {
    if (!focus || !state || pointedAt.current === focusKey) return;
    const mine = state.tabs.filter((t) => t.owner === focus.jobId);
    const tab = mine.find((t) => t.tabId === focus.tabId) ?? mine.at(-1);
    if (!tab) return;
    pointedAt.current = focusKey;
    if (state.watching !== tab.tabId && !state.controller) live.send({ type: "watch", tabId: tab.tabId });
  }, [focus, focusKey, state, live]);
  const openTab = () => live.act({ type: "new_tab" });
  const closeTab = (tabId: string) => live.act({ type: "close_tab", tabId });
  const onShortcut = (shortcut: Shortcut) => {
    if (shortcut === "address") {
      address.current?.focus();
      address.current?.select();
    } else if (shortcut === "new_tab") openTab();
    else if (shortcut === "close_tab") {
      if (watching) closeTab(watching);
    } else live.act({ type: "history", action: shortcut });
  };
  // The same shortcuts from anywhere in the view but the picture (which handles its own keys while a person drives
  // it, so the remote page never loses one it needs): the address, the tabs, the buttons. Alt+Left and Right stay
  // with a text field, where they move the caret.
  const onChromeKey = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLCanvasElement) return;
    const shortcut = shortcutOf(e);
    if (!shortcut) return;
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    if (typing && (shortcut === "back" || shortcut === "forward")) return;
    e.preventDefault();
    onShortcut(shortcut);
  };
  const label = (owner: string) => ownerLabel(owner, { meId, nameOf, jobTitle: ownerName });
  const showNewTab =
    state != null &&
    (state.status === "stopped" || state.status === "running") &&
    (watched ? isBlankTab(watched.url) && !watched.loading : true);
  const controllerId = state?.controller?.personId;
  const acting = (state?.acting?.length ?? 0) > 0;
  return (
    <section
      aria-label="Agent browser"
      data-browser-surface=""
      onKeyDown={onChromeKey}
      className={`flex flex-col overflow-hidden bg-sheet ${
        bleed
          ? "h-full min-h-0"
          : "h-[calc(100dvh-12rem)] min-h-[28rem] rounded-lg shadow-[0_0_0_1px_var(--color-line)]"
      }`}
    >
      <TabStrip
        tabs={state?.tabs ?? []}
        watching={state?.watching ?? null}
        onSelect={(tabId) => live.send({ type: "watch", tabId })}
        always
        chrome
        ownerName={label}
        onNew={openTab}
        onClose={closeTab}
        disabledReason={live.chromeOff}
      />
      {/* The toolbar, joined to the selected tab above it, as a desktop browser draws them. */}
      <div className="flex shrink-0 items-center gap-2 border-b border-line bg-sheet px-3 py-2">
        {toolbarStart}
        <NavControls live={live} size="md" />
        <UrlBar live={live} inputRef={address} />
        {watched ? (
          <DeviceModeToggle
            mode={watched.device}
            disabled={Boolean(live.chromeOff)}
            disabledReason={live.chromeOff ?? undefined}
            onChange={(device) => live.act({ type: "device", device })}
            className="max-sm:hidden"
          />
        ) : null}
        <StatusBadge live={live} className="max-sm:hidden" />
        {toolbarEnd}
      </div>
      {live.connection === "reconnecting" ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 bg-[color-mix(in_oklab,var(--color-warning)_12%,var(--color-sheet))] px-3 py-2"
        >
          <span className="min-w-0 grow text-ui text-ink">
            Connection lost. Reconnecting; what you see may be out of date.
          </span>
          <Button size="sm" variant="neutral" onClick={() => window.location.reload()}>
            Reload page
          </Button>
        </div>
      ) : null}
      <HandoffStrip live={live} spaceName={spaceName} />
      <div className="relative min-h-[20rem] grow">
        <LiveStage live={live} fill onShortcut={onShortcut} />
        {/* A new tab shows TurnPanel's own page over Chromium's white one until it goes somewhere. */}
        {showNewTab ? newTabPage ? newTabPage(live) : <NewTabPage live={live} /> : null}
      </div>
      <WorkingOverlay
        visible={acting && !live.mine}
        trailing={
          <PresenceLane live={live} controllerName={controllerId ? nameOf?.(controllerId) : undefined} />
        }
      >
        <span className="min-w-0 truncate text-micro text-ink-muted" aria-live="polite">
          {live.notice ?? ""}
        </span>
      </WorkingOverlay>
    </section>
  );
}
