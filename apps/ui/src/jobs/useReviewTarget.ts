import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

/** Repeating a deep link is a fresh request for focus, including within the same page. */
export function useReviewTarget<T extends HTMLElement>(param: string, id: string | undefined) {
  const ref = useRef<T>(null);
  const { search, key } = useLocation();
  useEffect(() => {
    if (!id || new URLSearchParams(search).get(param) !== id) return;
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView?.({ block: "center" });
  }, [param, id, search, key]);
  return ref;
}
