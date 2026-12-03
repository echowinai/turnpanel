import { createHash } from "node:crypto";

/**
 * The host's own script in every served app page (apps.md §2), ahead of the app's code: it relays the drawer
 * swipe the page would otherwise swallow. An app runs in an opaque-origin iframe, so a touch over it never
 * reaches the TurnPanel window's listeners and the phone drawers could not be swiped open while an app was open.
 *
 * A mostly sideways swipe from anywhere in the frame is relayed, as the window's own swipe works anywhere on other
 * screens: rightward pulls the left drawer and leftward the right one, each only when the host says that drawer is
 * there (`tp:gesture-sides`, sent by `AppFrame`). The app keeps the gesture when the touch is on something that handles sideways moves itself: a scroller that
 * can still pan that way, a range input, a `draggable` element, an element whose `touch-action` leaves out
 * horizontal panning, or a handler that called `preventDefault`. Once relayed, the page stops panning under the
 * finger and each sample goes to the parent as `tp:gesture` in this frame's viewport coordinates
 * (`EdgeGesture` in `@turnpanel/app-sdk/protocol`), where the shared drawer gesture takes it.
 *
 * A trackpad's sideways wheel over the frame never reaches the window either, so while the host says the frame sits in
 * the right column (`tp:wheel-relay`, sent by `AppFrame` for the `sidebar` mount) each pixel-mode wheel event goes
 * to the parent as `tp:wheel` (`RelayedWheel`), marked `appScrolls` when the app takes it: a scroller (or the page
 * itself, unless its overflow is hidden) that can still scroll that way, or a handler that called `preventDefault`.
 * The column decides whether it turns a page. A clearly sideways one the app does not take is kept from scrolling or swiping the browser back.
 *
 * Injected when the page is served rather than built, so apps built before it get it too. Plain ES2017 with
 * nothing to import: it is inlined as written and allowed by its hash.
 */
export const GESTURE_RELAY_JS = `(function () {
  var LOCK_PX = 12, HORIZONTAL_RATIO = 1.4;
  var sides = { left: false, right: false };
  var tracking = false, locked = false, target = null, startX = 0, startY = 0;
  var wheelOn = false, wheelHeard = false;
  addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== parent || !d) return;
    if (d.type === "tp:gesture-sides") sides = { left: d.left === true, right: d.right === true };
    if (d.type === "tp:wheel-relay") {
      wheelOn = d.on === true;
      if (wheelOn && !wheelHeard) { wheelHeard = true; addEventListener("wheel", onWheel, { passive: false }); }
      if (typeof document !== "undefined") document.documentElement.style.overscrollBehaviorX = wheelOn ? "contain" : "";
    }
  });
  var canScroll = function (el, dx) {
    var max = el.scrollWidth - el.clientWidth;
    return max > 1 && (dx > 0 ? el.scrollLeft < max - 1 : el.scrollLeft > 1);
  };
  var scrollsSideways = function (el, dx) {
    for (; el && el.nodeType === 1; el = el.parentElement) {
      var ox = getComputedStyle(el).overflowX;
      if ((ox === "auto" || ox === "scroll" || ox === "overlay") && canScroll(el, dx)) return true;
    }
    if (typeof document === "undefined" || !document.scrollingElement) return false;
    // The page itself scrolls sideways only when its overflow is not hidden: the html element's, or the body's
    // when the html element leaves it visible (the base stylesheet hides it on the body). A page a little wider
    // than the frame with that overflow hidden cannot be scrolled, so the swipe is the column's.
    var ox = getComputedStyle(document.documentElement).overflowX;
    if (ox === "visible" && document.body) ox = getComputedStyle(document.body).overflowX;
    return ox !== "hidden" && ox !== "clip" && canScroll(document.scrollingElement, dx);
  };
  var onWheel = function (e) {
    if (!wheelOn || e.deltaMode !== 0 || e.ctrlKey || e.shiftKey) return;
    var appScrolls = e.deltaX !== 0 && (e.defaultPrevented || scrollsSideways(e.target, e.deltaX));
    parent.postMessage({ type: "tp:wheel", deltaX: e.deltaX, deltaY: e.deltaY, appScrolls: appScrolls }, "*");
    if (!appScrolls && e.cancelable && Math.abs(e.deltaX) > Math.abs(e.deltaY) * HORIZONTAL_RATIO) e.preventDefault();
  };
  var post = function (phase, x, y) {
    parent.postMessage({ type: "tp:gesture", phase: phase, x: x, y: y }, "*");
  };
  var reset = function () { tracking = false; locked = false; target = null; };
  var pansAcross = function (el, dx) {
    for (; el && el.nodeType === 1; el = el.parentElement) {
      if (el.tagName === "INPUT" && el.type === "range") return true;
      if (el.getAttribute("draggable") === "true") return true;
      var s = getComputedStyle(el);
      var ta = s.touchAction || "auto";
      if (ta !== "auto" && ta !== "manipulation" && !/pan-(x|left|right)/.test(ta)) return true;
      var ox = s.overflowX;
      if ((ox === "auto" || ox === "scroll" || ox === "overlay") && el.scrollWidth > el.clientWidth + 1) {
        if (dx > 0 ? el.scrollLeft > 1 : el.scrollLeft < el.scrollWidth - el.clientWidth - 1) return true;
      }
    }
    return false;
  };
  addEventListener("touchstart", function (e) {
    if (locked) post("cancel", 0, 0);
    reset();
    var t = e.touches.length === 1 ? e.touches[0] : null;
    if (!t || !(sides.left || sides.right)) return;
    tracking = true; target = e.target; startX = t.clientX; startY = t.clientY;
  }, { passive: true });
  addEventListener("touchmove", function (e) {
    if (!tracking) return;
    var t = e.touches.length === 1 ? e.touches[0] : null;
    if (!t) { if (locked) post("cancel", 0, 0); reset(); return; }
    if (!locked) {
      var dx = t.clientX - startX, dy = t.clientY - startY;
      if (Math.hypot(dx, dy) < LOCK_PX) return;
      var live = dx > 0 ? sides.left : sides.right;
      if (!live || Math.abs(dx) < Math.abs(dy) * HORIZONTAL_RATIO || e.defaultPrevented || pansAcross(target, dx)) {
        reset();
        return;
      }
      locked = true;
      post("start", startX, startY);
    }
    if (e.cancelable) e.preventDefault();
    post("move", t.clientX, t.clientY);
  }, { passive: false });
  addEventListener("touchend", function () { if (locked) post("end", 0, 0); reset(); }, { passive: true });
  addEventListener("touchcancel", function () { if (locked) post("cancel", 0, 0); reset(); }, { passive: true });
})();`;

/** The CSP source that lets exactly this script run. */
export const GESTURE_RELAY_HASH = `sha256-${createHash("sha256").update(GESTURE_RELAY_JS).digest("base64")}`;
