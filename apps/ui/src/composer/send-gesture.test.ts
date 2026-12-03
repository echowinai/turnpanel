import { describe, expect, it } from "vitest";
import {
  COMPOSER_GHOST_CLICK_MS,
  COMPOSER_SEND_GESTURE_MAX_MS,
  createComposerSendGestureGuard,
} from "./send-gesture";

const pointer = { detail: 1 };
const keyboard = { detail: 0 };

describe("the send gesture guard", () => {
  it("treats the click after a pointer send as that send's tail, for Send and for voice alike", () => {
    const g = createComposerSendGestureGuard();
    g.pointerSendStarted(0);
    expect(g.sendClickIsTail(10, pointer)).toBe(true);
    expect(g.voiceClickIsTail(10, pointer)).toBe(true);
  });

  it("never swallows a keyboard or assistive activation", () => {
    const g = createComposerSendGestureGuard();
    g.pointerSendStarted(0);
    expect(g.sendClickIsTail(10, keyboard)).toBe(false);
    expect(g.voiceClickIsTail(10, keyboard)).toBe(false);
  });

  it("lets a deliberate press on voice through right after a send", () => {
    const g = createComposerSendGestureGuard();
    g.pointerSendStarted(0);
    g.pointerReleased(50);
    g.voicePointerDown();
    expect(g.voiceClickIsTail(60, pointer)).toBe(false);
  });

  it("stops guarding once the ghost-click window has passed after the release", () => {
    const g = createComposerSendGestureGuard();
    g.pointerSendStarted(0);
    g.pointerReleased(100);
    expect(g.voiceClickIsTail(100 + COMPOSER_GHOST_CLICK_MS - 1, pointer)).toBe(true);
    g.pointerSendStarted(0);
    g.pointerReleased(100);
    expect(g.voiceClickIsTail(100 + COMPOSER_GHOST_CLICK_MS + 1, pointer)).toBe(false);
  });

  it("gives up on a release that is never seen", () => {
    const g = createComposerSendGestureGuard();
    g.pointerSendStarted(0);
    expect(g.sendClickIsTail(COMPOSER_SEND_GESTURE_MAX_MS - 1, pointer)).toBe(true);
    expect(g.sendClickIsTail(COMPOSER_SEND_GESTURE_MAX_MS + 1, pointer)).toBe(false);
  });
});
