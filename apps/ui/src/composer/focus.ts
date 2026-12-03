/**
 * Lets the sidebar (and other non-composer surfaces) select a chat without
 * popping the soft keyboard. the job page autofocuses the composer on
 * activeChatId changes; callers set a short suppress window first.
 */

let suppressUntilMs = 0;
let composerFocusPending = false;

export const FOCUS_COMPOSER_EVENT = "turnpanel:focus-composer";

/**
 * Focus the composer after a user action opens a job. Waiting through the next
 * paint lets React commit the selected or fresh job and lets transient UI such
 * as the space picker, its context menu, or the mobile drawer finish restoring
 * focus before the job page handles the request. Unlike passive autofocus, this
 * is intentional on mobile too. The pending bit also lets a newly mounted
 * the job page consume a request whose event fired before its listener attached.
 */
export const requestComposerFocus = (): void => {
  composerFocusPending = true;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT));
    });
  });
};

export const consumeComposerFocusRequest = (): boolean => {
  if (!composerFocusPending) return false;
  composerFocusPending = false;
  return true;
};

/** Block the job page composer autofocus until `ms` from now. */
export const suppressComposerAutofocus = (ms = 1000): void => {
  const until = Date.now() + ms;
  if (until > suppressUntilMs) suppressUntilMs = until;
};

/** True when the job page may autofocus the composer after a chat switch. */
export const canAutofocusComposer = (): boolean => Date.now() >= suppressUntilMs;

/**
 * Drop focus from any editable field so the software keyboard stays down.
 * Safe to call during a touch long-press.
 */
export const blurActiveEditable = (): void => {
  const el = document.activeElement;
  if (
    el instanceof HTMLElement &&
    (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)
  ) {
    el.blur();
  }
};
