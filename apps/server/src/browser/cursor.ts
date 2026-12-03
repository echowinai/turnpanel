/**
 * The mouse pointer the page under the person's mouse asks for (browser.md section 3), so the live view can draw the
 * real one: a hand on a link, a text bar over text, the arrow elsewhere. Chrome tells DevTools nothing about its
 * cursor, so the page is asked what is under the point, the way the browser itself decides.
 */

/** CSS cursor keywords the view may draw; anything else (an image cursor, a typo) becomes the arrow. */
const KEYWORDS = new Set([
  "default",
  "pointer",
  "text",
  "vertical-text",
  "crosshair",
  "move",
  "grab",
  "grabbing",
  "not-allowed",
  "no-drop",
  "wait",
  "progress",
  "help",
  "context-menu",
  "cell",
  "copy",
  "alias",
  "zoom-in",
  "zoom-out",
  "none",
  "col-resize",
  "row-resize",
  "n-resize",
  "s-resize",
  "e-resize",
  "w-resize",
  "ne-resize",
  "nw-resize",
  "se-resize",
  "sw-resize",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "all-scroll",
]);

/** A page's cursor value as one keyword: an image cursor's own fallback keyword, else the arrow. */
export function cursorKeyword(value: unknown): string {
  if (typeof value !== "string") return "default";
  const last = value.split(",").at(-1)?.trim().toLowerCase() ?? "";
  return KEYWORDS.has(last) ? last : "default";
}

/**
 * What runs in the page: the element's computed cursor, and for `auto` the browser's own rule (a text bar in a text
 * field or over a run of text, the arrow elsewhere). Coordinates are the page's CSS pixels.
 */
export function cursorProbe(x: number, y: number): string {
  return `(() => {
  const x = ${Math.round(x)}, y = ${Math.round(y)};
  const el = document.elementFromPoint(x, y);
  if (!el) return "default";
  const c = getComputedStyle(el).cursor;
  if (c && c !== "auto") return c;
  if (el.closest('textarea, [contenteditable=""], [contenteditable="true"], input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file]):not([type=image])')) return "text";
  const at = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
  if (at && at.startContainer.nodeType === 3) {
    const run = document.createRange();
    run.selectNodeContents(at.startContainer);
    for (const b of run.getClientRects()) if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return "text";
  }
  return "default";
})()`;
}
