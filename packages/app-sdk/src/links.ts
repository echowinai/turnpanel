import { externalUrl } from "./protocol.js";

/**
 * Sends a click on an external link to the host (apps.md §2, "Links"). The app's page is sandboxed without popups
 * or top navigation, so a link with `target="_blank"` would do nothing and one to another site would replace the
 * app. The runtime catches both, after the app's own handlers (a link whose click the app cancelled stays
 * cancelled), and asks the host's `link.open` instead, which opens it in a new tab or the default browser.
 * A link with an unsafe scheme (`javascript:`, `file:`) and a new-tab target is stopped and logged.
 */
export function catchLinks(
  doc: Document,
  open: (url: string) => Promise<void>,
  warn: (text: string) => void,
): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || (e.type === "auxclick" && e.button !== 1)) return;
    const a = e.composedPath().find(isLink);
    if (!a || a.hasAttribute("download")) return;
    const raw = a.getAttribute("href") ?? "";
    const href = resolve(raw, doc.baseURI);
    const target = (a.getAttribute("target") ?? "").trim().toLowerCase();
    const newTab =
      (target !== "" && target !== "_self") || e.type === "auxclick" || e.ctrlKey || e.metaKey || e.shiftKey;
    const url = externalUrl(href);
    if (!url) {
      if (newTab && !raw.startsWith("#")) {
        e.preventDefault();
        warn(`A link to "${href.slice(0, 200)}" didn't open: apps can open https and http links only.`);
      }
      return;
    }
    if (!newTab && new URL(url).origin === doc.location?.origin) return;
    e.preventDefault();
    open(url).catch((error: unknown) =>
      warn(`A link to ${url} didn't open: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  doc.addEventListener("click", onClick);
  doc.addEventListener("auxclick", onClick);
  return () => {
    doc.removeEventListener("click", onClick);
    doc.removeEventListener("auxclick", onClick);
  };
}

/** An `<a>` (HTML or SVG) or `<area>` with an address. */
function isLink(n: EventTarget): n is Element {
  const el = n as Element;
  return (el.localName === "a" || el.localName === "area") && el.hasAttribute?.("href") === true;
}

function resolve(href: string, base: string): string {
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
}
