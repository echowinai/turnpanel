import { MagnifyingGlassIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import type { BrowserLive } from "./useBrowserLive";

/** Where words that aren't an address are searched. The person's own browsing: a page the remote browser opens. */
const SEARCH = "https://duckduckgo.com/?q=";

/** A tab with nothing loaded yet: what Chromium shows as a white page, and the new-tab page covers. */
export const isBlankTab = (url: string | undefined): boolean => !url || url === "about:blank";

/**
 * What typing in the address bar means, as in a browser: an address (with or without its scheme, a host with a dot,
 * localhost or an IP, and a port or path) is opened, anything else is searched.
 */
export function addressOrSearch(text: string): string {
  const t = text.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t;
  if (!/\s/.test(t) && /^(localhost|\d{1,3}(\.\d{1,3}){3}|[^/:?#]+\.[a-z]{2,})(:\d+)?([/?#].*)?$/i.test(t))
    return t;
  return `${SEARCH}${encodeURIComponent(t)}`;
}

/**
 * The page a new tab shows (screens.md, Browser): drawn by TurnPanel over the empty tab instead of Chromium's white
 * page. A big box to search or go to an address, and the sites that keep app data in the space's browser (where its
 * sign-ins are), one click away.
 * The toolbar's address keeps the focus a new tab gives it, as in a browser.
 */
export function NewTabPage({
  live,
  sites = [],
}: {
  live: BrowserLive;
  sites?: readonly { domain: string }[];
}) {
  const [text, setText] = useState("");
  const off = live.chromeOff;
  const tiles = sites.slice(0, 8);
  const go = (url: string) => {
    if (!off) live.go(url);
  };
  return (
    <div
      data-new-tab-page=""
      className="absolute inset-0 flex flex-col items-center overflow-y-auto bg-sheet px-6 pt-[clamp(1rem,14dvh,5rem)] pb-10"
    >
      <h2 className="font-display text-h2 font-semibold text-ink">New tab</h2>
      <p className="mt-1 text-center text-ui text-ink-muted">
        {live.state?.status === "stopped"
          ? "The browser is off. It starts when you open a page."
          : "Search the web or go to an address in the space's browser."}
      </p>
      <form
        className="relative mt-6 w-full max-w-[560px]"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) go(addressOrSearch(text));
        }}
      >
        <MagnifyingGlassIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-4 size-5 -translate-y-1/2 text-ink-subtle"
        />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={Boolean(off)}
          aria-label="Search or enter an address"
          placeholder={off ? off : "Search or enter an address"}
          enterKeyHint="go"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="h-12 w-full rounded-full border border-line bg-well pr-5 pl-12 text-body text-ink transition-[background-color,border-color,box-shadow] duration-150 placeholder:text-ink-subtle hover:bg-wash focus:border-splash/50 focus:bg-sheet focus:outline-none focus:ring-3 focus:ring-splash/20 disabled:cursor-not-allowed disabled:opacity-60"
        />
      </form>
      {tiles.length > 0 ? (
        <section aria-label="Your sites" className="mt-10 w-full max-w-[560px]">
          <h3 className="mb-3 text-center text-micro font-semibold text-ink-subtle">Your sites</h3>
          <ul className="grid grid-cols-4 gap-3 max-sm:grid-cols-3">
            {tiles.map((site) => (
              <li key={site.domain}>
                <button
                  type="button"
                  disabled={Boolean(off)}
                  title={site.domain}
                  onClick={() => go(`https://${site.domain}`)}
                  className="group flex w-full flex-col items-center gap-2 rounded-md p-3 text-micro text-ink-muted outline-none transition-colors duration-150 hover:bg-wash hover:text-ink focus-visible:ring-2 focus-visible:ring-splash/40 disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    className="flex size-11 items-center justify-center rounded-full bg-well font-display text-h3 font-semibold text-ink-muted group-hover:bg-sheet"
                  >
                    {site.domain
                      .replace(/^www\./, "")
                      .charAt(0)
                      .toUpperCase()}
                  </span>
                  <span className="w-full truncate text-center">{site.domain.replace(/^www\./, "")}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
