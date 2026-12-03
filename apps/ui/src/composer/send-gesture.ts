/**
 * The composer's one primary circle is Send while there is something to send
 * and the voice control otherwise ("One primary circle, three jobs"). Send fires on pointerdown so a soft keyboard's blur cannot eat the
 * tap, which means the draft clears and the circle turns into the voice
 * control WHILE the finger is still down. The click the browser synthesizes on
 * release (iOS WebKit fires it even after a preventDefaulted pointerdown, and
 * after the whole hold on a long press) then lands on the voice control and
 * starts a session nobody asked for.
 *
 * This guard answers "is this click the tail of a pointer send?" by gesture
 * identity, not by a cooldown alone, so a person who sends and then presses
 * voice straight away is never ignored:
 *  - a click with `detail === 0` is a keyboard or assistive activation, no
 *    pointer made it, so it can never be a send's tail;
 *  - a voice click preceded by a pointerdown ON the voice control is that
 *    press's own click;
 *  - only a pointer click with no press of its own, arriving between the
 *    send's pointerdown and its release plus the ghost-click window, is the
 *    tail. A release that is never observed expires on its own.
 * Send's own click after its pointerdown is always the tail (the pointerdown
 * already sent).
 *
 * Pure and renderer-safe; times are whatever monotonic clock the caller uses.
 */

/** How long after a pointer release its synthesized click may still arrive. */
export const COMPOSER_GHOST_CLICK_MS = 400;

/** A pointer send whose release was never observed stops guarding after this. */
export const COMPOSER_SEND_GESTURE_MAX_MS = 10_000;

/** What a click handler knows about the click it was handed. */
export interface ComposerClick {
  /** `MouseEvent.detail`: 0 for keyboard / assistive activation. */
  detail: number;
}

export interface ComposerSendGestureGuard {
  /** A pointer pressed Send and the send went out on pointerdown. */
  pointerSendStarted(now: number): void;
  /** That pointer was released or cancelled (anywhere on the page). */
  pointerReleased(now: number): void;
  /** A pointer went down on the voice control itself: a new gesture. */
  voicePointerDown(): void;
  /** True when a click on Send is the trailing half of its own pointer send. */
  sendClickIsTail(now: number, click: ComposerClick): boolean;
  /** True when a click on voice is a send's tail rather than a voice press. */
  voiceClickIsTail(now: number, click: ComposerClick): boolean;
}

export const createComposerSendGestureGuard = (): ComposerSendGestureGuard => {
  let startedAt: number | null = null;
  let releasedAt: number | null = null;
  let voicePressed = false;
  const live = (now: number): boolean => {
    if (startedAt === null) return false;
    const on =
      releasedAt === null
        ? now - startedAt < COMPOSER_SEND_GESTURE_MAX_MS
        : now - releasedAt < COMPOSER_GHOST_CLICK_MS;
    if (!on) {
      startedAt = null;
      releasedAt = null;
    }
    return on;
  };
  return {
    pointerSendStarted(now) {
      startedAt = now;
      releasedAt = null;
      // Whatever press voice last saw is over; its click can't follow this.
      voicePressed = false;
    },
    pointerReleased(now) {
      if (startedAt === null || releasedAt !== null) return;
      releasedAt = now;
    },
    voicePointerDown() {
      voicePressed = true;
    },
    sendClickIsTail(now, click) {
      if (click.detail === 0) return false;
      return live(now);
    },
    voiceClickIsTail(now, click) {
      if (click.detail === 0) return false;
      if (voicePressed) {
        voicePressed = false;
        return false;
      }
      return live(now);
    },
  };
};
