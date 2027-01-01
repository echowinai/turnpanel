/**
 * The tour that follows setup: a short walk over the real controls (the rail, Director, apps, the composer, the model picker
 * and recents), shown once and replayable from the workspace menu. Pure, so the gate, the geometry and the
 * keyboard rules can be tested without a DOM.
 *
 * Completion is stored in the signed-in person's server preferences, across devices.
 */

/**
 * Bump this when a step is added or changed enough that people who finished an older tour should see it
 * again. Finishing or skipping at the current version is what stops the tour from showing itself.
 */
export const WALKTHROUGH_VERSION = 1;

export type WalkthroughStepId =
  | "rail"
  | "director"
  | "apps"
  | "composer"
  | "model"
  | "recents"
  | "gestures"
  | "widgets";
export type WalkthroughLocation = "main" | "left" | "right" | "top" | "composer";

/**
 * The real control each step points at, found by attributes it already carries. A step whose control isn't on
 * screen is skipped after its drawer has opened and layout has settled.
 */
export const WALKTHROUGH_ANCHORS: Record<WalkthroughStepId, string> = {
  gestures: "header[data-title-bar-colour]",
  widgets: '[aria-label="Edit widgets"]',
  rail: 'nav[aria-label="Spaces"] a[data-rail-current], nav[aria-label="Spaces"] a[href^="/spaces/"]',
  director: "[data-rail-director]",
  apps: 'nav[aria-label="Space pages"]',
  composer: 'form[aria-label="Message"]',
  model: '[data-launch-picker][aria-label^="Model:"], form[aria-label="Message"] [aria-label^="Model"]',
  recents: "[data-recent-jobs]",
};

export interface WalkthroughStepContent {
  id: WalkthroughStepId;
  emoji: string;
  title: string;
  body: string;
  location: WalkthroughLocation;
  mobileOnly?: boolean;
}

export const WALKTHROUGH_CONTENT: readonly WalkthroughStepContent[] = [
  {
    id: "gestures",
    emoji: "👆",
    title: "Your sidebars",
    body: "Swipe in from the left edge for spaces and jobs, or the right edge for Recent and widgets. You can also tap the menu and clock buttons at the top.",
    location: "top",
    mobileOnly: true,
  },
  {
    id: "rail",
    location: "left",
    emoji: "🗂️",
    title: "Spaces",
    body: "A space keeps related jobs, files, memory and tools together. Switch spaces here.",
  },
  {
    id: "director",
    location: "left",
    emoji: "🪐",
    title: "Director",
    body: "Ask Director to coordinate jobs across spaces. Open Canvas for live results and review automation approvals right in the conversation.",
  },
  {
    id: "apps",
    location: "left",
    emoji: "🧩",
    title: "Your apps",
    body: "Open apps and space tools here. Choose Edit apps to drag shortcuts into order, hide them or bring them back.",
  },
  {
    id: "composer",
    location: "composer",
    emoji: "💬",
    title: "Start a job",
    body: "Describe what you want or attach files. Check the agent, permissions and working folder below before you start.",
  },
  {
    id: "model",
    location: "composer",
    emoji: "🧠",
    title: "Choose a model",
    body: "Choose a model for this job. The available models depend on the harness you select.",
  },
  {
    id: "recents",
    location: "right",
    emoji: "🕘",
    title: "Recent jobs",
    body: "Your latest jobs from every space, with what needs you first.",
  },
  {
    id: "widgets",
    emoji: "🧩",
    title: "Widgets",
    body: "Check your computer and space here. Swipe between Recent and widgets, and use Edit widgets to choose what you see.",
    location: "right",
    mobileOnly: true,
  },
];

/** Only an explicit finish or dismissal consumes this version of the tour. */
export const shouldShowWalkthrough = (version: number): boolean => version < WALKTHROUGH_VERSION;

/** Fired to replay the tour from anywhere (the workspace menu). */
export const START_WALKTHROUGH_EVENT = "turnpanel:start-walkthrough";

export function requestWalkthrough(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(START_WALKTHROUGH_EVENT));
}

export interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * The four rectangles that fill the viewport around a cutout. The dimming is drawn as four bands, never as
 * one layer with a hole, so nothing sits over the highlighted control and a click there reaches it.
 */
export function scrimBands(ring: Box, viewport: { width: number; height: number }) {
  const bottom = ring.top + ring.height;
  const right = ring.left + ring.width;
  return {
    top: { top: 0, left: 0, width: viewport.width, height: Math.max(0, ring.top) },
    bottom: { top: bottom, left: 0, width: viewport.width, height: Math.max(0, viewport.height - bottom) },
    left: { top: ring.top, left: 0, width: Math.max(0, ring.left), height: ring.height },
    right: { top: ring.top, left: right, width: Math.max(0, viewport.width - right), height: ring.height },
  };
}

/** A line from the card to the control, stopping short of both so the control stays clear. */
export function arrowBetween(card: Box, target: Box) {
  const from = { x: card.left + card.width / 2, y: card.top + card.height / 2 };
  const to = { x: target.left + target.width / 2, y: target.top + target.height / 2 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (!length) return null;
  const edge = (box: Box) =>
    Math.min(dx ? box.width / 2 / Math.abs(dx) : Infinity, dy ? box.height / 2 / Math.abs(dy) : Infinity);
  const start = edge(card);
  const end = 1 - edge(target) - 8 / length;
  if (end <= start) return null;
  return { x1: from.x + dx * start, y1: from.y + dy * start, x2: from.x + dx * end, y2: from.y + dy * end };
}

export type WalkthroughKey = "next" | "back" | "skip" | null;

/**
 * What a key does to the tour. Enter is "next" only when focus is not on a button of its own: a focused
 * Skip or Back owns its Enter, so the tour must not turn it into "next".
 */
export function walkthroughKey(key: string, onInteractive: boolean): WalkthroughKey {
  if (key === "Escape") return "skip";
  if (key === "ArrowRight") return "next";
  if (key === "ArrowLeft") return "back";
  if (key === "Enter" && !onInteractive) return "next";
  return null;
}

/** Where the card goes: below the control, above it when there is no room, in the middle when neither fits. */
export function placeCard(
  target: Box,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 12,
  gap = 40,
): { top: number; left: number } {
  // Tall sidebar targets need the card beside them, leaving the whole control usable.
  if (
    target.top + target.height + gap + card.height > viewport.height - margin &&
    target.top - gap - card.height < margin
  ) {
    const right = target.left + target.width + gap;
    const left = target.left - gap - card.width;
    const top = Math.max(margin, Math.min(target.top, viewport.height - card.height - margin));
    if (right + card.width <= viewport.width - margin) return { top, left: right };
    if (left >= margin) return { top, left };
  }
  let top = target.top + target.height + gap;
  if (top + card.height > viewport.height - margin) {
    const above = target.top - card.height - gap;
    top = above >= margin ? above : Math.max(margin, (viewport.height - card.height) / 2);
  }
  const left = Math.min(
    Math.max(margin, target.left),
    Math.max(margin, viewport.width - card.width - margin),
  );
  return { top, left };
}

/** A phone card uses the larger clear vertical region, scrolling its contents when necessary. */
export function placeMobileCard(
  target: Box,
  card: { width: number; height: number },
  bounds: { top: number; left: number; right: number; bottom: number },
): { top: number; left: number; maxHeight: number; maxWidth: number } | null {
  const below = bounds.bottom - target.top - target.height - 12;
  const above = target.top - bounds.top - 12;
  const room = Math.max(above, below);
  if (room < 100) return null;
  const width = Math.min(card.width, bounds.right - bounds.left);
  const height = Math.min(card.height, room);
  return {
    top: below >= card.height || below >= above ? target.top + target.height + 12 : target.top - 12 - height,
    left: Math.max(bounds.left, Math.min(target.left, bounds.right - width)),
    maxHeight: room,
    maxWidth: bounds.right - bounds.left,
  };
}
