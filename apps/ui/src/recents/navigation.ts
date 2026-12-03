import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

export type RecentDirection = -1 | 1;

/** Position in the displayed list, with no wrapping. A page outside the list starts at the corresponding end. */
export function adjacentJob<T extends { id: string }>(
  rows: readonly T[],
  current: string | null,
  direction: RecentDirection,
): T | undefined {
  const index = rows.findIndex((row) => row.id === current);
  if (index < 0) return direction === 1 ? rows[0] : rows.at(-1);
  return rows[Math.max(0, Math.min(rows.length - 1, index + direction))];
}

/** Retain key presses while the folded Recent page mounts or loads its rows. */
export function createRecentNavigation() {
  let receiver: ((direction: RecentDirection) => void) | null = null;
  let queued: RecentDirection[] = [];
  let destination: string | null = null;
  return {
    opening(path: string) {
      destination = path;
    },
    didOpen(path: string) {
      const opened = path === destination;
      destination = null;
      return opened;
    },
    step(direction: RecentDirection) {
      if (receiver) receiver(direction);
      else queued.push(direction);
    },
    listen(next: (direction: RecentDirection) => void) {
      receiver = next;
      const pending = queued;
      queued = [];
      pending.forEach(next);
      return () => {
        if (receiver === next) receiver = null;
      };
    },
  };
}

export const RecentNavigationContext = createContext<ReturnType<typeof createRecentNavigation> | null>(null);

/** Move the highlight now, but only load the last thread after key repeat settles. */
export function useRecentNavigation(
  rows: readonly { id: string; spaceId: string }[],
  openId: string | null,
  ready: boolean,
) {
  const channel = useContext(RecentNavigationContext);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [preview, setPreview] = useState<{ id: string; from: string } | null>(null);
  // The path the last settled press opened, so its arrival is told apart from a click elsewhere.
  const opened = useRef<string | null>(null);
  // Until the effect below catches up, the page a press opened arriving keeps the highlight on any later press.
  const activeId =
    preview && (preview.from === pathname || pathname === opened.current) ? preview.id : openId;
  const latest = useRef({ rows, activeId, pathname });
  latest.current = { rows, activeId, pathname };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(() => {
    if (!channel || !ready) return;
    return channel.listen((direction) => {
      const current = latest.current;
      const next = adjacentJob(current.rows, current.activeId, direction);
      if (!next) return;
      // Synchronous cursor: several events in one render still advance one row per press.
      latest.current = { ...current, activeId: next.id };
      setPreview({ id: next.id, from: current.pathname });
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        if (!latest.current.rows.some((row) => row.id === next.id)) {
          setPreview(null);
          return;
        }
        const path = `/spaces/${next.spaceId}/jobs/${next.id}`;
        opened.current = path;
        channel.opening(path);
        go.current(path);
      }, 180);
    });
  }, [channel, ready]);
  // A press waiting for key repeat to settle outlives the listener being set up again (the router hands out a new
  // navigate as the page changes) and goes only with the list itself.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  // Clicking or otherwise navigating elsewhere cancels a pending keyboard selection. The page an earlier press
  // opened arriving does not: a press made while it loaded still stands, and its highlight moves to the new page.
  useEffect(() => {
    const ours = pathname === opened.current;
    opened.current = null;
    if (!timer.current) return;
    if (ours) {
      setPreview((p) => (p ? { ...p, from: pathname } : p));
      return;
    }
    clearTimeout(timer.current);
    timer.current = null;
  }, [pathname]);
  return activeId;
}
