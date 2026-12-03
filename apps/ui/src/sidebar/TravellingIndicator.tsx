import { useLayoutEffect, useRef } from "react";

/**
 * Travelling selection (v1's TravellingIndicator): ONE indicator per list that moves to the selected item on a
 * spring instead of a fill that vanishes from one row and reappears on the next. The indicator itself is the
 * selected item's own `::before` (sidebar.css), so it is always exactly that item's box. This adds the travel:
 * as the first child of a list, it plays a transform-only FLIP on the new item's `::before` from the old
 * item's box, through the Web Animations API. Skipped under reduced motion and where a browser can't animate
 * a pseudo-element, which leaves the plain, instant selection.
 */
export function TravellingIndicator({ selector }: { selector: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const list = ref.current?.parentElement;
    if (!list) return;
    const canAnimate = typeof KeyframeEffect !== "undefined" && "pseudoElement" in KeyframeEffect.prototype;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let current = list.querySelector<HTMLElement>(selector);
    let lastBox = current?.getBoundingClientRect() ?? null;
    const follow = (): void => {
      const next = list.querySelector<HTMLElement>(selector);
      if (next === current) {
        if (next) lastBox = next.getBoundingClientRect();
        return;
      }
      // Where the pill leaves from: the old item where it still stands, else the last box it was seen in.
      const from = current?.isConnected ? current.getBoundingClientRect() : lastBox;
      current = next;
      if (!next) return;
      const to = next.getBoundingClientRect();
      lastBox = to;
      if (!from || !canAnimate || reduced?.matches) return;
      if (!to.width || !to.height || !from.width || !from.height) return;
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      try {
        next.animate(
          [
            {
              transformOrigin: "0 0",
              transform: `translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`,
            },
            { transformOrigin: "0 0", transform: "none" },
          ],
          { pseudoElement: "::before", duration: 420, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
        );
      } catch {
        // The plain selection is already on screen.
      }
    };
    const mutations = new MutationObserver(follow);
    mutations.observe(list, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "data-rail-selected"],
    });
    return () => mutations.disconnect();
  }, [selector]);
  return <span ref={ref} hidden aria-hidden="true" data-travelling-indicator />;
}

export const PANEL_ROW_ACTIVE = ".panel-row-active";
/** What a panel list mounts as its first child so its raised pill travels between rows. */
export const PanelRowIndicator = () => <TravellingIndicator selector={PANEL_ROW_ACTIVE} />;
