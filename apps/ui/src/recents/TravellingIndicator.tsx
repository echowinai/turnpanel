import { useLayoutEffect, useRef } from "react";

/**
 * Travelling selection (v1's `TravellingIndicator`): ONE indicator per list that moves to the selected item on a
 * spring, instead of a fill that vanishes from one row and reappears on the next.
 *
 * The indicator itself is the selected item's own `::before`, so it is always exactly the selected item's box;
 * selection never depends on this component. What this adds is the travel: dropped in as the first child of a
 * list, when the selection moves it plays a FLIP on the new item's `::before` through the Web Animations API.
 * Transform only, so nothing is laid out around it; skipped under reduced motion and where a browser cannot
 * animate a pseudo-element, which leaves the plain, instant selection.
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
    const follow = () => {
      const next = list.querySelector<HTMLElement>(selector);
      if (next === current) {
        if (next) lastBox = next.getBoundingClientRect();
        return;
      }
      // Where the pill is leaving from: the old item where it still stands, else the last box it was seen in.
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
      attributeFilter: ["data-recent-active"],
    });
    return () => mutations.disconnect();
  }, [selector]);
  return <span ref={ref} hidden aria-hidden="true" />;
}
