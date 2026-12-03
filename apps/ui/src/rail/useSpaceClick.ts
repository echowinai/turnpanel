import { type MouseEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useTool } from "../api/hooks";
import { spaceHomePath, spaceOpenPath } from "../apps/home";
import { useSession } from "../auth/session";
import { placeTarget, readPlace } from "../spaces/resume";

/** How long a single click on a tile waits for a second one before it opens the space. */
export const DOUBLE_CLICK_MS = 300;

/**
 * Clicks on a space's rail tile (screens.md section 1, ticket #52). A single click opens the space where the person
 * left off, as the tile's link always has; a double click opens its Home app. So the first click of a double click
 * never jumps somewhere first, a mouse click waits DOUBLE_CLICK_MS for a second one, but only when the two would land
 * in different places: the space has a Home app and the person was last somewhere else in it. Otherwise it opens at
 * once, unchanged. Touch, pen, the keyboard and modified clicks (a new tab) keep the link's own behaviour: a double
 * tap would fight the browser's zoom, so the shortcut is for the mouse only.
 */
export function useSpaceClick(spaceId: string, onNavigate?: () => void) {
  const navigate = useNavigate();
  const me = useSession().data;
  // The Home app is read once the pointer comes near the tile, so the rail doesn't ask every space up front.
  const [near, setNear] = useState(false);
  const home = useTool("apps.home", {}, { space: spaceId, enabled: near, retry: false, staleTime: 30_000 });
  const pointer = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const onPointerEnter = useCallback(() => setNear(true), []);
  const onPointerDown = useCallback((e: PointerEvent) => {
    pointer.current = e.pointerType;
    setNear(true);
  }, []);

  const onClick = useCallback(
    (e: MouseEvent) => {
      const plain = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
      if (!plain || pointer.current !== "mouse" || e.detail === 0) {
        onNavigate?.();
        return;
      }
      if (e.detail >= 2) {
        e.preventDefault();
        cancel();
        navigate(spaceHomePath(spaceId));
        onNavigate?.();
        return;
      }
      const homeAppId = home.data?.appId ?? null;
      const place = me ? readPlace(me.id, spaceId) : null;
      const resumed = place ? placeTarget(place.path) : null;
      const elsewhere =
        homeAppId !== null && place !== null && !(resumed?.kind === "app" && resumed.id === homeAppId);
      if (!elsewhere) {
        onNavigate?.();
        return;
      }
      e.preventDefault();
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        navigate(spaceOpenPath(spaceId));
        onNavigate?.();
      }, DOUBLE_CLICK_MS);
    },
    [cancel, home.data, me, navigate, onNavigate, spaceId],
  );

  return { onPointerEnter, onPointerDown, onClick };
}
