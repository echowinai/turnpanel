import { GlobeAltIcon, PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { AnimatePresence, fold, m, useDisclosureTransition } from "../motion";
import { type BrowserTab, ownerLabel, tabLabel } from "./useBrowserLive";

/**
 * The browser's tabs (v1's tab strip): real tabs with `aria-selected`, keyboard reachable, a visible
 * focus ring. Choosing one shows it in the live view. Shown only with more than one tab unless `always`,
 * so a single-tab card keeps its chrome still. A tab names its job in its tooltip.
 */
export function TabStrip({
  tabs,
  watching,
  onSelect,
  size = "md",
  animated = true,
  always = false,
  ownerName,
  onNew,
  onClose,
  disabledReason = null,
  chrome = false,
}: {
  tabs: BrowserTab[];
  watching: string | null;
  onSelect(tabId: string): void;
  /** Compact rows for the small floating card; full rows elsewhere. */
  size?: "sm" | "md";
  /**
   * Fold the strip in and out. Off where the card measures its own chrome to size itself, so the
   * measurement never lands on a frame mid-fold.
   */
  animated?: boolean;
  always?: boolean;
  ownerName?: (owner: string) => string | undefined;
  /** Shows a New tab button after the tabs. */
  onNew?: () => void;
  /** Shows a close button on each tab; middle-click closes too. */
  onClose?: (tabId: string) => void;
  /** Why opening and closing tabs is off now (it goes in their tooltips), or null when they work. */
  disabledReason?: string | null;
  /**
   * Tabs as a desktop browser draws them (the Browser page): on a darker band, the selected one in the toolbar's
   * colour and joined to it, the others divided by thin lines.
   */
  chrome?: boolean;
}) {
  const disclosure = useDisclosureTransition();
  const show = always ? tabs.length > 0 || onNew !== undefined : tabs.length > 1;
  const rowHeight = size === "sm" ? "h-6" : "h-7 coarse:h-11";
  const tabWidth = chrome ? "w-52 max-sm:w-36" : size === "sm" ? "w-32" : "w-40";

  const strip = show ? (
    <div
      className={
        chrome
          ? "flex min-h-10 shrink-0 items-end gap-1 overflow-x-auto bg-well px-2 pt-1.5"
          : `flex shrink-0 items-stretch gap-1 overflow-x-auto bg-sheet px-2 py-1 ${size === "sm" ? "min-h-8" : "min-h-9"}`
      }
    >
      <div
        role="tablist"
        aria-label="Browser tabs"
        className={`flex shrink-0 items-stretch ${chrome ? "gap-0" : "gap-1"}`}
      >
        {tabs.map((tab) => {
          const active = tab.tabId === watching;
          // A person's tab never shows its raw owner id, even where no names are passed in (the job's card).
          const owner = ownerName?.(tab.owner) ?? ownerLabel(tab.owner, {}) ?? (tab.owner || "no job");
          const why = disabledReason ? ` (${disabledReason})` : "";
          return (
            <div
              key={tab.tabId}
              className={`group relative flex min-w-0 shrink-0 items-stretch transition-colors duration-150 ${tabWidth} ${
                chrome
                  ? active
                    ? "rounded-t-md bg-sheet text-ink"
                    : "rounded-t-md text-ink-muted after:absolute after:top-2 after:right-0 after:bottom-2 after:w-px after:bg-line hover:bg-sheet/60 hover:text-ink hover:after:opacity-0"
                  : `rounded-full ${active ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"}`
              }`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                title={`${tab.url || "New tab"} (${owner})`}
                onMouseDown={(e) => {
                  // Middle button: no autoscroll cursor, the click closes.
                  if (onClose && e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (onClose && e.button === 1 && !disabledReason) onClose(tab.tabId);
                }}
                onClick={() => {
                  if (!active) onSelect(tab.tabId);
                }}
                className={`flex min-w-0 grow items-center gap-2 pl-3 outline-none focus-visible:ring-2 focus-visible:ring-splash/40 focus-visible:ring-inset ${chrome ? "h-8 rounded-t-md text-ui coarse:h-11" : `rounded-full text-micro ${rowHeight}`} ${onClose ? "pr-7 coarse:pr-11" : "pr-3"}`}
              >
                <GlobeAltIcon
                  className={`size-3 shrink-0 ${active ? "text-accent-deep" : ""}`}
                  aria-hidden="true"
                />
                <span className="min-w-0 grow truncate text-left">{tabLabel(tab)}</span>
                {tab.loading ? (
                  <span
                    className="inline-block size-2 shrink-0 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent"
                    role="img"
                    aria-label="Loading"
                  />
                ) : null}
              </button>
              {onClose ? (
                <button
                  type="button"
                  aria-label={`Close ${tabLabel(tab)}`}
                  title={`Close tab${why}`}
                  disabled={disabledReason !== null}
                  onClick={() => onClose(tab.tabId)}
                  className={`absolute top-1/2 right-1 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-ink-muted outline-none transition-opacity duration-150 hover:bg-line hover:text-ink focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-splash/40 disabled:opacity-40 coarse:size-9 ${
                    active ? "opacity-100" : "opacity-0 group-hover:opacity-100 coarse:opacity-100"
                  }`}
                >
                  <XMarkIcon className="size-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {onNew ? (
        <button
          type="button"
          aria-label="New tab"
          title={`New tab${disabledReason ? ` (${disabledReason})` : ""}`}
          disabled={disabledReason !== null}
          onClick={onNew}
          className={`ml-1 inline-flex shrink-0 items-center justify-center self-center rounded-full text-ink outline-none transition-colors duration-150 hover:bg-wash hover:text-ink focus-visible:ring-2 focus-visible:ring-splash/40 disabled:opacity-40 disabled:hover:bg-transparent ${size === "sm" ? "size-6" : "size-8 coarse:size-11"}`}
        >
          <PlusIcon className={size === "sm" ? "size-4" : "size-5"} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  ) : null;

  if (!animated) return strip;
  return (
    <AnimatePresence initial={false}>
      {show ? (
        <m.div
          key="browser-tab-strip"
          variants={fold}
          initial="closed"
          animate="open"
          exit="closed"
          transition={disclosure}
          className="shrink-0 overflow-hidden"
        >
          {strip}
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
