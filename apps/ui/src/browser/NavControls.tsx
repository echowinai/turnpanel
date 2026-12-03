import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowRightIcon,
  ExclamationTriangleIcon,
  LockClosedIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { type Ref, useEffect, useState } from "react";
import { addressOrSearch } from "./NewTabPage";
import type { BrowserLive } from "./useBrowserLive";

/** Ghost icon buttons for the browser's chrome, per chrome size (v1's nav buttons). */
const NAV_BUTTON_SIZE = {
  /** The floating card's header: 20px, 44px under a coarse pointer so touch keeps a Back. */
  xs: "size-5 coarse:size-11",
  /** The side column's header. */
  sm: "size-6 coarse:size-11",
  /** The Browser page. */
  md: "size-8 coarse:size-11",
} as const;

export const navButtonClass = (size: keyof typeof NAV_BUTTON_SIZE): string =>
  `inline-flex shrink-0 items-center justify-center rounded-sm text-ink-muted transition-colors duration-150 hover:bg-wash hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${NAV_BUTTON_SIZE[size]}`;

/**
 * Back, forward and reload for the watched tab (Stop while it loads). They drive the page, so they need control,
 * as every other input does (browser.md section 3): when nobody has it they take it first; when someone else
 * does, they are off and say so in their tooltip.
 */
export function NavControls({ live, size }: { live: BrowserLive; size: keyof typeof NAV_BUTTON_SIZE }) {
  const icon = size === "xs" ? "size-3" : "size-4";
  const off = live.chromeOff !== null || !live.watched;
  const why = live.chromeOff ? ` (${live.chromeOff})` : "";
  return (
    <>
      <button
        type="button"
        onClick={() => live.act({ type: "history", action: "back" })}
        disabled={off}
        title={`Back${why}`}
        aria-label="Back"
        className={navButtonClass(size)}
      >
        <ArrowLeftIcon className={icon} aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={() => live.act({ type: "history", action: "forward" })}
        disabled={off}
        title={`Forward${why}`}
        aria-label="Forward"
        className={`${navButtonClass(size)} max-sm:hidden`}
      >
        <ArrowRightIcon className={icon} aria-hidden="true" />
      </button>
      {live.watched?.loading ? (
        <button
          type="button"
          onClick={() => live.act({ type: "history", action: "stop" })}
          disabled={off}
          title={`Stop loading${why}`}
          aria-label="Stop"
          className={navButtonClass(size)}
        >
          <XMarkIcon className={icon} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => live.act({ type: "history", action: "reload" })}
          disabled={off}
          title={`Reload${why}`}
          aria-label="Reload"
          className={navButtonClass(size)}
        >
          <ArrowPathIcon className={icon} aria-hidden="true" />
        </button>
      )}
    </>
  );
}

/** What the address says about the page's connection: a lock, a warning for plain http, a magnifier for none. */
function Security({ url }: { url: string }) {
  const cls = "pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2";
  if (url.startsWith("https://"))
    return (
      <span role="img" aria-label="Secure connection" title="Secure connection">
        <LockClosedIcon className={`${cls} text-ink-subtle`} />
      </span>
    );
  if (url.startsWith("http://"))
    return (
      <span role="img" aria-label="Not secure" title="Not secure">
        <ExclamationTriangleIcon className={`${cls} text-warning`} />
      </span>
    );
  return <MagnifyingGlassIcon className={`${cls} text-ink-subtle`} aria-hidden="true" />;
}

/**
 * The watched tab's address. It mirrors the page while nobody edits it. Enter on an address opens it and on words
 * searches (http and https only, checked by the server); with no tab open it opens one, and when nobody has control
 * that takes it first (browser.md section 3). Focusing selects the address; Escape puts it back.
 */
export function UrlBar({
  live,
  compact = false,
  inputRef,
}: {
  live: BrowserLive;
  compact?: boolean;
  /** For the page to focus the address (Cmd or Ctrl+L, a new tab). */
  inputRef?: Ref<HTMLInputElement>;
}) {
  const shown = live.watched?.url ?? "";
  // A tab that has not been anywhere shows an empty address, not about:blank.
  const url = shown === "about:blank" ? "" : shown;
  const tabId = live.watched?.tabId;
  const [draft, setDraft] = useState(url);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(url);
  }, [url, focused]);
  // Another tab is another address, even while the field has focus (a new tab starts empty).
  useEffect(() => {
    setDraft(url);
  }, [tabId]);
  const mine = live.chromeOff === null;
  return (
    <form
      className="relative min-w-0 grow"
      onSubmit={(e) => {
        e.preventDefault();
        const target = draft.trim();
        if (target && mine) live.go(addressOrSearch(target));
        (document.activeElement as HTMLElement | null)?.blur?.();
      }}
    >
      <Security url={url} />
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => {
          setFocused(true);
          e.currentTarget.select();
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          // The first Escape puts the page's address back; the next leaves the field.
          if (draft !== url) {
            setDraft(url);
            e.currentTarget.select();
          } else e.currentTarget.blur();
        }}
        readOnly={!mine}
        aria-label="Address"
        title={mine ? url || undefined : url ? `${url} (${live.chromeOff})` : undefined}
        placeholder={mine ? "Search or enter an address" : (live.chromeOff ?? "No page open")}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className={`w-full min-w-0 rounded-full border border-transparent bg-well pr-4 pl-9 font-mono text-micro text-ink transition-[background-color,border-color,box-shadow] duration-150 placeholder:font-sans placeholder:text-ink-subtle read-only:cursor-default hover:bg-wash focus:border-splash/50 focus:bg-sheet focus:outline-none focus:ring-3 focus:ring-splash/20 read-only:focus:ring-0 ${compact ? "h-6" : "h-8 coarse:h-11"}`}
      />
    </form>
  );
}
